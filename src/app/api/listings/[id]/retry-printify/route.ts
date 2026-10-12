/**
 * POST /api/listings/:id/retry-printify — Retry publish through durable outbox
 */

import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { lockDesignAssetRetention, lockWizardAssetRetention } from "@/lib/assets/retention-lock";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";

import { acquireListingPublishLock } from "@/lib/publish/listing-lock";
import { needsShopifySyncAttention } from "@/lib/publish/manual-republish-policy";
import { MerchantAccountLockUnavailableError } from "@/lib/publish/merchant-account-lock";
import { resolvePublishStrategy } from "@/lib/publish/strategy";

type RetryListing = {
  store: Parameters<typeof resolvePublishStrategy>[0];
  id: string;
  tenantId: string;
  status: string;
  wizardDraftId: string | null;
  designId: string | null;
  wizardDraftDesign: { designId: string } | null;
  wizardDraftDesignPair: {
    lightDesign: { designId: string };
    darkDesign: { designId: string };
  } | null;
  activePublishAttemptId: string | null;
  shopifyProductId: string | null;
  printifyProductId: string | null;
  publishAttempts: Array<{ id: string; attemptNo: number }>;
  publishJobs: Array<{
    stage: "SHOPIFY" | "PRINTIFY";
    status: string;
    publishAttemptId: string | null;
    progressData: Prisma.JsonValue | null;
  }>;
};

function nextAttemptNo(listing: RetryListing): number {
  if (listing.publishAttempts.length === 0) return 1;
  return Math.max(...listing.publishAttempts.map((attempt) => attempt.attemptNo)) + 1;
}

function shouldCarryForwardStage(input: {
  listing: RetryListing;
  stage: "SHOPIFY" | "PRINTIFY";
}): boolean {
  const previousJob = latestSucceededJobForStage(input.listing, input.stage);
  if (previousJob?.status !== "SUCCEEDED") return false;
  if (input.stage === "SHOPIFY") return Boolean(input.listing.shopifyProductId);
  return Boolean(input.listing.printifyProductId);
}

function latestSucceededJobForStage(
  listing: RetryListing,
  stage: "SHOPIFY" | "PRINTIFY",
): RetryListing["publishJobs"][number] | null {
  return (
    listing.publishJobs.find(
      (job) =>
        job.stage === stage &&
        job.status === "SUCCEEDED" &&
        (stage === "SHOPIFY" ? listing.shopifyProductId : listing.printifyProductId),
    ) ?? null
  );
}

async function retainListingDesignAssets(
  tx: Prisma.TransactionClient,
  listing: RetryListing,
): Promise<boolean> {
  if (!listing.wizardDraftId) return false;
  const [linkedDraftDesigns, legacyDraft] = await Promise.all([
    tx.wizardDraftDesign.findMany({
      where: { draftId: listing.wizardDraftId },
      select: { designId: true },
    }),
    tx.wizardDraft.findUnique({
      where: { id: listing.wizardDraftId },
      select: { designId: true },
    }),
  ]);
  const designIds = Array.from(
    new Set(
      [
        listing.designId,
        listing.wizardDraftDesign?.designId,
        listing.wizardDraftDesignPair?.lightDesign.designId,
        listing.wizardDraftDesignPair?.darkDesign.designId,
        legacyDraft?.designId,
        ...linkedDraftDesigns.map((draftDesign) => draftDesign.designId),
      ].filter((designId): designId is string => Boolean(designId)),
    ),
  );
  await lockWizardAssetRetention(tx, listing.wizardDraftId);
  if (
    !(await tx.wizardDraft.count({
      where: { id: listing.wizardDraftId, assetRetentionState: "RETAINED" },
    }))
  )
    return false;
  await lockDesignAssetRetention(tx, designIds);
  const designs = await tx.design.findMany({
    where: { id: { in: designIds } },
    select: { assetRetentionState: true },
  });
  return (
    designs.length === designIds.length &&
    designs.every((design) => design.assetRetentionState === "RETAINED")
  );
}

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  let lease: Awaited<ReturnType<typeof acquireListingPublishLock>>;
  try {
    lease = await acquireListingPublishLock(id);
  } catch (error) {
    if (!(error instanceof MerchantAccountLockUnavailableError)) throw error;
    return NextResponse.json(
      { error: "Listing đang được xử lý. Vui lòng thử lại sau." },
      { status: 409 },
    );
  }
  try {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${session.tenantId}), hashtext(${id}))`,
      );

      const listing = (await tx.listing.findFirst({
        where: { id, tenantId: session.tenantId },
        include: {
          store: { include: { printifyShop: true } },
          wizardDraftDesign: { select: { designId: true } },
          wizardDraftDesignPair: {
            select: {
              lightDesign: { select: { designId: true } },
              darkDesign: { select: { designId: true } },
            },
          },

          publishAttempts: { select: { id: true, attemptNo: true } },
          publishJobs: {
            select: { stage: true, status: true, publishAttemptId: true, progressData: true },
            orderBy: { createdAt: "desc" },
          },
        },
      })) as RetryListing | null;

      if (!listing) {
        return { response: NextResponse.json({ error: "Listing not found" }, { status: 404 }) };
      }

      const currentJobs = listing.publishJobs.filter(
        (job) => job.publishAttemptId === listing.activePublishAttemptId,
      );
      const canReplaceWaitingAttempt =
        listing.status === "PUBLISHING" &&
        Boolean(listing.printifyProductId) &&
        resolvePublishStrategy(listing.store) === "PRINTIFY_SHOPIFY_CHANNEL" &&
        currentJobs.some((job) => job.stage === "PRINTIFY" && job.status === "SUCCEEDED") &&
        currentJobs.some((job) => needsShopifySyncAttention(job));

      if (listing.activePublishAttemptId && !canReplaceWaitingAttempt) {
        return {
          response: NextResponse.json({
            ok: true,
            status: "already_running",
            publishAttemptId: listing.activePublishAttemptId,
          }),
        };
      }
      if (!["PARTIAL_FAILURE", "FAILED"].includes(listing.status) && !canReplaceWaitingAttempt) {
        return {
          response: NextResponse.json(
            { error: "Listing chưa đủ điều kiện retry." },
            { status: 400 },
          ),
        };
      }
      if (!listing.wizardDraftId) {
        return { response: NextResponse.json({ error: "Draft not found" }, { status: 400 }) };
      }
      if (!(await retainListingDesignAssets(tx, listing))) {
        return {
          response: NextResponse.json(
            {
              error: "Design đã được dọn asset; không thể publish lại.",
              code: "DESIGN_ASSETS_PURGED",
            },
            { status: 409 },
          ),
        };
      }
      if (canReplaceWaitingAttempt && listing.activePublishAttemptId) {
        await tx.publishJob.updateMany({
          where: {
            publishAttemptId: listing.activePublishAttemptId,
            status: { not: "SUCCEEDED" },
          },
          data: {
            status: "FAILED",
            lastErrorCode: "SHOPIFY_SYNC_TIMEOUT",
            lastError: "Đã thay bằng lượt retry thủ công.",
            nextRetryAt: null,
            completedAt: new Date(),
          },
        });
        await tx.publishAttempt.update({
          where: { id: listing.activePublishAttemptId },
          data: { status: "FAILED", completedAt: new Date() },
        });
      }

      const shopifyStatus = shouldCarryForwardStage({ listing, stage: "SHOPIFY" })
        ? "SUCCEEDED"
        : "PENDING";
      const printifyStatus = shouldCarryForwardStage({ listing, stage: "PRINTIFY" })
        ? "SUCCEEDED"
        : "PENDING";
      const shopifyResumeFromAttemptId =
        shopifyStatus === "SUCCEEDED"
          ? latestSucceededJobForStage(listing, "SHOPIFY")?.publishAttemptId
          : null;
      const printifyResumeFromAttemptId =
        printifyStatus === "SUCCEEDED"
          ? latestSucceededJobForStage(listing, "PRINTIFY")?.publishAttemptId
          : null;
      const manualRepublish =
        printifyStatus === "SUCCEEDED" &&
        shopifyStatus !== "SUCCEEDED" &&
        !listing.shopifyProductId &&
        resolvePublishStrategy(listing.store) === "PRINTIFY_SHOPIFY_CHANNEL";
      const requestedAt = new Date().toISOString();
      const resumeFromAttemptId = shopifyResumeFromAttemptId ?? printifyResumeFromAttemptId ?? null;
      const attempt = await tx.publishAttempt.create({
        data: {
          listingId: listing.id,
          tenantId: session.tenantId,
          attemptNo: nextAttemptNo(listing),
          status: "PENDING",
          baselineListingStatus: listing.status,
          resumeFromAttemptId,
        },
      });

      await tx.publishJob.createMany({
        data: [
          {
            listingId: listing.id,
            publishAttemptId: attempt.id,
            idempotencyKey: `${listing.id}:${attempt.id}:SHOPIFY`,
            stage: "SHOPIFY",
            status: shopifyStatus,
            completedAt: shopifyStatus === "SUCCEEDED" ? new Date() : null,
            progressData: manualRepublish
              ? { externalReconcile: { waitingSince: requestedAt, completedChecks: 0 } }
              : shopifyResumeFromAttemptId
                ? { resumedFromAttemptId: shopifyResumeFromAttemptId }
                : Prisma.DbNull,
          },
          {
            listingId: listing.id,
            publishAttemptId: attempt.id,
            idempotencyKey: `${listing.id}:${attempt.id}:PRINTIFY`,
            stage: "PRINTIFY",
            status: printifyStatus,
            completedAt: printifyStatus === "SUCCEEDED" ? new Date() : null,
            progressData:
              printifyResumeFromAttemptId || manualRepublish
                ? {
                    ...(printifyResumeFromAttemptId
                      ? { resumedFromAttemptId: printifyResumeFromAttemptId }
                      : {}),
                    ...(manualRepublish
                      ? { manualRepublish: { state: "requested", requestedAt } }
                      : {}),
                  }
                : Prisma.DbNull,
          },
        ],
      });

      await tx.publishOutbox.create({
        data: {
          listingId: listing.id,
          draftId: listing.wizardDraftId,
          tenantId: session.tenantId,
          publishAttemptId: attempt.id,
        },
      });

      await tx.listing.update({
        where: { id: listing.id },
        data: {
          status: "PUBLISHING",
          activePublishAttemptId: attempt.id,
        },
      });

      return {
        response: NextResponse.json({
          ok: true,
          status:
            shopifyStatus === "SUCCEEDED" || printifyStatus === "SUCCEEDED"
              ? "resuming"
              : "retrying",
          publishAttemptId: attempt.id,
          resumedFromAttemptId: resumeFromAttemptId,
        }),
      };
    });

    return result.response;
  } finally {
    await lease.release();
  }
}
