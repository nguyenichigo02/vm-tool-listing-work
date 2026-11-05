/**
 * Publish Worker — 2-stage pipeline: Shopify → Printify
 *
 * Retry: 3 attempts with exponential backoff (1s, 2s, 4s)
 * SSE: real-time progress events
 * Idempotency: sha256(draftId + tenantId + scope)
 */

import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { isPublishDryRun, PRODUCT_DEFAULTS } from "@/lib/config/runtime-controls";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { loadColorGroupOverrideMap } from "@/lib/designs/color-group-overrides";
import { applyEffectivePrintifyColorHexes } from "@/lib/designs/effective-color-hex";
import { getLatestJobByDraftDesignId } from "@/lib/mockup/multi-design";
import { resolveEffectivePlacementData, resolvePlacementViews } from "@/lib/mockup/plan";
import {
  isAllowedRemoteMockupUrl,
  isRemoteUrl,
  isSyntheticMockupSource,
} from "@/lib/mockup/real-printify-media";
import { parseMockupSourceUrl } from "@/lib/mockup/source-url";
import { buildListingReadyPlacementData } from "@/lib/placement/auto-place";
import { resolvePlacement } from "@/lib/placement/resolver";
import {
  DEFAULT_PLACEMENT,
  DEFAULT_PRINT_AREA,
  type PlacementData,
  type PrintArea,
  type ViewKey,
} from "@/lib/placement/types";
import { createEmptyPlacementData, setPlacementForView } from "@/lib/placement/views";
import {
  mergeDraftAndTemplatePriceMaps,
  resolveBaseTemplatePrice,
} from "@/lib/pricing/template-pricing";
import { getClientForStore } from "@/lib/printify/account";
import {
  PrintifyApiError,
  type PrintifyClient,
  PrintifyNotFoundError,
  PrintifyRateLimitError,
} from "@/lib/printify/client";
import { buildPrintifyPlacementData } from "@/lib/printify/placement-profile";
import {
  createOrUpdatePrintifyProduct,
  getAndVerifyPrintifyProductImageGroups,
} from "@/lib/printify/product";
import { extractEnabledPrintifyVariantMatrix } from "@/lib/printify/product-matrix";
import { ensureVersionedPrintifyImage } from "@/lib/printify/publish-image";
import { PrintifyCooldownActiveError } from "@/lib/printify/request-gate";
import {
  buildShopifyVariantInputs,
  buildVariantPayload,
  computeEnabledVariantSelection,
  ensureVariantCostCache,
  readVariantCatalogForSelection,
  type ShopifyVariantPlanItem,
} from "@/lib/printify/variant-catalog";
import {
  assertPrintifyVariantLimit,
  PrintifyVariantLimitError,
} from "@/lib/printify/variant-limit";
import {
  AmbiguousExternalWriteError,
  isNonRetryablePrintifyPublishError,
  publishUserMessageForCode,
  ShopifyExternalPendingError,
} from "@/lib/publish/errors";
import { republishExistingPrintify } from "@/lib/publish/manual-republish";
import { progressObject, requestedManualRepublish } from "@/lib/publish/manual-republish-policy";
import {
  acquireMerchantAccountLock,
  MerchantAccountLockLostError,
  MerchantAccountLockUnavailableError,
} from "@/lib/publish/merchant-account-lock";
import { PUBLISH_PHASE_LABELS, type ShopifyPublishPhase } from "@/lib/publish/phases";
import { buildPairedPrintifyImageGroups } from "@/lib/publish/variant-groups";
import { ShopifyAuthError, ShopifyClient } from "@/lib/shopify/client";
import { sseChannels } from "@/lib/sse/channel";
import { getStorage } from "@/lib/storage/local-disk";
import { normalizeOrganizationCollections } from "@/lib/wizard/product-organization";
import { publishToPrintify } from "./printify";
import { unpublishPrintifyUntilUnlinked } from "./printify-unpublish-until-unlinked";
import {
  attachProductToManualCollections,
  publishToAllChannels,
  publishToShopify,
  type ShopifyMockupImage,
  type ShopifyVariantInput,
  updateProductCategory,
} from "./shopify";
import {
  type ExpectedShopifyVariantRow,
  repairAndVerifyShopifyPostSync,
} from "./shopify-post-sync";
import {
  type ShopifySyncMatch,
  ShopifySyncTimeoutError,
  waitForPrintifyShopifySync,
} from "./shopify-sync";
import { resolvePublishStrategy } from "./strategy";

type StoreColorForGrouping = {
  id: string;
  name: string;
  hex: string;
  colorGroup: string;
  printifyColorId?: string | null;
};

const MAX_RETRIES = 5;
const BACKOFF_BASE_MS = 2000;
const SHOPIFY_EXTERNAL_EARLY_DELAYS_MS = [60_000, 45_000, 45_000, 60_000, 90_000, 120_000, 300_000];
const SHOPIFY_EXTERNAL_RETRY_DELAY_MS = readPositiveDuration(
  "SHOPIFY_EXTERNAL_RETRY_DELAY_MS",
  10 * 60_000,
);
const SHOPIFY_EXTERNAL_MAX_WAIT_MS = readPositiveDuration(
  "SHOPIFY_EXTERNAL_MAX_WAIT_MS",
  24 * 60 * 60_000,
);
const INTERNAL_TAG_DENYLIST = new Set(["mockupai", "draft-preview"]);
const CLEAR_PUBLISH_JOB_PHASE = {
  phase: null,
  progressMessage: null,
  phaseStartedAt: null,
};

function readPositiveDuration(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function getPrintifyShopifyReconcileDelayMs(completedChecks: number): number {
  const index = Math.max(0, completedChecks);
  return SHOPIFY_EXTERNAL_EARLY_DELAYS_MS[index] ?? SHOPIFY_EXTERNAL_RETRY_DELAY_MS;
}

type ShopifyExternalReconcileState = {
  completedChecks: number;
  waitingSince: string;
};

function readShopifyExternalReconcileState(
  progressData: Prisma.JsonValue | null,
  fallbackWaitingSince: string,
): ShopifyExternalReconcileState {
  if (!progressData || typeof progressData !== "object" || Array.isArray(progressData)) {
    return { completedChecks: 0, waitingSince: fallbackWaitingSince };
  }

  const reconcile = (progressData as Prisma.JsonObject).externalReconcile;
  if (!reconcile || typeof reconcile !== "object" || Array.isArray(reconcile)) {
    return { completedChecks: 0, waitingSince: fallbackWaitingSince };
  }

  const completedChecks = Number((reconcile as Prisma.JsonObject).completedChecks);
  const waitingSince = (reconcile as Prisma.JsonObject).waitingSince;
  return {
    completedChecks:
      Number.isInteger(completedChecks) && completedChecks >= 0 ? completedChecks : 0,
    waitingSince:
      typeof waitingSince === "string" && !Number.isNaN(Date.parse(waitingSince))
        ? waitingSince
        : fallbackWaitingSince,
  };
}

function mergeProgressData(
  current: Prisma.JsonValue | null,
  next: Prisma.InputJsonObject,
): Prisma.InputJsonObject {
  const existing =
    current && typeof current === "object" && !Array.isArray(current)
      ? (current as Prisma.JsonObject)
      : {};
  return { ...existing, ...next };
}

async function scheduleShopifyExternalReconcile(input: {
  jobId: string;
  progressData: Prisma.JsonValue | null;
  completedChecks: number;
  waitingSince: string;
  latestShopifySyncProgress?: Prisma.InputJsonObject | null;
  emitEvent: (type: string, data?: Record<string, unknown>) => void;
}): Promise<Date> {
  const retryAt = new Date(Date.now() + getPrintifyShopifyReconcileDelayMs(input.completedChecks));
  const externalReconcile: Prisma.InputJsonObject = {
    completedChecks: input.completedChecks,
    waitingSince: input.waitingSince,
    nextCheckAt: retryAt.toISOString(),
    ...(input.completedChecks > 0 ? { lastCheckedAt: new Date().toISOString() } : {}),
  };

  await prisma.publishJob.update({
    where: { id: input.jobId },
    data: {
      status: "WAITING_EXTERNAL",
      completedAt: null,
      nextRetryAt: retryAt,
      reasonCode: "SHOPIFY_EXTERNAL_PENDING",
      lastErrorCode: null,
      lastError: null,
      phase: "WAITING_EXTERNAL",
      progressMessage: PUBLISH_PHASE_LABELS.WAITING_EXTERNAL,
      phaseStartedAt: new Date(),
      progressData: mergeProgressData(input.progressData, {
        ...(input.latestShopifySyncProgress
          ? { shopifySync: input.latestShopifySyncProgress }
          : {}),
        externalReconcile,
      }),
    },
  });
  input.emitEvent("publish.shopify.waiting", {
    phase: "WAITING_EXTERNAL",
    message: PUBLISH_PHASE_LABELS.WAITING_EXTERNAL,
    nextRetryAt: retryAt.toISOString(),
  });
  return retryAt;
}

async function setPublishJobPhase(input: {
  jobId: string;
  phase: ShopifyPublishPhase;
  data?: Prisma.InputJsonObject;
  emitEvent?: (type: string, data?: Record<string, unknown>) => void;
}): Promise<void> {
  const message = PUBLISH_PHASE_LABELS[input.phase];
  await prisma.publishJob.update({
    where: { id: input.jobId },
    data: {
      phase: input.phase,
      progressMessage: message,
      progressData: input.data ?? Prisma.DbNull,
      phaseStartedAt: new Date(),
    },
  });
  input.emitEvent?.("publish.progress", {
    stage: "SHOPIFY",
    phase: input.phase,
    message,
    data: input.data ?? null,
  });
}

async function markFirstExternalWriteStarted(publishAttemptId: string | null | undefined) {
  if (!publishAttemptId) return;
  await prisma.publishAttempt.updateMany({
    where: {
      id: publishAttemptId,
      firstExternalWriteStartedAt: null,
    },
    data: {
      firstExternalWriteStartedAt: new Date(),
    },
  });
}

export function resolveShopifySyncWindowStartedAt(input: {
  attemptLineage: Array<{
    firstExternalWriteStartedAt?: string | Date | null;
    startedAt?: string | Date | null;
  }>;
  listingCreatedAt?: string | Date | null;
  currentWorkerStartedAt: string | Date;
}): string {
  return (
    earliestIso(input.attemptLineage.map((attempt) => attempt.firstExternalWriteStartedAt)) ??
    earliestIso(input.attemptLineage.map((attempt) => attempt.startedAt)) ??
    earliestIso([input.listingCreatedAt]) ??
    toIso(input.currentWorkerStartedAt)
  );
}

function earliestIso(values: Array<string | Date | null | undefined>): string | null {
  let earliest: { timestamp: number; iso: string } | null = null;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const date = value instanceof Date ? value : new Date(value);
    const timestamp = date.getTime();
    if (!Number.isFinite(timestamp)) continue;
    const iso = date.toISOString();
    if (!earliest || timestamp < earliest.timestamp) {
      earliest = { timestamp, iso };
    }
  }
  return earliest?.iso ?? null;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function resolvePublishAttemptLineage(
  attempts: Array<{
    id: string;
    resumeFromAttemptId: string | null;
    firstExternalWriteStartedAt: Date | null;
    startedAt: Date | null;
    createdAt: Date;
  }>,
  currentAttemptId: string | null | undefined,
): Array<{
  firstExternalWriteStartedAt: Date | null;
  startedAt: Date | null;
}> {
  const byId = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  let current = currentAttemptId ? byId.get(currentAttemptId) : undefined;
  if (!current) {
    current = [...attempts].sort(
      (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
    )[0];
  }

  const lineage: Array<{
    firstExternalWriteStartedAt: Date | null;
    startedAt: Date | null;
  }> = [];
  const visited = new Set<string>();
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    lineage.push({
      firstExternalWriteStartedAt: current.firstExternalWriteStartedAt,
      startedAt: current.startedAt,
    });
    current = current.resumeFromAttemptId ? byId.get(current.resumeFromAttemptId) : undefined;
  }
  return lineage;
}

export function generateIdempotencyKey(draftId: string, tenantId: string, scope = ""): string {
  return createHash("sha256").update(`${draftId}|${tenantId}|${scope}`).digest("hex");
}

export interface PublishInput {
  listingId: string;
  draftId: string;
  tenantId: string;
  publishAttemptId?: string;
}

export type PublishWorkerOptions = {
  retryOwner?: "in-process" | "bullmq";
  publishAttemptId?: string;
  assertListingLock?: () => void;
};

function rethrowIfPublishRetryControl(error: unknown): void {
  if (
    error instanceof MerchantAccountLockUnavailableError ||
    error instanceof MerchantAccountLockLostError ||
    error instanceof PrintifyCooldownActiveError ||
    error instanceof PrintifyRateLimitError
  ) {
    throw error;
  }
}

async function withPrintifyMerchantLock<T>(
  merchantAccountId: string,
  fn: (assertLock: () => void) => Promise<T>,
): Promise<T> {
  const lease = await acquireMerchantAccountLock({ merchantAccountId });
  try {
    return await fn(() => lease.throwIfLockLost());
  } finally {
    await lease.release();
  }
}

type PublishableMockupImage = {
  compositeUrl: string | null;
  sourceUrl: string;
  colorName: string;
};

type StorageResolver = {
  resolvePath(key: string): string;
};

type PrintAreaByView = Partial<Record<ViewKey, PrintArea>>;

async function resolveAndPersistVersionedPrintifyImage(input: {
  client: PrintifyClient;
  design: { id: string; storagePath: string };
  draft: {
    id: string;
    printifyPublishImageId?: string | null;
    printifyPublishAssetVersion?: number | null;
  };
  draftDesign?: {
    id: string;
    printifyPublishImageId?: string | null;
    printifyPublishAssetVersion?: number | null;
  } | null;
}): Promise<string> {
  const cacheOwner = input.draftDesign ?? input.draft;
  const resolved = await ensureVersionedPrintifyImage({
    client: input.client,
    designId: input.design.id,
    designStoragePath: input.design.storagePath,
    cachedImageId: cacheOwner.printifyPublishImageId,
    cachedAssetVersion: cacheOwner.printifyPublishAssetVersion,
  });

  if (!resolved.reused) {
    const data = {
      printifyPublishImageId: resolved.imageId,
      printifyPublishAssetVersion: resolved.assetVersion,
    };
    if (input.draftDesign) {
      await prisma.wizardDraftDesign.update({
        where: { id: input.draftDesign.id },
        data,
      });
    } else {
      await prisma.wizardDraft.update({
        where: { id: input.draft.id },
        data,
      });
    }
  }

  return resolved.imageId;
}

function toPlacementPosition(view: ViewKey): string {
  return view.toUpperCase();
}

async function resolvePrintAreaByView(input: {
  blueprintId: number;
  views: ViewKey[];
}): Promise<PrintAreaByView> {
  const uniqueViews = Array.from(new Set(input.views));
  if (!input.blueprintId || uniqueViews.length === 0) return {};

  const rows = await prisma.blueprintPrintArea.findMany({
    where: {
      printifyBlueprintId: input.blueprintId,
      position: { in: uniqueViews.map(toPlacementPosition) as any },
    },
  });

  const byView: PrintAreaByView = {};
  for (const row of rows) {
    byView[row.position.toLowerCase() as ViewKey] = {
      widthMm: row.widthMm,
      heightMm: row.heightMm,
      safeMarginMm: row.safeMarginMm,
    };
  }

  const missingViews = uniqueViews.filter((view) => !byView[view]);
  if (missingViews.length > 0) {
    console.warn("[PublishWorker] Printify publish using default print area fallback:", {
      blueprintId: input.blueprintId,
      missingViews,
    });
  }

  return byView;
}

function printAreaForView(printAreaByView: PrintAreaByView, view: ViewKey): PrintArea {
  return printAreaByView[view] ?? DEFAULT_PRINT_AREA;
}

function buildFallbackPrintifyPlacementData(input: {
  printArea: PrintArea;
  view?: ViewKey;
}): PlacementData {
  const view = input.view ?? "front";
  return setPlacementForView(createEmptyPlacementData(), view, {
    xMm: 0,
    yMm: 0,
    widthMm: input.printArea.widthMm,
    heightMm: input.printArea.heightMm,
    rotationDeg: 0,
    lockAspect: false,
    placementMode: "stretch",
    mirrored: false,
    presetKey: "printify-fallback-full-area",
  });
}

type PrintifyTagsClient = {
  getProduct: (shopId: number, productId: string) => Promise<{ tags?: unknown }>;
};

export function normalizeExternalTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];

  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of tags) {
    const tag = String(raw ?? "").trim();
    if (!tag) continue;

    const key = tag.toLowerCase();
    if (INTERNAL_TAG_DENYLIST.has(key)) continue;
    if (seen.has(key)) continue;

    seen.add(key);
    out.push(tag);
  }

  return out;
}

export async function resolvePrintifyTagsForShopify(input: {
  client: PrintifyTagsClient;
  externalShopId: number | null | undefined;
  productId: string | null | undefined;
  storeId: string;
  listingId: string;
}): Promise<string[]> {
  if (!input.externalShopId || !input.productId) return [];

  try {
    const product = await input.client.getProduct(input.externalShopId, input.productId);
    return normalizeExternalTags(product.tags);
  } catch (err) {
    console.warn("[PublishWorker] Failed to fetch Printify tags, falling back to listing tags:", {
      productId: input.productId,
      storeId: input.storeId,
      listingId: input.listingId,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export function selectTagsForShopify(
  printifyTags: string[],
  listingTags: string[] | null | undefined,
): string[] {
  const merged = [...printifyTags, ...normalizeExternalTags(listingTags)];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of merged) {
    const trimmed = tag.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export async function runPublishWorker(
  input: PublishInput,
  options: PublishWorkerOptions = {},
): Promise<void> {
  const { listingId, draftId, tenantId } = input;
  const publishChannelId = `publish:${listingId}`;
  const draftChannelId = draftId; // Also emit to draft events for Step 5 review page
  let draftDesignIdForEvents: string | null = null;
  const globalColorGroupOverrides = await loadColorGroupOverrideMap(tenantId);

  const emitEvent = (type: string, data: Record<string, unknown> = {}) => {
    const payload = { ...data, listingId, draftId, draftDesignId: draftDesignIdForEvents };
    sseChannels.emit(publishChannelId, { type, data: payload });
    sseChannels.emit(draftChannelId, { type, data: payload });
  };

  try {
    // Load listing with all relations
    const listing = await prisma.listing.findUnique({
      where: { id: listingId },
      include: {
        variants: true,
        publishAttempts: {
          select: {
            id: true,
            resumeFromAttemptId: true,
            firstExternalWriteStartedAt: true,
            startedAt: true,
            createdAt: true,
          },
        },
        publishJobs: options.publishAttemptId
          ? { where: { publishAttemptId: options.publishAttemptId } }
          : true,
        wizardDraftDesignPair: true,
      },
    });
    if (!listing) throw new Error("Listing not found");
    draftDesignIdForEvents = listing.wizardDraftDesignId ?? null;

    // Load store
    const store = await prisma.store.findUnique({
      where: { id: listing.storeId! },
      include: { printifyShop: true },
    });
    if (!store) {
      // Store was deleted — mark all jobs as FAILED gracefully
      for (const job of listing.publishJobs) {
        await prisma.publishJob.update({
          where: { id: job.id },
          data: { status: "FAILED", lastError: "Store đã bị xóa", completedAt: new Date() },
        });
      }
      await prisma.listing.update({
        where: { id: listingId },
        data: { status: "FAILED" },
      });
      emitEvent("publish.failed", {
        error: "Store đã bị xóa. Vui lòng chọn lại store và thử publish lại.",
      });
      return;
    }

    // Load credentials
    const creds = await prisma.storeCredentials.findUnique({
      where: { storeId: store.id },
    });
    if (!creds || !creds.shopifyTokenEncrypted)
      throw new Error("Store credentials not found or Shopify not connected");

    let shopifyAccessToken: string;
    try {
      shopifyAccessToken = decrypt(creds.shopifyTokenEncrypted);
    } catch {
      throw new Error(
        "Shopify token hết hạn hoặc bị lỗi mã hóa. Vui lòng kết nối lại Shopify ở Store Settings → Shopify tab.",
      );
    }

    // Load draft for mockup paths
    const draft = await prisma.wizardDraft.findUnique({
      where: { id: draftId },
      include: {
        mockupJobs: {
          include: {
            images: {
              orderBy: { sortOrder: "asc" },
            },
          },
        },
        design: true,
        draftDesigns: {
          orderBy: { sortOrder: "asc" },
          include: {
            design: true,
          },
        },
        template: true,
        store: { include: { colors: true } },
      },
    });
    if (!draft) throw new Error("Draft not found");

    const storage = getStorage();
    const listingColorNames = listing.variants.map((v) => v.colorName);
    const latestJobsByDesign = getLatestJobByDraftDesignId(draft.mockupJobs);
    const draftDesign = listing.wizardDraftDesignId
      ? (draft.draftDesigns.find((entry) => entry.id === listing.wizardDraftDesignId) ?? null)
      : null;
    const pair = listing.wizardDraftDesignPair;

    let includedImages: any[] = [];
    if (pair) {
      const lightJobKey = pair.lightDraftDesignId;
      const darkJobKey = pair.darkDraftDesignId;
      const lightJob = latestJobsByDesign.get(lightJobKey);
      const darkJob = latestJobsByDesign.get(darkJobKey);

      const lightDraftDesign = draft.draftDesigns.find((entry) => entry.id === lightJobKey);
      const darkDraftDesign = draft.draftDesigns.find((entry) => entry.id === darkJobKey);

      if (!lightJob || lightJob.status?.toLowerCase() !== "completed") {
        throw new Error(
          `Mockups chưa hoàn tất cho thiết kế sáng: ${lightDraftDesign?.design?.name ?? "Sáng"}`,
        );
      }
      if (!darkJob || darkJob.status?.toLowerCase() !== "completed") {
        throw new Error(
          `Mockups chưa hoàn tất cho thiết kế tối: ${darkDraftDesign?.design?.name ?? "Tối"}`,
        );
      }

      const lightIncluded = (lightJob.images ?? []).filter(
        (image) => image.included && Boolean(image.compositeUrl),
      );
      const darkIncluded = (darkJob.images ?? []).filter(
        (image) => image.included && Boolean(image.compositeUrl),
      );
      includedImages = [...lightIncluded, ...darkIncluded];
    } else {
      const designJobKey =
        listing.wizardDraftDesignId ?? listing.designId ?? draft.designId ?? null;
      const selectedMockupJob = designJobKey
        ? (latestJobsByDesign.get(designJobKey) ?? null)
        : null;

      if (!selectedMockupJob || selectedMockupJob.status?.toLowerCase() !== "completed") {
        throw new Error(
          `Mockups chưa hoàn tất cho design ${draftDesign?.design?.name ?? draft.design?.name ?? listing.title}`,
        );
      }

      includedImages = (selectedMockupJob.images ?? []).filter(
        (image) => image.included && Boolean(image.compositeUrl),
      );
    }
    const isDryRun = isPublishDryRun();
    const requireRealPrintifyMockups = PRODUCT_DEFAULTS.mockup.requireRealPrintifyMockups;
    const { mockupImages, mockupPaths, missingColorNames } = resolveShopifyMockupMedia({
      images: includedImages,
      storage,
      colorNames: listingColorNames,
      requireRealPrintifyMockups,
    });

    if (requireRealPrintifyMockups && missingColorNames.length > 0) {
      throw new Error(
        `Thiếu mockup Printify thật cho màu: ${missingColorNames.join(", ")}. Vui lòng tạo lại mockup trước khi publish.`,
      );
    }

    const publishStrategy = resolvePublishStrategy(store);
    if (publishStrategy === "PRINTIFY_SHOPIFY_CHANNEL") {
      await runPrintifyShopifyChannelPublish({
        listingId,
        listing,
        draft,
        store,
        mockupImages,
        listingColorNames,
        shopifyAccessToken,
        isDryRun,
        emitEvent,
        publishAttemptId: options.publishAttemptId,
        retryOwner: options.retryOwner,
        assertListingLock: options.assertListingLock,
      });
      return;
    }

    // ─── Stage 1: Shopify ───────────────────────────────

    const shopifyJob = listing.publishJobs.find((j) => j.stage === "SHOPIFY");
    if (!shopifyJob) throw new Error("Shopify publish job not found");

    const existingPrintifyDraftProductId =
      draftDesign?.printifyDraftProductId ?? draft.printifyDraftProductId ?? null;
    let printifyClientContext: Awaited<ReturnType<typeof getClientForStore>> | null = null;
    let shopifyResult: Awaited<ReturnType<typeof publishToShopify>> | null = null;
    let variantPlan: ShopifyVariantPlanItem[] | null = null;
    let primaryColorName: string | null = null;
    let orderedMockupImages: ShopifyMockupImage[] = mockupImages;
    const resumeExistingShopify =
      shopifyJob.status === "SUCCEEDED" &&
      typeof listing.shopifyProductId === "string" &&
      listing.shopifyProductId.length > 0;

    if (resumeExistingShopify) {
      shopifyResult = {
        shopifyProductId: listing.shopifyProductId!,
        shopifyVariantIds: listing.variants
          .map((variant) => variant.shopifyVariantId)
          .filter((id): id is string => Boolean(id)),
        variantNodes: listing.variants
          .filter((variant) => variant.shopifyVariantId)
          .map((variant) => ({
            id: variant.shopifyVariantId!,
            sku: variant.sku,
            selectedOptions: [{ name: "Color", value: variant.colorName }],
          })),
        shopifyProductUrl: `https://${store.shopifyDomain}/admin/products/${listing.shopifyProductId}`,
      };
      emitEvent("publish.shopify.done", { shopifyProductId: listing.shopifyProductId });
    } else {
      emitEvent("publish.shopify.start", { stage: "SHOPIFY" });

      await prisma.publishJob.update({
        where: { id: shopifyJob.id },
        data: { status: "RUNNING" },
      });

      if (isDryRun) {
        shopifyResult = {
          shopifyProductId: `gid://shopify/Product/dry-run-${Date.now()}`,
          shopifyVariantIds: listing.variants.map(
            (_, i) => `gid://shopify/ProductVariant/dry-${i}`,
          ),
          variantNodes: listing.variants.map((variant, i) => ({
            id: `gid://shopify/ProductVariant/dry-${i}`,
            sku: variant.sku,
            selectedOptions: [{ name: "Color", value: variant.colorName }],
          })),
          shopifyProductUrl: `https://${store.shopifyDomain}/admin/products/dry-run-${Date.now()}`,
        };
        await sleep(1000);
      } else {
        // Read the Printify catalog/cache BEFORE productSet so the Shopify payload
        // carries the full Color + Size + SKU + price matrix. Falls back to a
        // colors-only payload when the catalog can't be resolved.
        try {
          variantPlan = await resolveShopifyVariantPlan(draft, store.id, listingColorNames);
        } catch (err) {
          console.warn(
            "[PublishWorker] Failed to resolve Shopify variant plan, falling back to colors-only:",
            err,
          );
        }

        let colorsForShopify = listing.variants.map((v) => ({
          name: v.colorName,
          hex: v.colorHex,
        }));
        let variantsForShopify: ShopifyVariantInput[] | undefined;
        if (variantPlan && variantPlan.length > 0) {
          validateVariantSkus(variantPlan);
          variantsForShopify = variantPlan.map((v) => ({
            colorName: v.colorName,
            size: v.size,
            sku: v.sku,
            priceUsd: v.priceUsd,
          }));
          // Derive Color option values from the plan (unique, plan order) so they
          // exactly match the variant option values sent to productSet.
          const seenColor = new Set<string>();
          const planColors: Array<{ name: string; hex: string }> = [];
          for (const v of variantPlan) {
            const key = v.colorName.trim().toLowerCase();
            if (seenColor.has(key)) continue;
            seenColor.add(key);
            planColors.push({ name: v.colorName, hex: v.colorHex ?? "" });
          }
          if (planColors.length > 0) colorsForShopify = planColors;
        }

        let printifyTagsForShopify: string[] = [];
        if (existingPrintifyDraftProductId) {
          try {
            printifyClientContext = await getClientForStore(store.id);
            printifyTagsForShopify = await resolvePrintifyTagsForShopify({
              client: printifyClientContext.client,
              externalShopId: printifyClientContext.externalShopId,
              productId: existingPrintifyDraftProductId,
              storeId: store.id,
              listingId,
            });
          } catch (err) {
            console.warn("[PublishWorker] Failed to resolve Printify account for tag lookup:", {
              productId: existingPrintifyDraftProductId,
              storeId: store.id,
              listingId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const tagsForShopify = selectTagsForShopify(printifyTagsForShopify, listing.tags);

        // Pick a random primary color (rotates thumbnails) and order Shopify color
        // options/variants/media so the storefront default matches the thumbnail.
        primaryColorName = pickPrimaryColorName(mockupImages);
        colorsForShopify = orderColorsByPrimary(colorsForShopify, primaryColorName);
        variantsForShopify = orderVariantsByPrimary(variantsForShopify, primaryColorName);
        orderedMockupImages = orderMockupImagesByPrimary(
          mockupImages,
          colorsForShopify.map((c) => c.name),
          primaryColorName,
        );

        // Track product ID across retries to prevent duplicate creation
        let createdProductId: string | null = listing.shopifyProductId;

        shopifyResult = await retryWithBackoff(
          async () => {
            await markFirstExternalWriteStarted(options.publishAttemptId);
            const shopifyClient = new ShopifyClient(store.shopifyDomain!, shopifyAccessToken);
            const result = await publishToShopify(shopifyClient, store.shopifyDomain!, {
              title: listing.title,
              descriptionHtml: listing.descriptionHtml,
              tags: tagsForShopify,
              priceUsd: listing.priceUsd,
              productType: draft.template?.blueprintTitle || draft.store?.name || "Apparel",
              vendor: "Printify",
              colors: colorsForShopify,
              variants: variantsForShopify,
              primaryColorName,
              mockupPaths,
              mockupImages: orderedMockupImages,
              organizationCollections: listing.organizationCollections ?? [],
              existingProductId: createdProductId, // reuse if created in previous attempt
              onProductCreated: async (productId, variantNodes) => {
                createdProductId = productId;
                await prisma.listing.update({
                  where: { id: listingId },
                  data: { shopifyProductId: productId },
                });
              },
            });
            createdProductId = result.shopifyProductId; // save for next retry
            return result;
          },
          shopifyJob.id,
          "SHOPIFY",
          async () => {
            await prisma.store.update({
              where: { id: store.id },
              data: { status: "TOKEN_EXPIRED", lastHealthCheck: new Date() },
            });
          },
          options.retryOwner,
        );
      }

      if (!shopifyResult) {
        await prisma.listing.update({
          where: { id: listingId },
          data: { status: "FAILED" },
        });
        emitEvent("publish.failed", {
          stage: "SHOPIFY",
          error: "Shopify publish failed after retries",
        });
        return;
      }

      const directShopifyClient = new ShopifyClient(store.shopifyDomain!, shopifyAccessToken);
      try {
        if (!isDryRun && variantPlan?.length) {
          const expectedRows = expectedRowsFromVariantPlan(variantPlan);
          await repairAndVerifyShopifyPostSync({
            client: directShopifyClient,
            productId: shopifyResult.shopifyProductId,
            productTitle: listing.title,
            printifyRows: expectedRows,
            mockupImages: orderedMockupImages,
            primaryColorName,
            sizesInOrder: draft.enabledSizes ?? [],
          });
          await persistDirectShopifyVariantMapping({
            listingId,
            variantPlan,
            variantNodes: shopifyResult.variantNodes,
          });
        }

        await publishShopifyChannelsStrict(directShopifyClient, shopifyResult.shopifyProductId);
      } catch (err) {
        const technicalError = err instanceof Error ? err.message : null;
        const message = "Chuẩn hóa hoặc đưa sản phẩm Shopify lên kênh bán hàng thất bại";
        await prisma.publishJob.update({
          where: { id: shopifyJob.id },
          data: {
            status: "FAILED",
            lastError: message,
            progressData: technicalError ? { technicalError } : Prisma.DbNull,
            completedAt: new Date(),
          },
        });
        await prisma.listing.update({
          where: { id: listingId },
          data: { status: "PARTIAL_FAILURE" },
        });
        emitEvent("publish.complete", { status: "PARTIAL_FAILURE", reason: message });
        return;
      }

      // Update listing with Shopify ID
      await prisma.listing.update({
        where: { id: listingId },
        data: { shopifyProductId: shopifyResult.shopifyProductId },
      });

      await prisma.publishJob.update({
        where: { id: shopifyJob.id },
        data: { status: "SUCCEEDED", completedAt: new Date() },
      });

      emitEvent("publish.shopify.done", { shopifyProductId: shopifyResult.shopifyProductId });
    }

    // ─── Stage 2: Printify ──────────────────────────────

    // Phase 6.5: Lookup Printify key via workspace-level account
    let printifyApiKey: string | null = null;
    let externalShopId: number | null = null;
    try {
      const result = printifyClientContext ?? (await getClientForStore(store.id));
      printifyClientContext = result;
      printifyApiKey = (result.client as any).apiKey; // access private field for worker
      externalShopId = result.externalShopId;
    } catch {
      // No Printify linked
    }

    if (!printifyApiKey) {
      await prisma.listing.update({
        where: { id: listingId },
        data: { status: "PARTIAL_FAILURE" },
      });
      emitEvent("publish.complete", {
        status: "PARTIAL_FAILURE",
        reason: "No Printify shop linked",
      });
      return;
    }

    await runPrintifyStage(
      listingId,
      listing,
      draft,
      store,
      printifyApiKey,
      externalShopId,
      storage,
      isDryRun,
      publishChannelId,
      draftChannelId,
      options.publishAttemptId,
      options.retryOwner,
    );
  } catch (error) {
    if (!(error instanceof ShopifyExternalPendingError))
      console.error("[PublishWorker] Unexpected error:", error);
    if (options.retryOwner === "bullmq") {
      if (isNonRetryablePrintifyPublishError(error)) {
        emitEvent("publish.failed", {
          stage: "PRINTIFY",
          error: error instanceof Error ? error.message : "Printify validation failed",
        });
      }
      throw error;
    }
    await prisma.listing.update({
      where: { id: listingId },
      data: { status: "FAILED" },
    });
    emitEvent("publish.failed", {
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
}

/**
 * Printify stage — can be called independently for retry
 */
export async function runPrintifyStage(
  listingId: string,
  listing: any,
  draft: any,
  store: any,
  printifyApiKey: string,
  externalShopId: number | null,
  _storage: any,
  isDryRun: boolean,
  channelId: string,
  draftId: string,
  publishAttemptId?: string | null,
  retryOwner: PublishWorkerOptions["retryOwner"] = "in-process",
): Promise<void> {
  const printifyJob = listing.publishJobs.find((j: any) => j.stage === "PRINTIFY");
  if (!printifyJob) return;

  const emitEvent = (type: string, data: Record<string, unknown> = {}) => {
    const payload = {
      ...data,
      listingId,
      draftId,
      draftDesignId: listing.wizardDraftDesignId ?? null,
    };
    sseChannels.emit(channelId, { type, data: payload });
    sseChannels.emit(draftId, { type, data: payload });
  };

  const pair =
    listing.wizardDraftDesignPair ??
    (listing.wizardDraftDesignPairId
      ? await prisma.wizardDraftDesignPair.findUnique({
          where: { id: listing.wizardDraftDesignPairId },
        })
      : null);

  const draftDesign = listing.wizardDraftDesignId
    ? (draft.draftDesigns?.find((entry: any) => entry.id === listing.wizardDraftDesignId) ?? null)
    : null;
  const targetDesign = draftDesign?.design ?? draft.design ?? null;
  if (listing.wizardDraftDesignId && !draftDesign) {
    await prisma.publishJob.update({
      where: { id: printifyJob.id },
      data: { status: "FAILED", lastError: "Draft design not found", attempts: { increment: 1 } },
    });
    await prisma.listing.update({
      where: { id: listingId },
      data: { status: "PARTIAL_FAILURE" },
    });
    emitEvent("publish.complete", { status: "PARTIAL_FAILURE", reason: "Draft design not found" });
    return;
  }

  const designJobKey = listing.wizardDraftDesignId ?? listing.designId ?? draft.designId ?? null;
  const latestJobsByDesign = getLatestJobByDraftDesignId(draft.mockupJobs ?? []);

  emitEvent("publish.printify.start", { stage: "PRINTIFY" });

  await prisma.publishJob.update({
    where: { id: printifyJob.id },
    data: { status: "RUNNING" },
  });

  let printifyResult: { printifyProductId: string } | null = null;

  if (isDryRun) {
    printifyResult = { printifyProductId: `dry-run-${Date.now()}` };
    await sleep(1000);
  } else {
    let includedImagesForPrintify: any[] = [];
    if (pair) {
      const lightJobKey = pair.lightDraftDesignId;
      const darkJobKey = pair.darkDraftDesignId;
      const lightJob = latestJobsByDesign.get(lightJobKey);
      const darkJob = latestJobsByDesign.get(darkJobKey);

      if (
        !lightJob ||
        lightJob.status?.toLowerCase() !== "completed" ||
        !darkJob ||
        darkJob.status?.toLowerCase() !== "completed"
      ) {
        const lightDraftDesign = draft.draftDesigns?.find((entry: any) => entry.id === lightJobKey);
        const darkDraftDesign = draft.draftDesigns?.find((entry: any) => entry.id === darkJobKey);
        await prisma.publishJob.update({
          where: { id: printifyJob.id },
          data: {
            status: "FAILED",
            lastError: "Mockups not ready for light or dark design",
            attempts: { increment: 1 },
          },
        });
        await prisma.listing.update({
          where: { id: listingId },
          data: { status: "PARTIAL_FAILURE" },
        });
        emitEvent("publish.complete", {
          status: "PARTIAL_FAILURE",
          reason: `Mockups chưa hoàn tất cho cặp design: ${lightDraftDesign?.design?.name ?? "Sáng"} / ${darkDraftDesign?.design?.name ?? "Tối"}`,
        });
        return;
      }

      includedImagesForPrintify = [
        ...(lightJob.images ?? []).filter((img: any) => img.included),
        ...(darkJob.images ?? []).filter((img: any) => img.included),
      ];
    } else {
      const selectedMockupJob = designJobKey
        ? (latestJobsByDesign.get(designJobKey) ?? null)
        : null;
      if (!selectedMockupJob || selectedMockupJob.status?.toLowerCase() !== "completed") {
        await prisma.publishJob.update({
          where: { id: printifyJob.id },
          data: { status: "FAILED", lastError: "Mockups not ready", attempts: { increment: 1 } },
        });
        await prisma.listing.update({
          where: { id: listingId },
          data: { status: "PARTIAL_FAILURE" },
        });
        emitEvent("publish.complete", {
          status: "PARTIAL_FAILURE",
          reason: `Mockups chưa hoàn tất cho design ${targetDesign?.name ?? listing.title}`,
        });
        return;
      }
      includedImagesForPrintify = (selectedMockupJob.images ?? []).filter(
        (img: any) => img.included,
      );
    }

    if (!pair && !targetDesign?.storagePath) {
      await prisma.publishJob.update({
        where: { id: printifyJob.id },
        data: { status: "FAILED", lastError: "Design file not found", attempts: { increment: 1 } },
      });
      await prisma.listing.update({
        where: { id: listingId },
        data: { status: "PARTIAL_FAILURE" },
      });
      emitEvent("publish.complete", { status: "PARTIAL_FAILURE", reason: "Design file not found" });
      return;
    }

    const selectedMockupIds = includedImagesForPrintify
      .map((img: any) => img.printifyMockupId)
      .filter((id: string) => id && !id.startsWith("custom:") && !id.startsWith("synthetic:"));
    const draftProductId =
      draftDesign?.printifyDraftProductId ?? draft.printifyDraftProductId ?? null;
    let template = draft.template;
    if (!template && draft.storeId) {
      template = await prisma.storeMockupTemplate.findFirst({
        where: { storeId: draft.storeId, isDefault: true },
      });
    }

    const variantIds = resolvePublishVariantIds(listing, draft, template);

    // Resolve imageGroups for design pairs
    let imageGroups: Array<{ imageId: string; variantIds: number[] }> | undefined;
    let defaultPrintifyImageId: string | null = null;
    if (pair) {
      const lightDraftDesign = draft.draftDesigns.find(
        (d: any) => d.id === pair.lightDraftDesignId,
      );
      const darkDraftDesign = draft.draftDesigns.find((d: any) => d.id === pair.darkDraftDesignId);

      if (!lightDraftDesign?.design || !darkDraftDesign?.design) {
        await prisma.publishJob.update({
          where: { id: printifyJob.id },
          data: {
            status: "FAILED",
            lastError: "Pair design files not found in draft",
            attempts: { increment: 1 },
          },
        });
        await prisma.listing.update({
          where: { id: listingId },
          data: { status: "PARTIAL_FAILURE" },
        });
        emitEvent("publish.complete", {
          status: "PARTIAL_FAILURE",
          reason: "Pair design files not found in draft",
        });
        return;
      }

      const {
        client: printifyClient,
        printifyShopId,
        externalShopId: pairExternalShopId,
        tenantId,
        merchantAccountId,
      } = await getClientForStore(store.id);

      const resolvedPair = await retryWithBackoff(
        async () => {
          await markFirstExternalWriteStarted(publishAttemptId);
          const lightImageId = await resolveAndPersistVersionedPrintifyImage({
            client: printifyClient,
            design: lightDraftDesign.design,
            draft,
            draftDesign: lightDraftDesign,
          });

          const darkImageId = await resolveAndPersistVersionedPrintifyImage({
            client: printifyClient,
            design: darkDraftDesign.design,
            draft,
            draftDesign: darkDraftDesign,
          });

          // Map variant IDs to light vs dark color groups
          const blueprintId = template?.printifyBlueprintId ?? 0;
          const printProviderId = template?.printifyPrintProviderId ?? 0;
          const cachedVariants = await ensureVariantCostCache({
            client: printifyClient,
            printifyShopId,
            externalShopId: pairExternalShopId,
            tenantId,
            blueprintId,
            printProviderId,
            preferredAccountId: merchantAccountId,
          });
          const storeColorsForGrouping = ((draft.store as any)?.colors ??
            store.colors ??
            []) as StoreColorForGrouping[];
          const effectiveStoreColors = applyEffectivePrintifyColorHexes(
            storeColorsForGrouping,
            cachedVariants,
          );

          const globalColorGroupOverrides = await loadColorGroupOverrideMap(store.tenantId);
          return {
            imageGroups: buildPairedPrintifyImageGroups({
              lightImageId,
              darkImageId,
              variants: cachedVariants.map((variant) => ({
                id: variant.variantId,
                colorName: variant.colorName,
                colorHex: variant.colorHex,
              })),
              selectedVariantIds: variantIds,
              storeColors: effectiveStoreColors,
              globalColorGroupOverrides,
            }),
            defaultImageId: darkImageId,
          };
        },
        printifyJob.id,
        "PRINTIFY",
        undefined,
        retryOwner,
      );
      if (!resolvedPair) {
        await prisma.listing.update({
          where: { id: listingId },
          data: { status: "PARTIAL_FAILURE" },
        });
        emitEvent("publish.complete", {
          status: "PARTIAL_FAILURE",
          reason: "Printify artwork normalization/upload failed after retries",
        });
        return;
      }
      imageGroups = resolvedPair.imageGroups;
      defaultPrintifyImageId = resolvedPair.defaultImageId;
    }

    const blueprintIdForPlacement = template?.printifyBlueprintId ?? 0;
    const effectivePlacementData = resolveEffectivePlacementData(
      draft.placementOverride,
      template?.defaultPlacement,
    );
    const printAreaByView = await resolvePrintAreaByView({
      blueprintId: blueprintIdForPlacement,
      views: effectivePlacementData ? resolvePlacementViews(effectivePlacementData) : ["front"],
    });

    // Custom mockup coordinates belong only to Shopify listing media. Printify
    // placement stays on its own draft/template/profile fallback chain.
    const placementData =
      effectivePlacementData ??
      (targetDesign
        ? buildListingReadyPlacementData({
            design: { widthPx: targetDesign.width, heightPx: targetDesign.height },
            printArea: printAreaForView(printAreaByView, "front"),
            template: {
              productType: draft.productType,
              blueprintTitle: template?.blueprintTitle,
              blueprintBrand: template?.blueprintBrand,
            },
          })
        : defaultPlacementData());

    const printifyPlacementData =
      buildPrintifyPlacementData({
        printArea: printAreaForView(printAreaByView, "front"),
        product: {
          productType: draft.productType,
          blueprintTitle: template?.blueprintTitle,
          blueprintBrand: template?.blueprintBrand,
        },
        basePlacementData: placementData,
      }) ?? placementData;

    // -- Calculate Variants Payload (Price & SKU) --
    let printifyVariantsPayload: any[] | undefined;
    try {
      const blueprintId = template?.printifyBlueprintId ?? 0;
      const printProviderId = template?.printifyPrintProviderId ?? 0;
      const productType = template?.blueprintTitle ?? draft.productType;

      if (blueprintId && printProviderId && productType && externalShopId) {
        // 1. Resolve template pricing defaults
        const baseRetailPriceUSD = resolveBaseTemplatePrice({
          templateBasePriceUsd: template?.basePriceUsd,
          storeDefaultPriceUsd: (draft.store as any)?.defaultPriceUsd,
        });

        // 2. Fetch cache
        const {
          client: printifyClient,
          printifyShopId,
          externalShopId: planExternalShopId,
          tenantId,
          merchantAccountId,
        } = await getClientForStore(store.id);
        const cachedVariants = await ensureVariantCostCache({
          client: printifyClient,
          printifyShopId,
          externalShopId: planExternalShopId,
          tenantId,
          blueprintId,
          printProviderId,
          preferredAccountId: merchantAccountId,
        });

        // 3. Extract colors & sizes from draft
        const storeColors = (draft.store as any)?.colors ?? [];
        const selectedColorNames: string[] = Array.from(
          new Set(listing.variants.map((variant: any) => variant.colorName)),
        );

        // 4. Per-color sizes or global fallback (shared with Shopify variant plan)
        const sizesByColor = draft.enabledSizesByColor as Record<string, string[]> | null;
        const { effectiveVariantIds, effectiveSizesForPayload } = computeEnabledVariantSelection(
          cachedVariants,
          selectedColorNames,
          sizesByColor,
          draft.enabledSizes ?? [],
        );

        // 5. Build payload with computed variant IDs determining enabled state
        const priceBySizeOverride = mergeDraftAndTemplatePriceMaps({
          draftPriceBySizeOverride: draft.priceBySizeOverride,
          templatePriceBySizeDefault: template?.priceBySizeDefault,
        });

        printifyVariantsPayload = buildVariantPayload(
          cachedVariants,
          selectedColorNames,
          effectiveSizesForPayload,
          baseRetailPriceUSD,
          priceBySizeOverride,
        );
        // Override is_enabled based on exact per-color computation
        const enabledSet = new Set(effectiveVariantIds);
        printifyVariantsPayload = printifyVariantsPayload.map((p) => ({
          ...p,
          is_enabled: enabledSet.has(p.id),
        }));
      }
    } catch (err) {
      console.warn(
        "[PublishWorker] Failed to build dynamic variant payload, falling back to dummy prices:",
        err,
      );
    }

    if (!pair && targetDesign) {
      const resolvedSingleImageGroups = await retryWithBackoff(
        async () => {
          const { client: printifyClient } = await getClientForStore(store.id);
          await markFirstExternalWriteStarted(publishAttemptId);
          const imageId = await resolveAndPersistVersionedPrintifyImage({
            client: printifyClient,
            design: targetDesign,
            draft,
            draftDesign,
          });
          const imageVariantIds = printifyVariantsPayload?.length
            ? printifyVariantsPayload.map((variant) => variant.id)
            : variantIds;
          return [{ imageId, variantIds: imageVariantIds }];
        },
        printifyJob.id,
        "PRINTIFY",
        undefined,
        retryOwner,
      );
      if (!resolvedSingleImageGroups) {
        await prisma.listing.update({
          where: { id: listingId },
          data: { status: "PARTIAL_FAILURE" },
        });
        emitEvent("publish.complete", {
          status: "PARTIAL_FAILURE",
          reason: "Printify artwork normalization/upload failed after retries",
        });
        return;
      }
      imageGroups = resolvedSingleImageGroups;
    }

    try {
      if (draftProductId) {
        printifyResult = await retryWithBackoff(
          async () => {
            await markFirstExternalWriteStarted(publishAttemptId);
            return publishExistingPrintifyDraftProduct({
              storeId: store.id,
              draftId: draft.id,
              draftDesignId: draftDesign?.id ?? null,
              productId: draftProductId,
              imageId: !pair ? (imageGroups?.[0]?.imageId ?? "") : "",
              title: listing.title,
              description: listing.descriptionHtml,
              blueprintId: template?.printifyBlueprintId ?? 0,
              printProviderId: template?.printifyPrintProviderId ?? 0,
              variantIds,
              variants: printifyVariantsPayload,
              placementData: printifyPlacementData,
              printAreaByView,
              imageGroups,
              defaultImageId: defaultPrintifyImageId,
            });
          },
          printifyJob.id,
          "PRINTIFY",
          undefined,
          retryOwner,
        );
      } else {
        printifyResult = await retryWithBackoff(
          async () => {
            await markFirstExternalWriteStarted(publishAttemptId);
            return publishToPrintify({
              apiKey: printifyApiKey,
              shopId: externalShopId?.toString() || "",
              title: listing.title,
              description: listing.descriptionHtml,
              blueprintId: template?.printifyBlueprintId ?? 0,
              printProviderId: template?.printifyPrintProviderId ?? 0,
              variantIds,
              variants: printifyVariantsPayload,
              mockupPaths: [],
              selectedMockupIds,
              placementMm: resolvePlacement(printifyPlacementData, "front") ?? undefined,
              printAreaMm: printAreaForView(printAreaByView, "front"),
              product: {
                productType: draft.productType,
                blueprintTitle: template?.blueprintTitle,
                blueprintBrand: template?.blueprintBrand,
              },
              imageGroups,
              defaultImageId: defaultPrintifyImageId,
            });
          },
          printifyJob.id,
          "PRINTIFY",
          undefined,
          retryOwner,
        );
      }
    } catch (err) {
      rethrowIfPublishRetryControl(err);
      console.error("[PublishWorker] Printify stage failed fast:", err);
      const technicalError = err instanceof Error ? err.message : "Fail fast error";
      const isNonRetryable = isNonRetryablePrintifyPublishError(err);
      await prisma.publishJob.update({
        where: { id: printifyJob.id },
        data: {
          status: "FAILED",
          lastError: formatPrintifyPublishError(technicalError),
          lastErrorCode: isNonRetryable ? "PRINTIFY_VALIDATION_FAILED" : "UNKNOWN",
          progressData: { technicalError },
          completedAt: new Date(),
        },
      });
      if (isNonRetryable) throw err;
      printifyResult = null;
    }
  }

  if (printifyResult) {
    await prisma.listing.update({
      where: { id: listingId },
      data: {
        printifyProductId: printifyResult.printifyProductId,
        status: "ACTIVE",
        publishedAt: new Date(),
      },
    });
    await prisma.publishJob.update({
      where: { id: printifyJob.id },
      data: { status: "SUCCEEDED", completedAt: new Date() },
    });
    // Emit printify done before final complete
    emitEvent("publish.printify.done", { printifyProductId: printifyResult.printifyProductId });

    emitEvent("publish.complete", {
      status: "ACTIVE",
      printifyProductId: printifyResult.printifyProductId,
    });
  } else {
    await prisma.listing.update({
      where: { id: listingId },
      data: { status: "PARTIAL_FAILURE" },
    });
    emitEvent("publish.complete", {
      status: "PARTIAL_FAILURE",
      reason: "Printify publish failed after retries",
    });
  }
}

async function runPrintifyShopifyChannelPublish(input: {
  listingId: string;
  listing: any;
  draft: any;
  store: any;
  mockupImages: ShopifyMockupImage[];
  listingColorNames: string[];
  shopifyAccessToken: string;
  isDryRun: boolean;
  publishAttemptId?: string | null;
  retryOwner?: PublishWorkerOptions["retryOwner"];
  assertListingLock?: () => void;
  emitEvent: (type: string, data?: Record<string, unknown>) => void;
}): Promise<void> {
  const {
    listingId,
    listing,
    draft,
    store,
    mockupImages,
    listingColorNames,
    shopifyAccessToken,
    isDryRun,
    publishAttemptId,
    retryOwner,
    assertListingLock,
    emitEvent,
  } = input;
  const globalColorGroupOverrides = await loadColorGroupOverrideMap(store.tenantId);
  const printifyJob = listing.publishJobs.find((job: any) => job.stage === "PRINTIFY");
  const shopifyJob = listing.publishJobs.find((job: any) => job.stage === "SHOPIFY");

  if (!printifyJob) throw new Error("Printify publish job not found");
  if (!shopifyJob) throw new Error("Shopify publish job not found");

  const isManualRepublishAttempt = Boolean(
    progressObject(progressObject(printifyJob.progressData).manualRepublish).state,
  );
  const manualRepublishRequested = requestedManualRepublish(printifyJob.progressData);
  const resumeExistingPrintify =
    printifyJob.status === "SUCCEEDED" &&
    typeof listing.printifyProductId === "string" &&
    listing.printifyProductId.length > 0;
  if (isManualRepublishAttempt && !resumeExistingPrintify) {
    throw new Error("Manual republish requires the existing succeeded Printify product");
  }
  if (!resumeExistingPrintify) {
    await prisma.publishJob.update({
      where: { id: printifyJob.id },
      data: {
        status: "RUNNING",
        completedAt: null,
        nextRetryAt: null,
        reasonCode: null,
        lastErrorCode: null,
        lastError: null,
        ...CLEAR_PUBLISH_JOB_PHASE,
      },
    });
  }
  await prisma.publishJob.update({
    where: { id: shopifyJob.id },
    data: {
      status: "PENDING",
      completedAt: null,
      nextRetryAt: null,
      reasonCode: null,
      lastErrorCode: null,
      lastError: null,
      phase: "WAITING_EXTERNAL",
      progressMessage: PUBLISH_PHASE_LABELS.WAITING_EXTERNAL,
      ...(!resumeExistingPrintify ? { progressData: Prisma.DbNull } : {}),
      phaseStartedAt: new Date(),
    },
  });
  emitEvent("publish.printify.start", { stage: "PRINTIFY" });

  if (isDryRun) {
    await prisma.listing.update({
      where: { id: listingId },
      data: {
        printifyProductId: `dry-run-printify-${Date.now()}`,
        shopifyProductId: `gid://shopify/Product/dry-run-${Date.now()}`,
        status: "ACTIVE",
        publishedAt: new Date(),
      },
    });
    await prisma.publishJob.update({
      where: { id: printifyJob.id },
      data: { status: "SUCCEEDED", completedAt: new Date(), lastError: null },
    });
    await prisma.publishJob.update({
      where: { id: shopifyJob.id },
      data: { status: "SUCCEEDED", completedAt: new Date(), lastError: null },
    });
    emitEvent("publish.complete", { status: "ACTIVE" });
    return;
  }

  const currentWorkerStartedAt = new Date().toISOString();
  const syncWindowStartedAt = resolveShopifySyncWindowStartedAt({
    attemptLineage: resolvePublishAttemptLineage(
      Array.isArray(listing.publishAttempts) ? listing.publishAttempts : [],
      publishAttemptId ?? listing.activePublishAttemptId,
    ),
    listingCreatedAt: listing.createdAt,
    currentWorkerStartedAt,
  });
  const printifyClientContext = await getClientForStore(store.id);
  const {
    client: printifyClient,
    externalShopId,
    merchantAccountId,
    close: closePrintifyClient,
  } = printifyClientContext;
  type PrintifyStep = (assertLock: () => void) => Promise<void>;
  const runPrintifyStep: (fn: PrintifyStep) => Promise<void> =
    resumeExistingPrintify && !manualRepublishRequested
      ? (fn) => fn(() => {})
      : (fn) => withPrintifyMerchantLock(merchantAccountId, fn);
  try {
    const draftDesign = listing.wizardDraftDesignId
      ? (draft.draftDesigns?.find((entry: any) => entry.id === listing.wizardDraftDesignId) ?? null)
      : null;
    let printifyRows: ReturnType<typeof extractEnabledPrintifyVariantMatrix> | null = null;
    let printifyProductResult: {
      productId: string;
      images: unknown[];
      imageGroups?: Array<{ imageId: string; variantIds: number[] }>;
    } | null = null;

    try {
      await runPrintifyStep(async (assertLock) => {
        const publishInput = resumeExistingPrintify
          ? null
          : await retryWithBackoff(
              async () => {
                assertLock();
                return resolvePrintifyProductPublishInput({
                  listing,
                  draft,
                  draftDesign,
                  printifyClient,
                  externalShopId,
                  printifyShopId: printifyClientContext.printifyShopId,
                  tenantId: printifyClientContext.tenantId,
                  preferredAccountId: printifyClientContext.merchantAccountId,
                  productId:
                    listing.printifyProductId ??
                    draftDesign?.printifyDraftProductId ??
                    draft.printifyDraftProductId ??
                    null,
                  globalColorGroupOverrides,
                  beforeExternalWrite: async () => {
                    assertLock();
                    await markFirstExternalWriteStarted(publishAttemptId);
                  },
                });
              },
              printifyJob.id,
              "PRINTIFY",
              undefined,
              retryOwner,
            );
        const printifyRecoveryData = publishInput ? buildPrintifyRecoveryData(publishInput) : null;
        if (printifyRecoveryData) {
          printifyJob.progressData = mergeProgressData(
            printifyJob.progressData,
            printifyRecoveryData,
          );
          await prisma.publishJob.update({
            where: { id: printifyJob.id },
            data: {
              progressData: mergeProgressData(printifyJob.progressData, printifyRecoveryData),
            },
          });
        }

        let productIdForAttempt = publishInput?.productId ?? listing.printifyProductId ?? null;
        if (resumeExistingPrintify) {
          printifyProductResult = { productId: listing.printifyProductId!, images: [] };
          console.log(
            "[PublishWorker] Skipping Printify publish; resuming existing Printify product",
            {
              listingId,
              printifyProductId: printifyProductResult.productId,
            },
          );
        } else if (publishInput) {
          printifyProductResult = await retryWithBackoff(
            async () => {
              assertLock();
              try {
                return await createOrUpdatePrintifyProduct({
                  client: printifyClient,
                  shopId: externalShopId,
                  productId: productIdForAttempt,
                  logContext: { draftId: draft.id, listingId, publishAttemptId },
                  blueprintId: publishInput.blueprintId,
                  printProviderId: publishInput.printProviderId,
                  variantIds: publishInput.variantIds,
                  variants: publishInput.variants,
                  imageId: publishInput.imageId,
                  imageGroups: publishInput.imageGroups,
                  defaultImageId: publishInput.defaultImageId,
                  placementData: publishInput.placementData,
                  printAreaByView: publishInput.printAreaByView,
                  title: listing.title,
                  description: listing.descriptionHtml,
                  tags: normalizeExternalTags(listing.tags),
                  salesChannelCollections: normalizeOrganizationCollections(
                    listing.organizationCollections,
                  ),
                });
              } catch (err) {
                if (isTransientPrintifyCreateError(err) && !productIdForAttempt) {
                  let candidate: { id: string } | null = null;
                  try {
                    candidate = await findRecentPrintifyProductCandidate({
                      client: printifyClient,
                      shopId: externalShopId,
                      title: listing.title,
                      blueprintId: publishInput.blueprintId,
                      printProviderId: publishInput.printProviderId,
                      expectedSkuSet: skuSetFromPrintifyPayloadVariants(publishInput.variants),
                    });
                  } catch (candidateErr) {
                    console.warn(
                      "[PublishWorker] Failed to check recent Printify product after transient create error:",
                      {
                        listingId,
                        shopId: externalShopId,
                        error:
                          candidateErr instanceof Error
                            ? candidateErr.message
                            : String(candidateErr),
                      },
                    );
                  }
                  if (candidate) {
                    productIdForAttempt = candidate.id;
                    assertLock();
                    return createOrUpdatePrintifyProduct({
                      client: printifyClient,
                      shopId: externalShopId,
                      productId: candidate.id,
                      logContext: { draftId: draft.id, listingId, publishAttemptId },
                      blueprintId: publishInput.blueprintId,
                      printProviderId: publishInput.printProviderId,
                      variantIds: publishInput.variantIds,
                      variants: publishInput.variants,
                      imageId: publishInput.imageId,
                      imageGroups: publishInput.imageGroups,
                      defaultImageId: publishInput.defaultImageId,
                      placementData: publishInput.placementData,
                      printAreaByView: publishInput.printAreaByView,
                      title: listing.title,
                      description: listing.descriptionHtml,
                      tags: normalizeExternalTags(listing.tags),
                      salesChannelCollections: normalizeOrganizationCollections(
                        listing.organizationCollections,
                      ),
                    });
                  }
                }
                throw err;
              }
            },
            printifyJob.id,
            "PRINTIFY",
            undefined,
            retryOwner,
          );
        }

        if (!printifyProductResult) {
          return;
        }

        await persistPrintifyProductRefs({
          listingId,
          draftId: draft.id,
          draftDesignId: draftDesign?.id ?? null,
          productId: printifyProductResult.productId,
        });

        let printifyProduct: Awaited<ReturnType<typeof printifyClient.getProduct>>;
        try {
          printifyProduct =
            !resumeExistingPrintify && printifyProductResult.imageGroups?.length
              ? await getAndVerifyPrintifyProductImageGroups({
                  client: printifyClient,
                  shopId: externalShopId,
                  productId: printifyProductResult.productId,
                  expectedImageGroups: printifyProductResult.imageGroups,
                })
              : await printifyClient.getProduct(externalShopId, printifyProductResult.productId);
        } catch (err) {
          if (
            isManualRepublishAttempt ||
            !resumeExistingPrintify ||
            !(err instanceof PrintifyNotFoundError)
          ) {
            throw err;
          }

          const recoveryData = getPrintifyRecoveryDataFromJob(printifyJob);
          const expectedSkuSet = recoveryData
            ? new Set(recoveryData.expectedSkus)
            : skuSetFromListingVariants(listing);
          const recovered = await recoverPrintifyProductByExactSkuSet({
            client: printifyClient,
            shopId: externalShopId,
            listing,
            expectedSkuSet,
            blueprintId: recoveryData?.blueprintId ?? null,
            printProviderId: recoveryData?.printProviderId ?? null,
          });
          if (!recovered) {
            throw new Error(
              expectedSkuSet.size === 0
                ? `MISSING_PRINTIFY_PRODUCT: ${printifyProductResult.productId} was not found and listing has no SKU set for recovery`
                : `MISSING_PRINTIFY_PRODUCT: ${printifyProductResult.productId} was not found and no exact SKU-set replacement was found`,
            );
          }

          printifyProductResult = { productId: recovered.id, images: [] };
          await persistPrintifyProductRefs({
            listingId,
            draftId: draft.id,
            draftDesignId: draftDesign?.id ?? null,
            productId: recovered.id,
          });
          printifyProduct = recovered.product;
          console.warn("[PublishWorker] Recovered missing Printify product by exact SKU set", {
            listingId,
            oldPrintifyProductId: listing.printifyProductId,
            recoveredPrintifyProductId: recovered.id,
          });
        }

        const printifyExternalIds = printifyProduct.external
          ? (Array.isArray(printifyProduct.external)
              ? printifyProduct.external
              : [printifyProduct.external]
            )
              .map((entry) => entry?.id?.trim())
              .filter((id): id is string => Boolean(id))
          : [];
        console.log("[PublishWorker] Printify product ready for publish", {
          draftId: draft.id,
          listingId,
          publishAttemptId,
          printifyShopId: externalShopId,
          printifyProductId: printifyProduct.id,
          blueprintId: printifyProduct.blueprint_id,
          printProviderId: printifyProduct.print_provider_id,
          isLocked: printifyProduct.is_locked ?? null,
          visible: printifyProduct.visible ?? null,
          externalProductIds: printifyExternalIds,
          variantCount: printifyProduct.variants?.length ?? 0,
          enabledVariantCount:
            printifyProduct.variants?.filter((variant) => variant.is_enabled).length ?? 0,
          printAreaCount: printifyProduct.print_areas?.length ?? 0,
          imageCount: printifyProduct.images?.length ?? 0,
        });

        printifyRows = extractEnabledPrintifyVariantMatrix(printifyProduct);
        if (manualRepublishRequested) {
          const rows = printifyRows;
          await republishExistingPrintify({
            productId: printifyProductResult.productId,
            isLocked: async () => {
              const current = await printifyClient.getProduct(
                externalShopId,
                printifyProductResult!.productId,
              );
              const externalProductIds = current.external
                ? (Array.isArray(current.external) ? current.external : [current.external])
                    .map((entry) => entry?.id?.trim())
                    .filter((id): id is string => Boolean(id))
                : [];
              const isLocked = current.is_locked !== false || externalProductIds.length > 0;
              console.log("[PublishWorker] Manual Printify republish product preflight", {
                draftId: draft.id,
                listingId,
                publishAttemptId,
                printifyShopId: externalShopId,
                printifyProductId: printifyProductResult!.productId,
                printifyIsLocked: current.is_locked ?? null,
                manualRepublishBlocked: isLocked,
                visible: current.visible ?? null,
                externalProductIds,
                variantCount: current.variants?.length ?? 0,
                enabledVariantCount:
                  current.variants?.filter((variant) => variant.is_enabled).length ?? 0,
              });
              return isLocked;
            },
            discoverShopify: async () => {
              let hasCandidate = false;
              try {
                await waitForPrintifyShopifySync({
                  draftId: draft.id,
                  listingId,
                  publishAttemptId,
                  printifyClient,
                  printifyShopId: externalShopId,
                  printifyProductId: printifyProductResult!.productId,
                  existingShopifyProductId: listing.shopifyProductId,
                  shopifyClient: new ShopifyClient(store.shopifyDomain!, shopifyAccessToken),
                  printifyRows: rows,
                  // Retry discovery must include products from previous attempts.
                  syncWindowStartedAt: new Date(0).toISOString(),
                  title: listing.title,
                  timeoutMs: 0,
                  intervalMs: 0,
                  targetedSearchIntervalMs: 0,
                  singleAttempt: true,
                  strictDiscovery: true,
                  onPoll: async (snapshot) => {
                    hasCandidate ||= snapshot.candidateCount > 0 || snapshot.externalCount > 0;
                    console.log("[PublishWorker] Manual republish Shopify preflight", {
                      draftId: draft.id,
                      listingId,
                      publishAttemptId,
                      printifyShopId: externalShopId,
                      ...snapshot,
                    });
                  },
                  onShopifyProductFound: async ({ shopifyProductId }) => {
                    hasCandidate = true;
                    listing.shopifyProductId = shopifyProductId;
                    await prisma.listing.update({
                      where: { id: listingId },
                      data: { shopifyProductId },
                    });
                  },
                });
                return true;
              } catch (error) {
                if (!(error instanceof ShopifySyncTimeoutError)) throw error;
                return hasCandidate;
              }
            },
            persist: async (audit) => {
              console.log("[PublishWorker] Manual Printify republish", {
                draftId: draft.id,
                listingId,
                publishAttemptId,
                printifyShopId: externalShopId,
                ...audit,
              });
              await prisma.publishJob.update({
                where: { id: printifyJob.id },
                data: {
                  progressData: mergeProgressData(printifyJob.progressData, {
                    manualRepublish: {
                      ...progressObject(progressObject(printifyJob.progressData).manualRepublish),
                      ...audit,
                    } as Prisma.InputJsonObject,
                  }),
                },
              });
            },
            publish: async () => {
              assertListingLock?.();
              assertLock();
              await markFirstExternalWriteStarted(publishAttemptId);
              const publishPayload = {
                title: true,
                description: true,
                images: false,
                variants: true,
                tags: true,
                keyFeatures: true,
                shipping_template: true,
              };
              console.log("[PublishWorker] Sending manual Printify publish", {
                draftId: draft.id,
                listingId,
                publishAttemptId,
                printifyShopId: externalShopId,
                printifyProductId: printifyProductResult!.productId,
                payload: publishPayload,
              });
              return printifyClient.publishProduct(
                externalShopId,
                printifyProductResult!.productId,
                publishPayload,
              );
            },
          });
        }
        if (!resumeExistingPrintify) {
          assertLock();
          await markFirstExternalWriteStarted(publishAttemptId);
          const publishPayload = {
            title: true,
            description: true,
            images: false,
            variants: true,
            tags: true,
            keyFeatures: true,
            shipping_template: true,
          };
          console.log("[PublishWorker] Sending Printify publish", {
            draftId: draft.id,
            listingId,
            publishAttemptId,
            printifyShopId: externalShopId,
            printifyProductId: printifyProductResult.productId,
            payload: publishPayload,
          });
          const publishResponse = await printifyClient.publishProduct(
            externalShopId,
            printifyProductResult.productId,
            publishPayload,
          );
          const printifyPublish = {
            acceptedAt: new Date().toISOString(),
            productId: printifyProductResult.productId,
            response: JSON.stringify(publishResponse ?? null).slice(0, 2000),
          };
          console.log("[PublishWorker] Printify publish accepted", {
            draftId: draft.id,
            listingId,
            publishAttemptId,
            printifyShopId: externalShopId,
            ...printifyPublish,
          });
          await prisma.publishJob.update({
            where: { id: printifyJob.id },
            data: {
              progressData: mergeProgressData(printifyJob.progressData, { printifyPublish }),
            },
          });
        }
      });
    } catch (err) {
      rethrowIfPublishRetryControl(err);
      if (manualRepublishRequested) {
        if (err instanceof AmbiguousExternalWriteError) throw err;
        console.error("[PublishWorker] Manual republish stopped before confirmation", {
          listingId,
          publishAttemptId,
          error: err instanceof Error ? err.message : String(err),
        });
        throw new AmbiguousExternalWriteError({
          stage: "PRINTIFY",
          reasonCode: "PRINTIFY_AMBIGUOUS_WRITE",
          operation: "republish-existing-preflight",
        });
      }
      if (err instanceof PrintifyVariantLimitError) throw err;
      const technicalError = err instanceof Error ? err.message : null;
      const error = formatPrintifyPublishError(technicalError);
      const isNonRetryable = isNonRetryablePrintifyPublishError(err);
      await prisma.publishJob.update({
        where: { id: printifyJob.id },
        data: {
          status: "FAILED",
          lastError: error,
          lastErrorCode: isNonRetryable ? "PRINTIFY_VALIDATION_FAILED" : "UNKNOWN",
          progressData: technicalError ? { technicalError } : Prisma.DbNull,
          completedAt: new Date(),
        },
      });
      await prisma.listing.update({ where: { id: listingId }, data: { status: "FAILED" } });
      emitEvent("publish.failed", {
        stage: "PRINTIFY",
        error: isNonRetryable && technicalError ? technicalError : error,
      });
      if (isNonRetryable) throw err;
      return;
    }

    const resolvedPrintifyProductResult = printifyProductResult as {
      productId: string;
      images: unknown[];
      imageGroups?: Array<{ imageId: string; variantIds: number[] }>;
    } | null;

    if (!resolvedPrintifyProductResult) {
      const error = "Tạo hoặc cập nhật sản phẩm Printify thất bại";
      await prisma.listing.update({ where: { id: listingId }, data: { status: "FAILED" } });
      emitEvent("publish.failed", {
        stage: "PRINTIFY",
        error,
      });
      return;
    }
    const resolvedPrintifyRows = printifyRows as ReturnType<
      typeof extractEnabledPrintifyVariantMatrix
    > | null;
    if (!resolvedPrintifyRows) {
      const error = "Không đọc được ma trận phiên bản Printify sau khi tạo sản phẩm";
      await prisma.listing.update({ where: { id: listingId }, data: { status: "FAILED" } });
      emitEvent("publish.failed", {
        stage: "PRINTIFY",
        error,
      });
      return;
    }

    await prisma.listing.update({
      where: { id: listingId },
      data: { printifyProductId: resolvedPrintifyProductResult.productId },
    });
    await prisma.publishJob.update({
      where: { id: printifyJob.id },
      data: {
        status: "SUCCEEDED",
        completedAt: new Date(),
        lastError: null,
        phase: null,
        progressMessage: null,
        phaseStartedAt: null,
      },
    });
    emitEvent("publish.printify.done", {
      printifyProductId: resolvedPrintifyProductResult.productId,
    });

    emitEvent("publish.shopify.start", { stage: "SHOPIFY" });
    await prisma.publishJob.update({
      where: { id: shopifyJob.id },
      data: {
        status: "RUNNING",
        completedAt: null,
        nextRetryAt: null,
        reasonCode: null,
        lastErrorCode: null,
        lastError: null,
      },
    });
    await setPublishJobPhase({
      jobId: shopifyJob.id,
      phase: "WAITING_EXTERNAL",
      emitEvent,
    });

    const fallbackWaitingSince = new Date().toISOString();
    const reconcileState = readShopifyExternalReconcileState(
      shopifyJob.progressData,
      fallbackWaitingSince,
    );
    if (!resumeExistingPrintify) {
      const retryAt = await scheduleShopifyExternalReconcile({
        jobId: shopifyJob.id,
        progressData: shopifyJob.progressData,
        completedChecks: 0,
        waitingSince: fallbackWaitingSince,
        emitEvent,
      });
      throw new ShopifyExternalPendingError(retryAt);
    }

    let syncMatch: ShopifySyncMatch;
    let latestShopifySyncProgress: Prisma.InputJsonObject | null = null;
    try {
      syncMatch = await waitForPrintifyShopifySync({
        draftId: draft.id,
        listingId,
        publishAttemptId,
        printifyClient,
        printifyShopId: externalShopId,
        printifyProductId: resolvedPrintifyProductResult.productId,
        existingShopifyProductId: listing.shopifyProductId,
        shopifyClient: new ShopifyClient(store.shopifyDomain!, shopifyAccessToken),
        printifyRows: resolvedPrintifyRows,
        syncWindowStartedAt,
        title: listing.title,
        timeoutMs: 0,
        intervalMs: 0,
        targetedSearchIntervalMs: 0,
        singleAttempt: true,
        onPoll: async (snapshot) => {
          const shopifySync = {
            elapsedMs: snapshot.elapsedMs,
            externalCount: snapshot.externalCount,
            candidateCount: snapshot.candidateCount,
            bestOverlap: snapshot.bestOverlap,
            bestCandidate: snapshot.bestCandidate,
            shopifyDiscoveryMode: snapshot.shopifyDiscoveryMode,
            shopifyRequestCount: snapshot.shopifyRequestCount,
            targetedSearchCount: snapshot.targetedSearchCount,
            externalValidationCount: snapshot.externalValidationCount,
            lastTargetedSearchAt: snapshot.lastTargetedSearchAt,
            nextTargetedSearchAt: snapshot.nextTargetedSearchAt,
            requestedQueryCost: snapshot.requestedQueryCost,
            currentlyAvailable: snapshot.currentlyAvailable,
            throttleBackoffMs: snapshot.throttleBackoffMs,
          };
          latestShopifySyncProgress = shopifySync;
          await prisma.publishJob.update({
            where: { id: shopifyJob.id },
            data: {
              progressData: mergeProgressData(shopifyJob.progressData, {
                shopifySync,
              }),
            },
          });
        },
        onShopifyProductFound: async ({ shopifyProductId, source }) => {
          await prisma.listing.update({
            where: { id: listingId },
            data: { shopifyProductId },
          });
          await setPublishJobPhase({
            jobId: shopifyJob.id,
            phase: "WAITING_VARIANTS",
            data: { shopifyProductId, source },
            emitEvent,
          });
        },
        log: (message, data) =>
          console.log(message, {
            draftId: draft.id,
            listingId,
            publishAttemptId,
            printifyShopId: externalShopId,
            ...data,
          }),
      });
    } catch (err) {
      rethrowIfPublishRetryControl(err);
      const isSyncTimeout = err instanceof ShopifySyncTimeoutError;
      const completedChecks = reconcileState.completedChecks + 1;
      const totalWaitMs = Date.now() - Date.parse(reconcileState.waitingSince);
      if (isSyncTimeout && totalWaitMs < SHOPIFY_EXTERNAL_MAX_WAIT_MS) {
        const retryAt = await scheduleShopifyExternalReconcile({
          jobId: shopifyJob.id,
          progressData: shopifyJob.progressData,
          completedChecks,
          waitingSince: reconcileState.waitingSince,
          latestShopifySyncProgress,
          emitEvent,
        });
        throw new ShopifyExternalPendingError(retryAt);
      }

      const technicalError = isSyncTimeout
        ? `Shopify external product was not available after ${Math.max(0, totalWaitMs)}ms`
        : err instanceof Error
          ? err.message
          : null;
      const message = isSyncTimeout
        ? publishUserMessageForCode("SHOPIFY_SYNC_TIMEOUT")
        : "Chưa xác nhận được sản phẩm Shopify sau khi Printify publish";
      const lastErrorCode = isSyncTimeout ? "SHOPIFY_SYNC_TIMEOUT" : null;
      await prisma.publishJob.update({
        where: { id: shopifyJob.id },
        data: {
          status: "FAILED",
          lastError: message,
          lastErrorCode,
          progressData:
            latestShopifySyncProgress || technicalError
              ? mergeProgressData(shopifyJob.progressData, {
                  ...(latestShopifySyncProgress ? { shopifySync: latestShopifySyncProgress } : {}),
                  ...(technicalError ? { technicalError } : {}),
                })
              : Prisma.DbNull,
          completedAt: new Date(),
        },
      });
      await prisma.listing.update({
        where: { id: listingId },
        data: { status: "PARTIAL_FAILURE" },
      });
      emitEvent("publish.complete", { status: "PARTIAL_FAILURE", reason: message });
      return;
    }

    const shopifyClient = new ShopifyClient(store.shopifyDomain!, shopifyAccessToken);
    const primaryColorName = pickPrimaryColorName(mockupImages);

    await setPublishJobPhase({
      jobId: shopifyJob.id,
      phase: "UPDATING_ORGANIZATION",
      data: { shopifyProductId: syncMatch.shopifyProductId },
      emitEvent,
    });

    try {
      await updateProductCategory({
        client: shopifyClient,
        productId: syncMatch.shopifyProductId,
        productType: draft.template?.blueprintTitle ?? draft.productType,
      });
    } catch (err) {
      console.warn("[PublishWorker] Shopify category post-sync failed (non-fatal):", {
        listingId,
        shopifyProductId: syncMatch.shopifyProductId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      await attachProductToManualCollections({
        client: shopifyClient,
        productId: syncMatch.shopifyProductId,
        collections: listing.organizationCollections ?? [],
      });
    } catch (err) {
      const technicalError = err instanceof Error ? err.message : null;
      const message = "Cập nhật bộ sưu tập Shopify thất bại";
      await prisma.publishJob.update({
        where: { id: shopifyJob.id },
        data: {
          status: "FAILED",
          lastError: message,
          progressData: technicalError ? { technicalError } : Prisma.DbNull,
          completedAt: new Date(),
        },
      });
      await prisma.listing.update({
        where: { id: listingId },
        data: { status: "PARTIAL_FAILURE" },
      });
      emitEvent("publish.complete", { status: "PARTIAL_FAILURE", reason: message });
      return;
    }

    try {
      const orderedMockupImages = orderMockupImagesByPrimary(
        mockupImages,
        listingColorNames,
        primaryColorName,
      );
      await repairAndVerifyShopifyPostSync({
        client: shopifyClient,
        productId: syncMatch.shopifyProductId,
        productTitle: listing.title,
        printifyRows: resolvedPrintifyRows,
        mockupImages: orderedMockupImages,
        primaryColorName,
        sizesInOrder: draft.enabledSizes ?? [],
        onPhaseChange: (phase) =>
          setPublishJobPhase({
            jobId: shopifyJob.id,
            phase,
            data: { shopifyProductId: syncMatch.shopifyProductId },
            emitEvent,
          }),
      });
    } catch (err) {
      const technicalError = err instanceof Error ? err.message : null;
      const message = "Chuẩn hóa tùy chọn, phiên bản và hình ảnh Shopify thất bại";
      await prisma.publishJob.update({
        where: { id: shopifyJob.id },
        data: {
          status: "FAILED",
          lastError: message,
          progressData: technicalError ? { technicalError } : Prisma.DbNull,
          completedAt: new Date(),
        },
      });
      await prisma.listing.update({
        where: { id: listingId },
        data: { status: "PARTIAL_FAILURE" },
      });
      emitEvent("publish.complete", { status: "PARTIAL_FAILURE", reason: message });
      return;
    }

    await persistPrintifyShopifyVariantMapping({
      listingId,
      shopifyProductId: syncMatch.shopifyProductId,
      printifyProductId: resolvedPrintifyProductResult.productId,
      printifyRows: resolvedPrintifyRows,
      variantsBySku: syncMatch.variantsBySku,
    });

    await setPublishJobPhase({
      jobId: shopifyJob.id,
      phase: "PUBLISHING_CHANNELS",
      data: { shopifyProductId: syncMatch.shopifyProductId },
      emitEvent,
    });
    try {
      await publishShopifyChannelsStrict(shopifyClient, syncMatch.shopifyProductId);
    } catch (err) {
      const technicalError = err instanceof Error ? err.message : null;
      const message = "Đưa sản phẩm lên các kênh bán hàng Shopify thất bại";
      await prisma.publishJob.update({
        where: { id: shopifyJob.id },
        data: {
          status: "FAILED",
          lastError: message,
          progressData: technicalError ? { technicalError } : Prisma.DbNull,
          completedAt: new Date(),
        },
      });
      await prisma.listing.update({
        where: { id: listingId },
        data: { status: "PARTIAL_FAILURE" },
      });
      emitEvent("publish.complete", { status: "PARTIAL_FAILURE", reason: message });
      return;
    }

    if (store.printifyShop?.unpublishAfterShopifySync) {
      try {
        const unpublish = await unpublishPrintifyUntilUnlinked({
          client: printifyClient,
          shopId: externalShopId,
          productId: resolvedPrintifyProductResult.productId,
        });
        if (!unpublish.unlinked) {
          throw new Error(
            `Printify product still linked to Shopify after ${unpublish.attempts} unpublish attempts`,
          );
        }
        emitEvent("publish.printify.unpublished", {
          printifyProductId: resolvedPrintifyProductResult.productId,
          shopifyProductId: syncMatch.shopifyProductId,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn("[PublishWorker] Printify post-sync unpublish failed (non-fatal):", {
          listingId,
          storeId: store.id,
          printifyProductId: resolvedPrintifyProductResult.productId,
          shopifyProductId: syncMatch.shopifyProductId,
          error: message,
        });
        emitEvent("publish.printify.unpublish_failed", {
          printifyProductId: resolvedPrintifyProductResult.productId,
          shopifyProductId: syncMatch.shopifyProductId,
          error: message,
        });
      }
    }

    await prisma.publishJob.update({
      where: { id: shopifyJob.id },
      data: {
        status: "SUCCEEDED",
        completedAt: new Date(),
        lastError: null,
        ...CLEAR_PUBLISH_JOB_PHASE,
      },
    });
    await prisma.listing.update({
      where: { id: listingId },
      data: { status: "ACTIVE", publishedAt: new Date() },
    });
    emitEvent("publish.shopify.done", { shopifyProductId: syncMatch.shopifyProductId });
    emitEvent("publish.complete", {
      status: "ACTIVE",
      printifyProductId: resolvedPrintifyProductResult.productId,
      shopifyProductId: syncMatch.shopifyProductId,
    });
  } finally {
    closePrintifyClient();
  }
}

async function persistPrintifyProductRefs(input: {
  listingId: string;
  draftId: string;
  draftDesignId: string | null;
  productId: string;
}): Promise<void> {
  await prisma.listing.update({
    where: { id: input.listingId },
    data: { printifyProductId: input.productId },
  });

  if (input.draftDesignId) {
    await prisma.wizardDraftDesign.update({
      where: { id: input.draftDesignId },
      data: { printifyDraftProductId: input.productId, lastError: null },
    });
    return;
  }

  await prisma.wizardDraft.update({
    where: { id: input.draftId },
    data: { printifyDraftProductId: input.productId },
  });
}

async function persistPrintifyShopifyVariantMapping(input: {
  listingId: string;
  shopifyProductId: string;
  printifyProductId: string;
  printifyRows: Array<{
    printifyVariantId: number;
    sku: string;
    colorName: string;
    colorHex: string | null;
    size: string;
  }>;
  variantsBySku: Map<string, { shopifyVariantId: string }>;
}): Promise<void> {
  const rows = input.printifyRows.map((row) => {
    const shopify = input.variantsBySku.get(row.sku);
    if (!shopify) throw new Error(`Missing Shopify variant for SKU ${row.sku}`);
    return {
      listingId: input.listingId,
      colorName: row.colorName,
      colorHex: row.colorHex ?? "",
      size: row.size,
      sku: row.sku,
      printifyVariantId: String(row.printifyVariantId),
      shopifyVariantId: shopify.shopifyVariantId,
    };
  });

  await prisma.$transaction([
    prisma.listingVariant.deleteMany({ where: { listingId: input.listingId } }),
    prisma.listingVariant.createMany({ data: rows }),
    prisma.listing.update({
      where: { id: input.listingId },
      data: {
        shopifyProductId: input.shopifyProductId,
        printifyProductId: input.printifyProductId,
      },
    }),
  ]);
}

function expectedRowsFromVariantPlan(
  variantPlan: ShopifyVariantPlanItem[],
): ExpectedShopifyVariantRow[] {
  return variantPlan.map((variant) => {
    const sku = variant.sku?.trim();
    if (!sku)
      throw new Error(
        `Missing SKU for Shopify Direct variant ${variant.colorName} / ${variant.size ?? "ONE_SIZE"}`,
      );
    return {
      sku,
      colorName: variant.colorName,
      size: variant.size ?? "ONE_SIZE",
    };
  });
}

async function persistDirectShopifyVariantMapping(input: {
  listingId: string;
  variantPlan: ShopifyVariantPlanItem[];
  variantNodes: Array<{ id: string; sku: string | null }>;
}): Promise<void> {
  const shopifyVariantBySku = new Map<string, string>();
  for (const node of input.variantNodes) {
    const sku = node.sku?.trim();
    if (sku) shopifyVariantBySku.set(sku, node.id);
  }

  const rows = input.variantPlan.map((variant) => {
    const sku = variant.sku?.trim();
    if (!sku)
      throw new Error(
        `Missing SKU for Shopify Direct variant ${variant.colorName} / ${variant.size ?? "ONE_SIZE"}`,
      );
    const shopifyVariantId = shopifyVariantBySku.get(sku);
    if (!shopifyVariantId) throw new Error(`Missing Shopify variant for SKU ${sku}`);
    return {
      listingId: input.listingId,
      colorName: variant.colorName,
      colorHex: variant.colorHex ?? "",
      size: variant.size ?? "ONE_SIZE",
      sku,
      printifyVariantId: String(variant.printifyVariantId),
      shopifyVariantId,
    };
  });

  await prisma.$transaction([
    prisma.listingVariant.deleteMany({ where: { listingId: input.listingId } }),
    prisma.listingVariant.createMany({ data: rows }),
  ]);
}

async function publishShopifyChannelsStrict(
  client: ShopifyClient,
  shopifyProductId: string,
): Promise<void> {
  const channelResult = await publishToAllChannels(client, shopifyProductId);
  if (channelResult.attempted === 0 || channelResult.failed.length > 0) {
    const failures = channelResult.failed
      .map((failure) => `${failure.publicationId}: ${failure.message}`)
      .join("; ");
    throw new Error(
      failures || `No Shopify publications were available for product ${shopifyProductId}`,
    );
  }
}

function isTransientPrintifyCreateError(error: unknown): boolean {
  return error instanceof PrintifyApiError && error.status >= 500 && error.status < 600;
}

async function findRecentPrintifyProductCandidate(input: {
  client: Awaited<ReturnType<typeof getClientForStore>>["client"];
  shopId: number;
  title: string;
  blueprintId: number;
  printProviderId: number;
  expectedSkuSet: Set<string>;
}): Promise<{ id: string } | null> {
  const matches: Array<{ id: string }> = [];
  for (let page = 1; page <= 10; page += 1) {
    const result = await input.client.getProducts(input.shopId, page);
    for (const product of result.data ?? []) {
      if (!matchesPrintifyCatalog(product, input.blueprintId, input.printProviderId)) continue;
      if (input.expectedSkuSet.size > 0) {
        const productSkuSet = enabledSkuSetFromPrintifyProduct(product);
        if (!sameStringSet(input.expectedSkuSet, productSkuSet)) continue;
      } else {
        const title = product.title?.trim();
        if (title !== input.title && title !== `Copy of ${input.title}`) continue;
      }
      matches.push({ id: product.id });
    }
  }
  if (matches.length > 1) {
    throw new Error(
      `AMBIGUOUS_PRINTIFY_PRODUCT: found ${matches.length} recent Printify candidates after create retry`,
    );
  }
  if (matches.length === 1) return matches[0];
  return null;
}

function skuSetFromListingVariants(listing: any): Set<string> {
  const variants = Array.isArray(listing?.variants) ? listing.variants : [];
  return new Set(
    variants
      .map((variant: any) => (typeof variant.sku === "string" ? variant.sku.trim() : ""))
      .filter(Boolean),
  );
}

function skuSetFromPrintifyPayloadVariants(
  variants: Array<{ sku?: string; is_enabled: boolean; is_available?: boolean }> | undefined,
): Set<string> {
  return new Set(
    (variants ?? [])
      .filter((variant) => variant.is_enabled && variant.is_available !== false)
      .map((variant) => variant.sku?.trim() ?? "")
      .filter(Boolean),
  );
}

function formatPrintifyPublishError(message: string | null): string {
  if (message?.startsWith("MISSING_PRINTIFY_PRODUCT")) {
    return "Không tìm thấy sản phẩm Printify để tiếp tục publish";
  }
  if (message?.startsWith("AMBIGUOUS_PRINTIFY_PRODUCT")) {
    return "Tìm thấy nhiều sản phẩm Printify trùng dữ liệu, cần kiểm tra thủ công";
  }
  return "Tạo hoặc cập nhật sản phẩm Printify thất bại";
}

type PrintifyRecoveryData = {
  expectedSkus: string[];
  blueprintId: number;
  printProviderId: number;
};

function buildPrintifyRecoveryData(input: {
  blueprintId: number;
  printProviderId: number;
  variants?: Array<{ sku?: string; is_enabled: boolean; is_available?: boolean }>;
}): Prisma.InputJsonObject {
  const expectedSkus = Array.from(
    new Set(
      (input.variants ?? [])
        .filter((variant) => variant.is_enabled && variant.is_available !== false)
        .map((variant) => variant.sku?.trim() ?? "")
        .filter(Boolean),
    ),
  );
  return {
    expectedSkus,
    blueprintId: input.blueprintId,
    printProviderId: input.printProviderId,
  };
}

function getPrintifyRecoveryDataFromJob(job: any): PrintifyRecoveryData | null {
  const data = job?.progressData;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const expectedSkus = Array.isArray((data as any).expectedSkus)
    ? (data as any).expectedSkus.filter(
        (sku: unknown): sku is string => typeof sku === "string" && sku.trim().length > 0,
      )
    : [];
  const blueprintId = Number((data as any).blueprintId);
  const printProviderId = Number((data as any).printProviderId);
  if (
    expectedSkus.length === 0 ||
    !Number.isFinite(blueprintId) ||
    !Number.isFinite(printProviderId)
  ) {
    return null;
  }
  return { expectedSkus, blueprintId, printProviderId };
}

function enabledSkuSetFromPrintifyProduct(product: any): Set<string> {
  const variants = Array.isArray(product?.variants) ? product.variants : [];
  return new Set(
    variants
      .filter((variant: any) => variant?.is_enabled !== false && variant?.is_available !== false)
      .map((variant: any) => (typeof variant.sku === "string" ? variant.sku.trim() : ""))
      .filter(Boolean),
  );
}

function sameStringSet(left: Set<string>, right: Set<string>): boolean {
  if (left.size === 0 || left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function productCatalogId(product: any, snakeKey: string, camelKey: string): number | null {
  const raw = product?.[snakeKey] ?? product?.[camelKey];
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function matchesPrintifyCatalog(
  product: any,
  blueprintId: number | null,
  printProviderId: number | null,
): boolean {
  if (blueprintId !== null) {
    const productBlueprintId = productCatalogId(product, "blueprint_id", "blueprintId");
    if (productBlueprintId !== blueprintId) return false;
  }
  if (printProviderId !== null) {
    const productPrintProviderId = productCatalogId(
      product,
      "print_provider_id",
      "printProviderId",
    );
    if (productPrintProviderId !== printProviderId) return false;
  }
  return true;
}

async function recoverPrintifyProductByExactSkuSet(input: {
  client: Awaited<ReturnType<typeof getClientForStore>>["client"];
  shopId: number;
  listing: any;
  expectedSkuSet: Set<string>;
  blueprintId: number | null;
  printProviderId: number | null;
}): Promise<{ id: string; product: any } | null> {
  if (input.expectedSkuSet.size === 0) return null;

  const matches: Array<{ id: string; product: any }> = [];
  for (let page = 1; page <= 5; page += 1) {
    const result = await input.client.getProducts(input.shopId, page);
    for (const product of result.data ?? []) {
      if (!matchesPrintifyCatalog(product, input.blueprintId, input.printProviderId)) continue;
      const productSkuSet = enabledSkuSetFromPrintifyProduct(product);
      if (sameStringSet(input.expectedSkuSet, productSkuSet)) {
        matches.push({ id: product.id, product });
      }
    }
  }

  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `AMBIGUOUS_PRINTIFY_PRODUCT: found ${matches.length} products with exact SKU set for listing ${input.listing.id}`,
    );
  }
  return null;
}

/**
 * Retry with exponential backoff
 */
async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  jobId: string,
  stage: string,
  onAuthError?: () => Promise<void>,
  retryOwner: PublishWorkerOptions["retryOwner"] = "in-process",
): Promise<T | null> {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await prisma.publishJob.update({
        where: { id: jobId },
        data: { attempts: attempt },
      });
      return await fn();
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "Unknown error";
      if (isNonRetryablePrintifyPublishError(error)) {
        await prisma.publishJob.update({
          where: { id: jobId },
          data: {
            status: "FAILED",
            lastErrorCode: "PRINTIFY_VALIDATION_FAILED",
            lastError: publishUserMessageForCode("PRINTIFY_VALIDATION_FAILED"),
            progressData: { technicalError: errorMsg },
            completedAt: new Date(),
          },
        });
        throw error;
      }

      console.error(`[PublishWorker] ${stage} attempt ${attempt}/${MAX_RETRIES} failed:`, errorMsg);

      if (isShopifyAuthError(error)) {
        await onAuthError?.();
      }

      await prisma.publishJob.update({
        where: { id: jobId },
        data: { lastError: errorMsg },
      });

      if (retryOwner === "bullmq") {
        throw error;
      }

      if (attempt < MAX_RETRIES) {
        const delay = BACKOFF_BASE_MS * 2 ** (attempt - 1);
        await sleep(delay);
      } else {
        await prisma.publishJob.update({
          where: { id: jobId },
          data: { status: "FAILED", completedAt: new Date() },
        });
        return null;
      }
    }
  }
  return null;
}

function isShopifyAuthError(error: unknown): boolean {
  return (
    error instanceof ShopifyAuthError ||
    (error instanceof Error &&
      (error.name === "ShopifyAuthError" || error.message.includes("Token expired or invalid")))
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolvePublishVariantIds(
  listing: { variants?: Array<{ printifyVariantId?: string | null }> },
  draft: any,
  template?: any,
): number[] {
  const listingVariantIds = (listing.variants ?? [])
    .map((variant) => Number(variant.printifyVariantId))
    .filter((id) => Number.isInteger(id) && id > 0);

  if (listingVariantIds.length > 0) return Array.from(new Set(listingVariantIds));

  const templateVariantIds =
    template?.enabledVariantIds ??
    draft.template?.enabledVariantIds ??
    draft.store?.template?.enabledVariantIds ??
    [];
  return templateVariantIds.length > 0 ? templateVariantIds : [1];
}

async function resolvePrintifyProductPublishInput(input: {
  listing: any;
  draft: any;
  draftDesign: any;
  printifyClient: Awaited<ReturnType<typeof getClientForStore>>["client"];
  printifyShopId: string;
  tenantId: string;
  preferredAccountId: string | null;
  externalShopId: number;
  productId: string | null;
  globalColorGroupOverrides: Awaited<ReturnType<typeof loadColorGroupOverrideMap>>;
  beforeExternalWrite?: () => Promise<void>;
}): Promise<{
  productId: string | null;
  blueprintId: number;
  printProviderId: number;
  variantIds: number[];
  variants?: Array<{
    id: number;
    price: number;
    is_enabled: boolean;
    sku?: string;
    is_default?: boolean;
  }>;
  imageId: string;
  imageGroups?: Array<{ imageId: string; variantIds: number[] }>;
  defaultImageId?: string | null;
  placementData: PlacementData;
  printAreaByView: PrintAreaByView;
}> {
  const pair =
    input.listing.wizardDraftDesignPair ??
    (input.listing.wizardDraftDesignPairId
      ? await prisma.wizardDraftDesignPair.findUnique({
          where: { id: input.listing.wizardDraftDesignPairId },
        })
      : null);
  const template =
    input.draft.template ??
    (input.draft.storeId
      ? await prisma.storeMockupTemplate.findFirst({
          where: { storeId: input.draft.storeId, isDefault: true },
        })
      : null);

  if (!template?.printifyBlueprintId || !template?.printifyPrintProviderId) {
    throw new Error("Printify template is not configured for this store");
  }

  const selectionVariants = await readVariantCatalogForSelection(
    {
      printifyShopId: input.printifyShopId,
      tenantId: input.tenantId,
      blueprintId: template.printifyBlueprintId,
      printProviderId: template.printifyPrintProviderId,
      preferredAccountId: input.preferredAccountId,
    },
    undefined,
    {
      allowStaleCommercialRows: true,
      assumeAvailableWhenCommercialCacheStale: true,
    },
  );

  const storeColors = ((input.draft.store as any)?.colors ?? []) as StoreColorForGrouping[];
  const selectedColorNames =
    (input.listing.variants ?? []).length > 0
      ? Array.from(
          new Set<string>((input.listing.variants ?? []).map((variant: any) => variant.colorName)),
        )
      : storeColors
          .filter((color: any) => (input.draft.enabledColorIds ?? []).includes(color.id))
          .map((color: any) => color.name);
  if (selectedColorNames.length === 0) {
    throw new Error("No selected colors for Printify publish");
  }

  const selection = computeEnabledVariantSelection(
    selectionVariants,
    selectedColorNames,
    input.draft.enabledSizesByColor as Record<string, string[]> | null,
    input.draft.enabledSizes ?? [],
  );
  if (selection.effectiveVariantIds.length === 0) {
    throw new Error("No selected Printify variants for publish");
  }
  assertPrintifyVariantLimit(selection.effectiveVariantIds);

  await input.beforeExternalWrite?.();
  const cachedVariants = await ensureVariantCostCache({
    client: input.printifyClient,
    printifyShopId: input.printifyShopId,
    externalShopId: input.externalShopId,
    tenantId: input.tenantId,
    blueprintId: template.printifyBlueprintId,
    printProviderId: template.printifyPrintProviderId,
    preferredAccountId: input.preferredAccountId,
  });
  const effectiveStoreColors = applyEffectivePrintifyColorHexes(storeColors, cachedVariants);
  const { effectiveVariantIds, effectiveSizesForPayload } = computeEnabledVariantSelection(
    cachedVariants,
    selectedColorNames,
    input.draft.enabledSizesByColor as Record<string, string[]> | null,
    input.draft.enabledSizes ?? [],
  );
  if (effectiveVariantIds.length === 0) {
    throw new Error("No selected Printify variants for publish");
  }
  assertPrintifyVariantLimit(effectiveVariantIds);

  const baseRetailPriceUSD = resolveBaseTemplatePrice({
    templateBasePriceUsd: template.basePriceUsd,
    storeDefaultPriceUsd: (input.draft.store as any)?.defaultPriceUsd,
  });
  const priceBySizeOverride = mergeDraftAndTemplatePriceMaps({
    draftPriceBySizeOverride: input.draft.priceBySizeOverride,
    templatePriceBySizeDefault: template.priceBySizeDefault,
  });
  const enabledSet = new Set(effectiveVariantIds);
  const variants = buildVariantPayload(
    cachedVariants,
    selectedColorNames,
    effectiveSizesForPayload,
    baseRetailPriceUSD,
    priceBySizeOverride,
  ).map((variant) => ({
    ...variant,
    is_enabled: enabledSet.has(variant.id),
  }));

  const targetDesign = input.draftDesign?.design ?? input.draft.design ?? null;
  let imageId = "";
  let imageGroups: Array<{ imageId: string; variantIds: number[] }> | undefined;
  let defaultImageId: string | null = null;

  if (pair) {
    const lightDraftDesign = input.draft.draftDesigns.find(
      (entry: any) => entry.id === pair.lightDraftDesignId,
    );
    const darkDraftDesign = input.draft.draftDesigns.find(
      (entry: any) => entry.id === pair.darkDraftDesignId,
    );
    if (!lightDraftDesign?.design || !darkDraftDesign?.design) {
      throw new Error("Pair design files not found in draft");
    }

    const lightImageId = await resolveAndPersistVersionedPrintifyImage({
      client: input.printifyClient,
      design: lightDraftDesign.design,
      draft: input.draft,
      draftDesign: lightDraftDesign,
    });

    const darkImageId = await resolveAndPersistVersionedPrintifyImage({
      client: input.printifyClient,
      design: darkDraftDesign.design,
      draft: input.draft,
      draftDesign: darkDraftDesign,
    });

    imageGroups = buildPairedPrintifyImageGroups({
      lightImageId,
      darkImageId,
      variants: cachedVariants.map((variant) => ({
        id: variant.variantId,
        colorName: variant.colorName,
        colorHex: variant.colorHex,
      })),
      selectedVariantIds: effectiveVariantIds,
      storeColors: effectiveStoreColors,
      globalColorGroupOverrides: input.globalColorGroupOverrides,
    });
    defaultImageId = darkImageId;
  } else if (targetDesign?.storagePath) {
    imageId = await resolveAndPersistVersionedPrintifyImage({
      client: input.printifyClient,
      design: targetDesign,
      draft: input.draft,
      draftDesign: input.draftDesign,
    });
  } else {
    throw new Error("Design file not found");
  }

  const printAreaByView = await resolvePrintAreaByView({
    blueprintId: template.printifyBlueprintId,
    views: ["front"],
  });
  const placementData =
    buildPrintifyPlacementData({
      printArea: printAreaForView(printAreaByView, "front"),
      product: {
        productType: input.draft.productType,
        blueprintTitle: template.blueprintTitle,
        blueprintBrand: template.blueprintBrand,
      },
    }) ??
    buildFallbackPrintifyPlacementData({
      printArea: printAreaForView(printAreaByView, "front"),
    });

  return {
    productId: input.productId,
    blueprintId: template.printifyBlueprintId,
    printProviderId: template.printifyPrintProviderId,
    variantIds: effectiveVariantIds,
    variants,
    imageId,
    imageGroups,
    defaultImageId,
    placementData,
    printAreaByView,
  };
}

async function publishExistingPrintifyDraftProduct(input: {
  storeId: string;
  draftId: string;
  draftDesignId?: string | null;
  productId: string;
  imageId: string;
  title: string;
  description: string;
  blueprintId: number;
  printProviderId: number;
  variantIds: number[];
  variants?: Array<{
    id: number;
    price: number;
    is_enabled: boolean;
    sku?: string;
    is_default?: boolean;
  }>;
  placementData: PlacementData;
  printAreaByView?: PrintAreaByView;
  imageGroups?: Array<{ imageId: string; variantIds: number[] }>;
  defaultImageId?: string | null;
}): Promise<{ printifyProductId: string }> {
  const { client, externalShopId } = await getClientForStore(input.storeId);

  const commonPayload = {
    client,
    shopId: externalShopId,
    logContext: { draftId: input.draftId },
    blueprintId: input.blueprintId,
    printProviderId: input.printProviderId,
    variantIds: input.variantIds,
    variants: input.variants,
    imageId: input.imageId,
    placementData: input.placementData,
    printAreaByView: input.printAreaByView,
    title: input.title,
    description: input.description,
    imageGroups: input.imageGroups,
    defaultImageId: input.defaultImageId,
  };

  console.log(
    `[PublishWorker] PRINTIFY sending PUT update — product: ${input.productId}, shopId: ${externalShopId}, imageId: ${input.imageId}, variants: ${input.variants?.length ?? "fallback"}, blueprint: ${input.blueprintId}/${input.printProviderId}`,
  );

  try {
    const product = await createOrUpdatePrintifyProduct({
      ...commonPayload,
      productId: input.productId,
    });
    if (input.draftDesignId) {
      await prisma.wizardDraftDesign.update({
        where: { id: input.draftDesignId },
        data: {
          printifyDraftProductId: product.productId,
          lastError: null,
        },
      });
    } else {
      await prisma.wizardDraft.update({
        where: { id: input.draftId },
        data: {
          printifyDraftProductId: product.productId,
        },
      });
    }
    return { printifyProductId: product.productId };
  } catch (err) {
    // Draft product was deleted on Printify — clear stale ref and CREATE new.
    // 5xx can happen after Printify creates a product, so retrying CREATE would duplicate.
    const isNotFound = err instanceof PrintifyNotFoundError;
    if (isNotFound) {
      console.warn(
        `[PublishWorker] Draft product ${input.productId} not found (404). Clearing stale ref and creating new product.`,
      );
      if (input.draftDesignId) {
        await prisma.wizardDraftDesign.update({
          where: { id: input.draftDesignId },
          data: { printifyDraftProductId: null },
        });
      } else {
        await prisma.wizardDraft.update({
          where: { id: input.draftId },
          data: { printifyDraftProductId: null },
        });
      }

      const product = await createOrUpdatePrintifyProduct({
        ...commonPayload,
        productId: null, // Force CREATE
      });
      if (input.draftDesignId) {
        await prisma.wizardDraftDesign.update({
          where: { id: input.draftDesignId },
          data: {
            printifyDraftProductId: product.productId,
            lastError: null,
          },
        });
      } else {
        await prisma.wizardDraft.update({
          where: { id: input.draftId },
          data: {
            printifyDraftProductId: product.productId,
          },
        });
      }
      return { printifyProductId: product.productId };
    }
    throw err;
  }
}

function defaultPlacementData(): PlacementData {
  return {
    version: "2.1",
    variants: {
      _default: {
        front: DEFAULT_PLACEMENT,
      },
    },
  };
}

export function resolveShopifyMockupMedia(input: {
  images: PublishableMockupImage[];
  storage: StorageResolver;
  colorNames: string[];
  requireRealPrintifyMockups: boolean;
}): {
  mockupImages: ShopifyMockupImage[];
  mockupPaths: string[];
  missingColorNames: string[];
} {
  const selectedColors = input.colorNames.map((name) => ({
    name,
    key: normalizeColorName(name),
  }));
  const selectedColorKeys = new Set(selectedColors.map((color) => color.key));
  const coveredColorKeys = new Set<string>();
  const mockupImages: ShopifyMockupImage[] = [];

  for (const image of input.images) {
    const colorKey = normalizeColorName(image.colorName);
    if (!selectedColorKeys.has(colorKey)) continue;

    const source = image.compositeUrl ?? image.sourceUrl;
    if (!source) continue;

    if (isRemoteUrl(source)) {
      if (!isAllowedRemoteMockupUrl(source)) continue;
      mockupImages.push({
        kind: "remote",
        url: source,
        colorName: image.colorName,
      });
      coveredColorKeys.add(colorKey);
      continue;
    }

    if (isSyntheticMockupSource(source)) continue;
    const parsedSource = image.sourceUrl
      ? parseMockupSourceUrl(image.sourceUrl)
      : { kind: "printify" as const };
    const hasRealPrintifySource =
      isAllowedRemoteMockupUrl(image.sourceUrl) ||
      parsedSource.kind === "custom" ||
      parsedSource.kind === "library";
    if (input.requireRealPrintifyMockups && !hasRealPrintifySource) continue;

    const path = input.storage.resolvePath(source);
    mockupImages.push({
      kind: "local",
      path,
      colorName: image.colorName,
    });
    coveredColorKeys.add(colorKey);
  }

  return {
    mockupImages,
    mockupPaths: mockupImages
      .filter(
        (image): image is Extract<ShopifyMockupImage, { kind: "local" }> => image.kind === "local",
      )
      .map((image) => image.path),
    missingColorNames: selectedColors
      .filter((color) => !coveredColorKeys.has(color.key))
      .map((color) => color.name),
  };
}

function normalizeColorName(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Pick a random Primary Color among the colors that actually have mockup media.
 * Its media is moved to the front of the upload list (and to position 0 via
 * productReorderMedia) so consecutively published products rotate thumbnails.
 * Returns null when no mockup carries a color name.
 */
export function pickPrimaryColorName(
  mockupImages: ShopifyMockupImage[],
  rng: () => number = Math.random,
): string | null {
  const colors = [
    ...new Set(
      mockupImages
        .map((m) => m.colorName)
        .filter((c): c is string => typeof c === "string" && c.trim().length > 0),
    ),
  ];
  if (colors.length === 0) return null;
  return colors[Math.floor(rng() * colors.length)] ?? colors[0];
}

/**
 * Reorder mockup images so the primary color group is first, with the remaining
 * groups following the original storefront color order (stable within a group).
 * The colors array passed to Shopify keeps its original order, so the storefront
 * dropdown is unchanged — only upload/media order is affected.
 */
export function orderMockupImagesByPrimary(
  mockupImages: ShopifyMockupImage[],
  colorOrder: string[],
  primaryColorName: string | null,
): ShopifyMockupImage[] {
  if (!primaryColorName) return mockupImages;
  const primaryKey = primaryColorName.trim().toLowerCase();
  const orderRank = new Map(colorOrder.map((name, i) => [name.trim().toLowerCase(), i] as const));
  const rankOf = (name?: string): number => {
    if (!name) return colorOrder.length + 1;
    const key = name.trim().toLowerCase();
    if (key === primaryKey) return -1;
    return orderRank.get(key) ?? colorOrder.length;
  };

  return mockupImages
    .map((img, index) => ({ img, index }))
    .sort((a, b) => {
      const ra = rankOf(a.img.colorName);
      const rb = rankOf(b.img.colorName);
      if (ra !== rb) return ra - rb;
      return a.index - b.index; // stable within a color group
    })
    .map((entry) => entry.img);
}

export function orderColorsByPrimary<T extends { name: string }>(
  colors: T[],
  primaryColorName: string | null,
): T[] {
  if (!primaryColorName) return colors;
  const primaryKey = normalizeColorName(primaryColorName);
  return colors
    .map((color, index) => ({ color, index }))
    .sort((a, b) => {
      const ar = normalizeColorName(a.color.name) === primaryKey ? -1 : a.index;
      const br = normalizeColorName(b.color.name) === primaryKey ? -1 : b.index;
      return ar - br;
    })
    .map((entry) => entry.color);
}

export function orderVariantsByPrimary<T extends { colorName: string }>(
  variants: T[] | undefined,
  primaryColorName: string | null,
): T[] | undefined {
  if (!variants || !primaryColorName) return variants;
  const primaryKey = normalizeColorName(primaryColorName);
  return variants
    .map((variant, index) => ({ variant, index }))
    .sort((a, b) => {
      const ar = normalizeColorName(a.variant.colorName) === primaryKey ? -1 : a.index;
      const br = normalizeColorName(b.variant.colorName) === primaryKey ? -1 : b.index;
      return ar - br;
    })
    .map((entry) => entry.variant);
}

/**
 * Validate variant SKUs before sending to Shopify.
 * Throws on duplicate SKUs, or when SKUs are present on some variants but
 * missing on others (inconsistent catalog). A catalog where no variant has a
 * SKU is allowed (warning only) so SKU-less blueprints can still publish.
 */
export function validateVariantSkus(variants: ShopifyVariantPlanItem[]): void {
  if (variants.length === 0) return;
  const withSku = variants.filter((v) => v.sku && v.sku.trim().length > 0);

  if (withSku.length === 0) {
    console.warn("[PublishWorker] No SKUs present on any variant — publishing without SKUs");
    return;
  }

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const v of withSku) {
    const sku = v.sku!.trim();
    if (seen.has(sku)) duplicates.add(sku);
    seen.add(sku);
  }
  if (duplicates.size > 0) {
    throw new Error(`Duplicate SKU(s) detected, aborting publish: ${[...duplicates].join(", ")}`);
  }

  if (withSku.length < variants.length) {
    const missing = variants
      .filter((v) => !v.sku || v.sku.trim().length === 0)
      .map((v) => `${v.colorName}${v.size ? ` / ${v.size}` : ""}`);
    throw new Error(`Missing SKU for variant(s), aborting publish: ${missing.join(", ")}`);
  }
}

/**
 * Read the Printify variant catalog/cache and build the full Shopify variant
 * plan (Color + Size + SKU + price) BEFORE the Shopify productSet call.
 * Returns null when the catalog cannot be resolved (missing blueprint/provider
 * or no enabled variants) so the caller falls back to colors-only variants.
 */
async function resolveShopifyVariantPlan(
  // biome-ignore lint/suspicious/noExplicitAny: prisma draft shape, matches runPrintifyStage convention
  draft: any,
  storeId: string,
  listingColorNames: string[],
): Promise<ShopifyVariantPlanItem[] | null> {
  const template = draft.template;
  const blueprintId = template?.printifyBlueprintId ?? 0;
  const printProviderId = template?.printifyPrintProviderId ?? 0;
  const productType = template?.blueprintTitle ?? draft.productType;
  if (!blueprintId || !printProviderId || !productType) return null;

  const {
    client: printifyClient,
    printifyShopId,
    externalShopId,
    tenantId,
    merchantAccountId,
  } = await getClientForStore(storeId);
  if (!externalShopId) return null;

  const baseRetailPriceUSD = resolveBaseTemplatePrice({
    templateBasePriceUsd: template?.basePriceUsd,
    storeDefaultPriceUsd: (draft.store as { defaultPriceUsd?: unknown } | null)?.defaultPriceUsd,
  });

  const cachedVariants = await ensureVariantCostCache({
    client: printifyClient,
    printifyShopId,
    externalShopId,
    tenantId,
    blueprintId,
    printProviderId,
    preferredAccountId: merchantAccountId,
  });

  const selectedColorNames = [...new Set(listingColorNames)];
  if (selectedColorNames.length === 0) return null;

  const sizesByColor = draft.enabledSizesByColor as Record<string, string[]> | null;
  const { effectiveVariantIds, effectiveSizesForPayload } = computeEnabledVariantSelection(
    cachedVariants,
    selectedColorNames,
    sizesByColor,
    draft.enabledSizes ?? [],
  );
  if (effectiveVariantIds.length === 0) return null;

  const priceBySizeOverride = mergeDraftAndTemplatePriceMaps({
    draftPriceBySizeOverride: draft.priceBySizeOverride,
    templatePriceBySizeDefault: template?.priceBySizeDefault,
  });
  const variantPayload = buildVariantPayload(
    cachedVariants,
    selectedColorNames,
    effectiveSizesForPayload,
    baseRetailPriceUSD,
    priceBySizeOverride,
  );

  const plan = buildShopifyVariantInputs(
    cachedVariants,
    variantPayload,
    effectiveVariantIds,
    selectedColorNames,
  );
  return plan.length > 0 ? plan : null;
}
