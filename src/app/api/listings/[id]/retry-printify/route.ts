/**
 * POST /api/listings/:id/retry-printify — Retry publish through durable outbox
 */

import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { lockDesignAssetRetention, lockWizardAssetRetention } from "@/lib/assets/retention-lock";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";

type RetryListing = {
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
  }>;
};

function nextAttemptNo(listing: RetryListing): number {
  if (listing.publishAttempts.length === 0) return 1;
  return Math.max(...listing.publishAttempts.map((attempt) => attempt.attemptNo)) + 1;
}

function retryStatusError(listing: RetryListing): NextResponse | null {
  if (["PARTIAL_FAILURE", "FAILED"].includes(listing.status)) return null;
  return NextResponse.json(
    {
      error: `Listing status is ${listing.status}. Retry only allowed for PARTIAL_FAILURE or FAILED.`,
    },
    { status: 400 },
  );
}

function alreadyRunningResponse(listing: RetryListing): NextResponse | null {
  if (!listing.activePublishAttemptId) return null;
  return NextResponse.json({
    ok: true,
    status: "already_running",
    publishAttemptId: listing.activePublishAttemptId,
  });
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

async function retryPreconditionError(
  tx: Prisma.TransactionClient,
  listing: RetryListing,
): Promise<NextResponse | null> {
  const statusError = retryStatusError(listing);
  if (statusError) return statusError;
  if (!listing.wizardDraftId) {
    return NextResponse.json({ error: "Draft not found" }, { status: 400 });
  }
  if (!(await retainListingDesignAssets(tx, listing))) {
    return NextResponse.json(
      {
        error: "Design đã được dọn asset; không thể publish lại.",
        code: "DESIGN_ASSETS_PURGED",
      },
      { status: 409 },
    );
  }
  return null;
}

async function enqueueListingRetry(
  tx: Prisma.TransactionClient,
  listing: RetryListing,
  tenantId: string,
): Promise<NextResponse> {
  if (!listing.wizardDraftId) {
    return NextResponse.json({ error: "Draft not found" }, { status: 400 });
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
  const resumeFromAttemptId = shopifyResumeFromAttemptId ?? printifyResumeFromAttemptId ?? null;
  const attempt = await tx.publishAttempt.create({
    data: {
      listingId: listing.id,
      tenantId,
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
        progressData: shopifyResumeFromAttemptId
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
        progressData: printifyResumeFromAttemptId
          ? { resumedFromAttemptId: printifyResumeFromAttemptId }
          : Prisma.DbNull,
      },
    ],
  });

  await tx.publishOutbox.create({
    data: {
      listingId: listing.id,
      draftId: listing.wizardDraftId,
      tenantId,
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

  return NextResponse.json({
    ok: true,
    status:
      shopifyStatus === "SUCCEEDED" || printifyStatus === "SUCCEEDED" ? "resuming" : "retrying",
    publishAttemptId: attempt.id,
    resumedFromAttemptId: resumeFromAttemptId,
  });
}

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${session.tenantId}), hashtext(${id}))`,
    );

    const listing = (await tx.listing.findFirst({
      where: { id, tenantId: session.tenantId },
      include: {
        wizardDraftDesign: { select: { designId: true } },
        wizardDraftDesignPair: {
          select: {
            lightDesign: { select: { designId: true } },
            darkDesign: { select: { designId: true } },
          },
        },
        publishAttempts: { select: { id: true, attemptNo: true } },
        publishJobs: {
          select: { stage: true, status: true, publishAttemptId: true },
          orderBy: { createdAt: "desc" },
        },
      },
    })) as RetryListing | null;

    if (!listing) {
      return { response: NextResponse.json({ error: "Listing not found" }, { status: 404 }) };
    }

    const preconditionError = await retryPreconditionError(tx, listing);
    if (preconditionError) return { response: preconditionError };

    const activeAttemptResponse = alreadyRunningResponse(listing);
    if (activeAttemptResponse) return { response: activeAttemptResponse };
    return { response: await enqueueListingRetry(tx, listing, session.tenantId) };
  });

  return result.response;
}
