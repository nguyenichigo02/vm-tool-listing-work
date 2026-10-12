/**
 * POST /api/wizard/drafts/:id/publish — Trigger publish pipeline
 */

import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { lockDesignAssetRetention } from "@/lib/assets/retention-lock";
import { validateSession } from "@/lib/auth/session";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";
import { normalizeMoneyValue, resolveBaseTemplatePrice } from "@/lib/pricing/template-pricing";
import {
  countVariantsToPublish,
  VARIANT_QUOTA_SCHEDULED_REASON,
  type VariantQuotaView,
} from "@/lib/publish/shopify-variant-quota";
import {
  evaluateStoreVariantQuota,
  loadStoreVariantQuotaSnapshot,
} from "@/lib/publish/shopify-variant-quota-source";
import type {
  DraftVariantPreflightResult,
  PublishUnitVariantPreflight,
} from "@/lib/publish/variant-preflight";
import { loadDraftVariantPreflight } from "@/lib/publish/variant-preflight";
import { normalizeOrganizationCollections } from "@/lib/wizard/product-organization";
import { getWizardAccessState } from "@/lib/wizard/publish-lock";
import { getIndependentDraftDesigns, hasAiTitle } from "@/lib/wizard/publish-units";
import {
  draftChangedDuringPublishBody,
  noVariantsSelectedBody,
  variantCheckUnavailableBody,
  variantLimitExceededBody,
  variantQuotaRejectedBody,
} from "./variant-limit-response";

class DraftChangedDuringPublishError extends Error {}
class DesignAssetsPurgedError extends Error {}

class VariantQuotaRejectedError extends Error {
  constructor(public readonly view: VariantQuotaView) {
    super("Shopify variant quota rejected publish");
  }
}

type DraftDesignSelection = {
  id: string;
  designId: string;
  sortOrder: number;
  aiContent?: unknown | null;
  enabledColorIds?: string[];
  design?: {
    id: string;
    name: string;
    storagePath: string;
    previewPath?: string | null;
  } | null;
};

type PublishListingResponse = {
  listingId: string;
  designPairId?: string | null;
  draftDesignId: string | null;
  designId: string;
  designName: string;
  status: string;
  alreadyPublished: boolean;
};

type ExistingListingForPublish = {
  id: string;
  status: string;
  activePublishAttemptId?: string | null;
  wizardDraftDesignId: string | null;
  designId: string | null;
  shopifyProductId?: string | null;
  printifyProductId?: string | null;
  publishJobs?: Array<{
    stage: string;
    status: string;
    publishAttemptId?: string | null;
    progressData?: Prisma.JsonValue | null;
  }>;
};

function isTerminalListingStatus(status: string): boolean {
  return ["ACTIVE", "FAILED", "PARTIAL_FAILURE"].includes(status);
}

function hasRunningPublishJob(listing: ExistingListingForPublish): boolean {
  if (isTerminalListingStatus(listing.status)) return false;
  if (listing.activePublishAttemptId) return true;
  return Boolean(
    listing.publishJobs?.some((job) =>
      ["PENDING", "RUNNING", "RETRY_SCHEDULED"].includes(job.status),
    ),
  );
}

function shouldRetryExistingListing(listing: ExistingListingForPublish): boolean {
  if (!["FAILED", "PARTIAL_FAILURE"].includes(listing.status)) return false;
  return !hasRunningPublishJob(listing);
}

function statusForExistingListing(listing: ExistingListingForPublish): string {
  if (hasRunningPublishJob(listing)) return "PUBLISHING";
  return shouldRetryExistingListing(listing) ? "PUBLISHING" : listing.status;
}

function nextAttemptNo(listing: { publishAttempts?: Array<{ attemptNo: number }> }): number {
  const attempts = listing.publishAttempts ?? [];
  if (attempts.length === 0) return 1;
  return Math.max(...attempts.map((attempt) => attempt.attemptNo)) + 1;
}

function shouldCarryForwardStage(input: {
  listing: ExistingListingForPublish;
  stage: "SHOPIFY" | "PRINTIFY";
  selectionFingerprint: string;
}): boolean {
  const previousJob = latestSucceededJobForStage(input.listing, input.stage);
  if (previousJob?.status !== "SUCCEEDED") return false;

  if (input.stage === "SHOPIFY") return Boolean(input.listing.shopifyProductId);
  return (
    readSelectionFingerprint(previousJob.progressData) === input.selectionFingerprint &&
    Boolean(input.listing.printifyProductId)
  );
}

function readSelectionFingerprint(value: Prisma.JsonValue | null | undefined): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fingerprint = (value as Prisma.JsonObject).selectionFingerprint;
  return typeof fingerprint === "string" ? fingerprint : null;
}

function latestSucceededJobForStage(
  listing: ExistingListingForPublish,
  stage: "SHOPIFY" | "PRINTIFY",
): NonNullable<ExistingListingForPublish["publishJobs"]>[number] | null {
  return (
    listing.publishJobs?.find(
      (job) =>
        job.stage === stage &&
        job.status === "SUCCEEDED" &&
        (stage === "SHOPIFY" ? listing.shopifyProductId : listing.printifyProductId),
    ) ?? null
  );
}

async function createPublishAttemptForListing(input: {
  tx: Prisma.TransactionClient;
  listing: ExistingListingForPublish & {
    publishAttempts?: Array<{ id: string; attemptNo: number }>;
  };
  draftId: string;
  tenantId: string;
  variantPreflight: Pick<
    DraftVariantPreflightResult,
    "selectionFingerprint" | "selectedCount" | "enabledVariantIds"
  >;
  scheduledFor: Date | null;
}) {
  const attempt = await input.tx.publishAttempt.create({
    data: {
      listingId: input.listing.id,
      tenantId: input.tenantId,
      attemptNo: nextAttemptNo(input.listing),
      status: "PENDING",
      baselineListingStatus: input.listing.status,
      resumeFromAttemptId: null,
    },
  });

  const printifyStatus = shouldCarryForwardStage({
    listing: input.listing,
    stage: "PRINTIFY",
    selectionFingerprint: input.variantPreflight.selectionFingerprint,
  })
    ? "SUCCEEDED"
    : "PENDING";
  const shopifyStatus =
    printifyStatus === "SUCCEEDED" &&
    shouldCarryForwardStage({
      listing: input.listing,
      stage: "SHOPIFY",
      selectionFingerprint: input.variantPreflight.selectionFingerprint,
    })
      ? "SUCCEEDED"
      : "PENDING";
  const shopifyResumeFromAttemptId =
    shopifyStatus === "SUCCEEDED"
      ? latestSucceededJobForStage(input.listing, "SHOPIFY")?.publishAttemptId
      : null;
  const printifyResumeFromAttemptId =
    printifyStatus === "SUCCEEDED"
      ? latestSucceededJobForStage(input.listing, "PRINTIFY")?.publishAttemptId
      : null;
  const manualRepublish =
    printifyStatus === "SUCCEEDED" &&
    shopifyStatus !== "SUCCEEDED" &&
    !input.listing.shopifyProductId &&
    ["FAILED", "PARTIAL_FAILURE"].includes(input.listing.status);
  const requestedAt = new Date().toISOString();
  const resumedFromAttemptId = shopifyResumeFromAttemptId ?? printifyResumeFromAttemptId ?? null;

  if (resumedFromAttemptId) {
    await input.tx.publishAttempt.update({
      where: { id: attempt.id },
      data: { resumeFromAttemptId: resumedFromAttemptId },
    });
  }

  await input.tx.publishJob.createMany({
    data: [
      {
        listingId: input.listing.id,
        publishAttemptId: attempt.id,
        idempotencyKey: `${input.listing.id}:${attempt.id}:SHOPIFY`,
        stage: "SHOPIFY",
        status: shopifyStatus,
        ...(shopifyStatus !== "SUCCEEDED" && input.scheduledFor
          ? {
              reasonCode: VARIANT_QUOTA_SCHEDULED_REASON,
              nextRetryAt: input.scheduledFor,
            }
          : {}),
        completedAt: shopifyStatus === "SUCCEEDED" ? new Date() : null,
        progressData: {
          selectionFingerprint: input.variantPreflight.selectionFingerprint,
          selectedVariantCount: input.variantPreflight.selectedCount,
          ...(manualRepublish
            ? { externalReconcile: { waitingSince: requestedAt, completedChecks: 0 } }
            : {}),
          ...(shopifyResumeFromAttemptId
            ? { resumedFromAttemptId: shopifyResumeFromAttemptId }
            : {}),
        },
      },
      {
        listingId: input.listing.id,
        publishAttemptId: attempt.id,
        idempotencyKey: `${input.listing.id}:${attempt.id}:PRINTIFY`,
        stage: "PRINTIFY",
        status: printifyStatus,
        ...(printifyStatus !== "SUCCEEDED" && input.scheduledFor
          ? {
              reasonCode: VARIANT_QUOTA_SCHEDULED_REASON,
              nextRetryAt: input.scheduledFor,
            }
          : {}),
        completedAt: printifyStatus === "SUCCEEDED" ? new Date() : null,
        progressData: {
          selectionFingerprint: input.variantPreflight.selectionFingerprint,
          selectedVariantCount: input.variantPreflight.selectedCount,
          enabledVariantIds: input.variantPreflight.enabledVariantIds,
          ...(manualRepublish ? { manualRepublish: { state: "requested", requestedAt } } : {}),
          ...(printifyResumeFromAttemptId
            ? { resumedFromAttemptId: printifyResumeFromAttemptId }
            : {}),
        },
      },
    ],
  });

  await input.tx.publishOutbox.create({
    data: {
      listingId: input.listing.id,
      draftId: input.draftId,
      tenantId: input.tenantId,
      publishAttemptId: attempt.id,
      nextAttemptAt: input.scheduledFor ?? new Date(),
    },
  });

  await input.tx.listing.update({
    where: { id: input.listing.id },
    data: {
      status: "PUBLISHING",
      activePublishAttemptId: attempt.id,
    },
  });

  return attempt;
}

function resolveSelectedDraftDesigns(draft: any): DraftDesignSelection[] {
  if (Array.isArray(draft.draftDesigns) && draft.draftDesigns.length > 0) {
    return [...draft.draftDesigns]
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map((entry) => ({
        id: entry.id,
        designId: entry.designId,
        sortOrder: entry.sortOrder ?? 0,
        aiContent: entry.aiContent ?? null,
        enabledColorIds: entry.enabledColorIds ?? [],
        design: entry.design ?? null,
      }));
  }

  if (!draft.designId) return [];

  return [
    {
      id: draft.designId,
      designId: draft.designId,
      sortOrder: 0,
      aiContent: null,
      design: draft.design
        ? {
            id: draft.design.id ?? draft.designId,
            name: draft.design.name ?? "Design",
            storagePath: draft.design.storagePath ?? "",
            previewPath: draft.design.previewPath ?? null,
          }
        : null,
    },
  ];
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id: draftId } = await params;
  const body = (await request.json().catch(() => ({}))) as {
    priceUsd?: number | string | null;
    acceptSchedule?: boolean;
  };

  const draft = await prisma.wizardDraft.findFirst({
    where: { id: draftId, tenantId: session.tenantId },
    include: {
      design: true,
      draftDesigns: {
        orderBy: { sortOrder: "asc" },
        include: {
          design: true,
        },
      },
      designPairs: {
        orderBy: { sortOrder: "asc" },
        include: {
          lightDesign: { include: { design: true } },
          darkDesign: { include: { design: true } },
        },
      },
      template: true,
      store: { include: { colors: true } },
      listings: {
        select: {
          status: true,
          activePublishAttemptId: true,
          wizardDraftDesignId: true,
          wizardDraftDesignPairId: true,
          publishJobs: { select: { status: true } },
        },
      },
    },
  });

  if (!draft) {
    return NextResponse.json({ error: "Draft not found" }, { status: 404 });
  }

  const linkedDesigns = [
    ...(draft.design ? [draft.design] : []),
    ...draft.draftDesigns.map((entry) => entry.design),
    ...draft.designPairs.flatMap((pair) => [pair.lightDesign.design, pair.darkDesign.design]),
  ];
  if (
    draft.assetRetentionState !== "RETAINED" ||
    linkedDesigns.some((design) => design.assetRetentionState !== "RETAINED")
  ) {
    return NextResponse.json(
      {
        error: "Design đã được dọn asset sau khi listing thành công và không thể publish lại.",
        code: "DESIGN_ASSETS_PURGED",
      },
      { status: 409 },
    );
  }

  const access = getWizardAccessState({ draftStatus: draft.status, listings: draft.listings });
  if (access.state === "SUCCESS") {
    return NextResponse.json(
      {
        error: "Listing đã publish thành công; wizard chỉ còn xem ở Step 5",
        code: "WIZARD_LOCKED",
        state: access.state,
      },
      { status: 409 },
    );
  }

  if (!draft.storeId) {
    return NextResponse.json({ error: "Store not selected" }, { status: 400 });
  }

  if (!draft.store) {
    return NextResponse.json(
      { error: "Store không tồn tại. Vui lòng chọn lại store." },
      { status: 400 },
    );
  }
  const storeId = draft.storeId;

  const selectedDraftDesigns = resolveSelectedDraftDesigns(draft);
  if (selectedDraftDesigns.length === 0) {
    return NextResponse.json({ error: "Design not selected" }, { status: 400 });
  }

  let template = draft.template;
  if (!template && draft.storeId) {
    template = await prisma.storeMockupTemplate.findFirst({
      where: { storeId: draft.storeId, isDefault: true },
    });
  }

  const priceUsd =
    normalizeMoneyValue(body.priceUsd) ??
    resolveBaseTemplatePrice({
      templateBasePriceUsd: template?.basePriceUsd,
      storeDefaultPriceUsd: draft.store?.defaultPriceUsd,
    });

  const colors =
    draft.store?.colors?.map((c: any) => ({
      name: c.name,
      hex: c.hex,
      id: c.id,
    })) || [];
  const colorsForIds = (enabledColorIds: readonly string[]) => {
    const selectedIds = new Set(enabledColorIds);
    return colors.filter((color) => selectedIds.has(color.id));
  };
  const independentDraftDesigns = getIndependentDraftDesigns(
    selectedDraftDesigns,
    draft.designPairs,
  );

  const pairMissingContent = draft.designPairs.find((pair) => !hasAiTitle(pair.aiContent));
  if (pairMissingContent) {
    return NextResponse.json(
      { error: `Thiếu nội dung cho cặp ${pairMissingContent.baseName || pairMissingContent.id}` },
      { status: 400 },
    );
  }

  const independentMissingContent = independentDraftDesigns.find(
    (draftDesign) => !hasAiTitle(draftDesign.aiContent),
  );
  if (independentMissingContent) {
    return NextResponse.json(
      {
        error: `Thiếu nội dung cho design ${
          independentMissingContent.design?.name || independentMissingContent.id
        }`,
      },
      { status: 400 },
    );
  }

  let variantPreflight: Awaited<ReturnType<typeof loadDraftVariantPreflight>>;
  try {
    variantPreflight = await loadDraftVariantPreflight({ ...draft, template });
  } catch (error) {
    console.error("[PublishRoute] Variant preflight unavailable", {
      draftId,
      storeId: draft.storeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(variantCheckUnavailableBody(), { status: 503 });
  }
  const emptyUnit = variantPreflight.unitResults.find((unit) => unit.selectedCount === 0);
  if (emptyUnit) {
    return NextResponse.json(
      {
        ...noVariantsSelectedBody(),
        message: `${emptyUnit.label} chưa chọn màu/size khả dụng.`,
        unitType: emptyUnit.unitType,
        unitId: emptyUnit.unitId,
      },
      { status: 422 },
    );
  }
  if (variantPreflight.exceeded) {
    return NextResponse.json(variantLimitExceededBody(variantPreflight), { status: 422 });
  }
  if (variantPreflight.selectedCount === 0) {
    return NextResponse.json(noVariantsSelectedBody(), { status: 422 });
  }
  const variantsToPublish = countVariantsToPublish(variantPreflight.unitResults, draft.listings);
  const quotaNow = new Date();
  const quotaSnapshot = await loadStoreVariantQuotaSnapshot(storeId, quotaNow);
  const preflightForUnit = (unitType: PublishUnitVariantPreflight["unitType"], unitId: string) =>
    variantPreflight.unitResults.find(
      (result) => result.unitType === unitType && result.unitId === unitId,
    ) ?? variantPreflight;

  let publishResult: {
    listings: PublishListingResponse[];
    variantQuota: VariantQuotaView;
    scheduledFor: Date | null;
  };
  try {
    publishResult = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${session.tenantId}), hashtext(${draftId}))`,
      );
      const [lockedDraft] = await tx.$queryRaw<Array<{ updatedAt: Date }>>(
        Prisma.sql`SELECT updated_at AS "updatedAt" FROM wizard_drafts WHERE id = ${draftId} AND tenant_id = ${session.tenantId} FOR UPDATE`,
      );
      if (!lockedDraft || lockedDraft.updatedAt.getTime() !== draft.updatedAt.getTime()) {
        throw new DraftChangedDuringPublishError();
      }

      const retentionDesignIds = selectedDraftDesigns.map((entry) => entry.designId);
      await lockDesignAssetRetention(tx, retentionDesignIds);
      const retainedDesigns = await tx.design.findMany({
        where: { id: { in: retentionDesignIds }, assetRetentionState: "RETAINED" },
        select: { id: true },
      });
      if (retainedDesigns.length !== new Set(retentionDesignIds).size) {
        throw new DesignAssetsPurgedError();
      }

      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('shopify-variant-quota'), hashtext(${storeId}))`,
      );
      const quota = await evaluateStoreVariantQuota({
        db: tx,
        storeId,
        needed: variantsToPublish,
        now: quotaNow,
        snapshot: quotaSnapshot,
      });
      if (quota.decision === "TOO_LARGE") throw new VariantQuotaRejectedError(quota);
      if (quota.decision === "SCHEDULE" && !body.acceptSchedule) {
        throw new VariantQuotaRejectedError(quota);
      }
      const scheduledFor = quota.scheduledFor ? new Date(quota.scheduledFor) : null;

      const createdListings: PublishListingResponse[] = [];

      for (const pair of draft.designPairs) {
        const pairColors = colorsForIds(pair.enabledColorIds ?? draft.enabledColorIds ?? []);
        const pairPreflight = preflightForUnit("PAIR", pair.id);
        const pairContent = pair.aiContent as {
          title?: string;
          description?: string;
          tags?: string[];
          collections?: string[];
        };

        const existingListing = await tx.listing.findUnique({
          where: { wizardDraftDesignPairId: pair.id },
          include: {
            publishAttempts: { select: { id: true, attemptNo: true } },
            publishJobs: {
              select: { stage: true, status: true, publishAttemptId: true, progressData: true },
              orderBy: { createdAt: "desc" },
            },
          },
        });

        if (existingListing) {
          const retryExisting = shouldRetryExistingListing(existingListing);
          createdListings.push({
            listingId: existingListing.id,
            designPairId: pair.id,
            draftDesignId: existingListing.wizardDraftDesignId ?? null,
            designId: existingListing.designId ?? pair.lightDesign.designId,
            designName: pair.baseName,
            status: statusForExistingListing(existingListing),
            alreadyPublished: !retryExisting,
          });
          if (retryExisting) {
            await createPublishAttemptForListing({
              tx,
              listing: existingListing,
              draftId,
              tenantId: session.tenantId,
              variantPreflight: pairPreflight,
              scheduledFor,
            });
          }
          continue;
        }

        const listing = await tx.listing.create({
          data: {
            tenantId: session.tenantId,
            storeId: draft.storeId,
            designId: pair.lightDesign.designId,
            templateId: template?.id || null,
            wizardDraftId: draftId,
            wizardDraftDesignId: pair.lightDraftDesignId,
            wizardDraftDesignPairId: pair.id,
            title: pairContent.title || "",
            descriptionHtml: formatDescriptionHtml(pairContent.description),
            tags: pairContent.tags || [],
            organizationCollections: normalizeOrganizationCollections(pairContent.collections),
            priceUsd,
            createdBy: session.id,
            variants: {
              create: pairColors.map((c) => ({
                colorName: c.name,
                colorHex: c.hex,
              })),
            },
          },
        });

        await createPublishAttemptForListing({
          tx,
          listing: { ...listing, publishJobs: [], publishAttempts: [] },
          draftId,
          tenantId: session.tenantId,
          variantPreflight: pairPreflight,
          scheduledFor,
        });

        createdListings.push({
          listingId: listing.id,
          designPairId: pair.id,
          draftDesignId: listing.wizardDraftDesignId ?? null,
          designId: pair.lightDesign.designId,
          designName: pair.baseName,
          status: "PUBLISHING",
          alreadyPublished: false,
        });
      }

      for (const draftDesign of independentDraftDesigns) {
        const designColors = colorsForIds(
          draftDesign.enabledColorIds ?? draft.enabledColorIds ?? [],
        );
        const designPreflight = preflightForUnit("DESIGN", draftDesign.id);
        const independentContent = draftDesign.aiContent as {
          title?: string;
          description?: string;
          tags?: string[];
          collections?: string[];
        };

        const existingListing = await tx.listing.findUnique({
          where: { wizardDraftDesignId: draftDesign.id },
          include: {
            publishAttempts: { select: { id: true, attemptNo: true } },
            publishJobs: {
              select: { stage: true, status: true, publishAttemptId: true, progressData: true },
              orderBy: { createdAt: "desc" },
            },
          },
        });

        if (existingListing) {
          const retryExisting = shouldRetryExistingListing(existingListing);
          createdListings.push({
            listingId: existingListing.id,
            designPairId: null,
            draftDesignId: existingListing.wizardDraftDesignId ?? null,
            designId: existingListing.designId ?? draftDesign.designId,
            designName: draftDesign.design?.name ?? "Design",
            status: statusForExistingListing(existingListing),
            alreadyPublished: !retryExisting,
          });
          if (retryExisting) {
            await createPublishAttemptForListing({
              tx,
              listing: existingListing,
              draftId,
              tenantId: session.tenantId,
              variantPreflight: designPreflight,
              scheduledFor,
            });
          }
          continue;
        }

        const listing = await tx.listing.create({
          data: {
            tenantId: session.tenantId,
            storeId: draft.storeId,
            designId: draftDesign.designId,
            templateId: template?.id || null,
            wizardDraftId: draftId,
            wizardDraftDesignId: draftDesign.id,
            wizardDraftDesignPairId: null,
            title: independentContent.title || "",
            descriptionHtml: formatDescriptionHtml(independentContent.description),
            tags: independentContent.tags || [],
            organizationCollections: normalizeOrganizationCollections(
              independentContent.collections,
            ),
            priceUsd,
            createdBy: session.id,
            variants: {
              create: designColors.map((c) => ({
                colorName: c.name,
                colorHex: c.hex,
              })),
            },
          },
        });

        await createPublishAttemptForListing({
          tx,
          listing: { ...listing, publishJobs: [], publishAttempts: [] },
          draftId,
          tenantId: session.tenantId,
          variantPreflight: designPreflight,
          scheduledFor,
        });

        createdListings.push({
          listingId: listing.id,
          designPairId: null,
          draftDesignId: listing.wizardDraftDesignId ?? null,
          designId: draftDesign.designId,
          designName: draftDesign.design?.name ?? "Design",
          status: "PUBLISHING",
          alreadyPublished: false,
        });
      }

      await tx.wizardDraft.update({
        where: { id: draftId },
        data: { status: "PUBLISHED" },
      });

      return { listings: createdListings, variantQuota: quota, scheduledFor };
    });
  } catch (error) {
    if (error instanceof DesignAssetsPurgedError) {
      return NextResponse.json(
        {
          error: "Design đã được dọn asset sau khi listing thành công và không thể publish lại.",
          code: "DESIGN_ASSETS_PURGED",
        },
        { status: 409 },
      );
    }
    if (error instanceof DraftChangedDuringPublishError) {
      return NextResponse.json(draftChangedDuringPublishBody(), { status: 409 });
    }
    if (error instanceof VariantQuotaRejectedError) {
      return NextResponse.json(variantQuotaRejectedBody(error.view), {
        status: error.view.decision === "TOO_LARGE" ? 422 : 409,
      });
    }
    throw error;
  }

  return NextResponse.json({
    listings: publishResult.listings,
    variantQuota: publishResult.variantQuota,
    scheduledFor: publishResult.scheduledFor?.toISOString() ?? null,
  });
}
