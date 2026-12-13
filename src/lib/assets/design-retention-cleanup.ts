import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readFile, rename, stat } from "node:fs/promises";
import type { Prisma } from "@prisma/client";
import sharp from "sharp";
import { prisma } from "@/lib/db";
import { getClientForStore } from "@/lib/printify/account";
import { PRINTIFY_ASSET_VERSION } from "@/lib/printify/publish-image";
import { ShopifyClient } from "@/lib/shopify/client";
import { getStorage, type LocalDiskStorage } from "@/lib/storage/local-disk";
import { getDecryptedTokens } from "@/lib/stores/store-service";
import { lockDesignAssetRetention } from "./retention-lock";
import {
  ABANDONED_BLOCK_REASONS,
  DEFAULT_RETENTION_DAYS,
  getAbandonedPurgeBlockReason,
  getExpectedPrintifyArtworkIds,
  getRetentionBlockReason,
  isAutoQueueDesignAssetKey,
  isDesignUploadAssetKey,
  isMockupJobOwnedByDesign,
  isRetentionOwnedAssetKey,
  isSafeStorageKey,
  maxListingThumbnailEdge,
  type RetentionDraftSnapshot,
  retentionCutoff,
} from "./retention-policy";
import { assertSafeExistingPath, unlinkSafeStorageKey } from "./retention-storage";

const DEFAULT_MAX_DESIGNS_PER_RUN = 25;
const MAX_REMOTE_IMAGE_BYTES = 15 * 1024 * 1024;
const LEASE_MS = 10 * 60 * 1000;

export const retentionListingSelect = {
  id: true,
  status: true,
  publishedAt: true,
  createdAt: true,
  activePublishAttemptId: true,
  designId: true,
  shopifyProductId: true,
  printifyProductId: true,
  storeId: true,
  wizardDraft: {
    select: {
      id: true,
      status: true,
      designId: true,
      updatedAt: true,
      printifyImageId: true,
      printifyPublishImageId: true,
    },
  },
  wizardDraftDesign: {
    select: {
      designId: true,
      printifyImageId: true,
      printifyPublishImageId: true,
    },
  },
  wizardDraftDesignPair: {
    select: {
      lightDesign: {
        select: {
          designId: true,
          printifyImageId: true,
          printifyPublishImageId: true,
        },
      },
      darkDesign: {
        select: {
          designId: true,
          printifyImageId: true,
          printifyPublishImageId: true,
        },
      },
    },
  },
  publishAttempts: {
    orderBy: { attemptNo: "asc" },
    select: {
      attemptNo: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      completedAt: true,
      outbox: { select: { status: true } },
    },
  },
  publishJobs: {
    select: { status: true, createdAt: true, completedAt: true, nextRetryAt: true },
  },
} satisfies Prisma.ListingSelect;

const retentionMockupJobInclude = {
  include: { images: true, draftDesign: { select: { designId: true } } },
} satisfies Prisma.MockupJobDefaultArgs;

const retentionDesignInclude = {
  wizardDrafts: {
    select: {
      id: true,
      status: true,
      updatedAt: true,
      listings: { select: retentionListingSelect },
      mockupJobs: retentionMockupJobInclude,
    },
  },
  draftDesigns: {
    include: {
      draft: {
        select: {
          id: true,
          status: true,
          updatedAt: true,
          mockupJobs: retentionMockupJobInclude,
          listings: { select: retentionListingSelect },
        },
      },
      listings: { select: retentionListingSelect },
      jobs: retentionMockupJobInclude,
      lightPairs: { select: { listing: { select: retentionListingSelect } } },
      darkPairs: { select: { listing: { select: retentionListingSelect } } },
    },
  },
  usages: { select: { listingId: true } },
  mockupJobs: retentionMockupJobInclude,
} satisfies Prisma.DesignInclude;

type RetentionDesign = Prisma.DesignGetPayload<{ include: typeof retentionDesignInclude }>;
type RetentionMockupJob = RetentionDesign["mockupJobs"][number];
type RetentionMockupImage = RetentionMockupJob["images"][number];
export type RetentionListing = Prisma.ListingGetPayload<{ select: typeof retentionListingSelect }>;

type ShopifyMediaReadback = {
  product: {
    id: string;
    media: {
      pageInfo: { hasNextPage: boolean };
      nodes: Array<{
        __typename: string;
        status?: string | null;
        image?: { url: string } | null;
      }>;
    };
  } | null;
};

export type ListingAssetRetentionRunResult = {
  mode: "dry-run" | "delete";
  cutoff: string;
  scannedDesigns: number;
  eligibleDesigns: number;
  purgedDesigns: number;
  skippedDesigns: number;
  deletedFiles: number;
  deletedBytes: number;
  estimatedBytesToDelete: number;
  estimatedThumbnailBytes: number;
  providerVerifiedDesigns: number;
  providerChecksDeferred: number;
  deleteCandidates: number;
  abandonedCandidates: number;
  draftsDeleted: number;
  draftsDeferred: number;
  continuationAfterId: string | null;
  skipReasons: Record<string, number>;
  errors: number;
};

type DesignInventory = {
  design: RetentionDesign;
  listings: RetentionListing[];
  drafts: RetentionDraftSnapshot[];
  mockupJobs: RetentionMockupJob[];
};

export async function resumeLegacyDesignPurges(input: {
  mode: "dry-run" | "delete";
  now?: Date;
  retentionDays?: number;
  maxDesigns?: number;
  afterDesignId?: string | null;
}): Promise<ListingAssetRetentionRunResult> {
  const now = input.now ?? new Date();
  const retentionDays = Math.max(
    DEFAULT_RETENTION_DAYS,
    input.retentionDays ?? DEFAULT_RETENTION_DAYS,
  );
  const maxDesigns = clampInteger(
    input.maxDesigns ??
      envInteger("LISTING_ASSET_RETENTION_MAX_DESIGNS_PER_RUN", DEFAULT_MAX_DESIGNS_PER_RUN),
    1,
    200,
  );
  const cutoff = retentionCutoff(now, retentionDays);
  const result: ListingAssetRetentionRunResult = {
    mode: input.mode,
    cutoff: cutoff.toISOString(),
    scannedDesigns: 0,
    eligibleDesigns: 0,
    purgedDesigns: 0,
    skippedDesigns: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    estimatedBytesToDelete: 0,
    estimatedThumbnailBytes: 0,
    providerVerifiedDesigns: 0,
    providerChecksDeferred: 0,
    deleteCandidates: 0,
    abandonedCandidates: 0,
    draftsDeleted: 0,
    draftsDeferred: 0,
    continuationAfterId: null,
    skipReasons: {},
    errors: 0,
  };
  let cursor = input.afterDesignId ?? undefined;

  for (;;) {
    const batch = await prisma.design.findMany({
      where: {
        assetRetentionState: "PURGING",
        assetPurge: { is: { track: "legacy", sourceKeys: { isEmpty: false } } },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: "asc" },
      take: 50,
      include: retentionDesignInclude,
    });
    if (batch.length === 0) break;

    let lastProcessedDesignId: string | null = cursor ?? null;
    let shouldContinue = false;
    for (const design of batch) {
      const stoppedForBudget = await processDesignCandidate({
        design,
        mode: input.mode,
        cutoff,
        now,
        maxDesigns,
        result,
      });
      if (stoppedForBudget) {
        result.continuationAfterId = lastProcessedDesignId;
        shouldContinue = true;
        break;
      }
      lastProcessedDesignId = design.id;
    }
    if (shouldContinue) break;
    cursor = batch[batch.length - 1].id;
  }

  result.skippedDesigns = Object.values(result.skipReasons).reduce((sum, count) => sum + count, 0);
  console.info("[ListingAssetRetention] Run finished", result);
  return result;
}

async function processDesignCandidate(input: {
  design: RetentionDesign;
  mode: "dry-run" | "delete";
  cutoff: Date;
  now: Date;
  maxDesigns: number;
  result: ListingAssetRetentionRunResult;
}): Promise<boolean> {
  const { design, mode, cutoff, now, maxDesigns, result } = input;
  if (mode === "delete" && result.deleteCandidates >= maxDesigns) return true;
  result.scannedDesigns++;
  const inventory = await loadDesignInventory(design);
  const resumeManifest =
    design.assetRetentionState === "PURGING"
      ? await prisma.designAssetPurge.findUnique({
          where: { designId: design.id },
          select: { sourceKeys: true, purgeDrafts: true },
        })
      : null;
  // A persisted manifest means a previous run already committed to this purge and
  // may have deleted part of it; finish the stored manifest without re-checking
  // eligibility so an interrupted purge can never wedge.
  const resuming = Boolean(resumeManifest?.sourceKeys.length);

  // "published" purges files of fully-published designs; "abandoned" purges files
  // and wizard drafts of designs whose publish flow died quietly >= cutoff ago.
  let track: "published" | "abandoned" = resuming
    ? resumeManifest?.purgeDrafts === true
      ? "abandoned"
      : "published"
    : "published";

  if (!resuming) {
    const blockReason = getRetentionBlockReason({
      listings: inventory.listings,
      drafts: inventory.drafts,
      mockupJobs: inventory.mockupJobs,
      cutoff,
    });
    if (blockReason) {
      const abandonedReason = ABANDONED_BLOCK_REASONS.has(blockReason)
        ? getAbandonedPurgeBlockReason({
            design: { updatedAt: design.updatedAt },
            listings: inventory.listings,
            drafts: inventory.drafts,
            draftDesigns: design.draftDesigns,
            mockupJobs: inventory.mockupJobs,
            cutoff,
          })
        : blockReason;
      if (abandonedReason) {
        recordSkip(result, abandonedReason);
        return false;
      }
      track = "abandoned";
      result.abandonedCandidates++;
    }
  }

  const ownJobs = inventory.mockupJobs.filter((job) => isMockupJobOwnedByDesign(job, design.id));
  const latestJobs = latestJobsForDesign(ownJobs);
  const visibleImages = latestJobs.flatMap((job) => job.images.filter((image) => image.included));
  if (!resuming && track === "published" && visibleImages.length === 0) {
    recordSkip(result, "NO_LISTING_IMAGES");
    return false;
  }

  const sourceKeys = resuming
    ? [...(resumeManifest?.sourceKeys ?? [])].sort()
    : await inventorySourceKeys(inventory, visibleImages, ownJobs, mode, result);
  if (!sourceKeys) return false;
  result.eligibleDesigns++;
  if (mode === "dry-run") {
    result.providerChecksDeferred++;
    return false;
  }

  result.deleteCandidates++;
  // Provider readback only protects live listings; an abandoned flow has none.
  if (track === "published") {
    const providerReason = await verifyProviderMedia(inventory.listings, design.id);
    if (providerReason) {
      recordSkip(result, providerReason);
      return false;
    }
    result.providerVerifiedDesigns++;
  }
  await purgeEligibleDesign({
    inventory,
    sourceKeys,
    visibleImages,
    track,
    now,
    cutoff,
    result,
  });
  return false;
}

async function inventorySourceKeys(
  inventory: DesignInventory,
  visibleImages: RetentionMockupImage[],
  ownJobs: RetentionMockupJob[],
  mode: "dry-run" | "delete",
  result: ListingAssetRetentionRunResult,
): Promise<string[] | null> {
  try {
    const sourceKeys = await collectSourceKeys(inventory, ownJobs);
    if (mode === "dry-run") {
      result.estimatedBytesToDelete += await sumStoredKeyBytes(sourceKeys);
      result.estimatedThumbnailBytes += await preflightListingThumbnails(visibleImages);
    }
    return sourceKeys;
  } catch (error) {
    recordSkip(result, classifyStorageError(error));
    return null;
  }
}

async function purgeEligibleDesign(input: {
  inventory: DesignInventory;
  sourceKeys: string[];
  visibleImages: RetentionMockupImage[];
  track: "published" | "abandoned";
  now: Date;
  cutoff: Date;
  result: ListingAssetRetentionRunResult;
}): Promise<void> {
  try {
    const purgeResult = await purgeDesignAssets(input);
    if (purgeResult.purged) input.result.purgedDesigns++;
    else recordSkip(input.result, "PURGE_CLAIM_NOT_ACQUIRED");
    input.result.deletedFiles += purgeResult.deletedFiles;
    input.result.deletedBytes += purgeResult.deletedBytes;
    input.result.draftsDeleted += purgeResult.draftsDeleted;
    input.result.draftsDeferred += purgeResult.draftsDeferred;
  } catch (error) {
    input.result.errors++;
    recordSkip(input.result, classifyStorageError(error));
    console.error("[ListingAssetRetention] Design cleanup paused", {
      designId: input.inventory.design.id,
      reason: classifyStorageError(error),
    });
  }
}

async function loadDesignInventory(design: RetentionDesign): Promise<DesignInventory> {
  const draftById = new Map<string, RetentionDraftSnapshot>();
  const listingById = new Map<string, RetentionListing>();
  const jobById = new Map<string, RetentionMockupJob>();
  const addDraft = (id: string, status: string, listingIds: string[], updatedAt: Date) => {
    const existing = draftById.get(id);
    draftById.set(id, {
      id,
      status,
      listingIds: Array.from(new Set([...(existing?.listingIds ?? []), ...listingIds])),
      updatedAt:
        existing?.updatedAt && existing.updatedAt > updatedAt ? existing.updatedAt : updatedAt,
    });
  };

  for (const draft of design.wizardDrafts) {
    addDraft(
      draft.id,
      draft.status,
      draft.listings.map((listing) => listing.id),
      draft.updatedAt,
    );
    for (const listing of draft.listings) listingById.set(listing.id, listing);
    for (const job of draft.mockupJobs) jobById.set(job.id, job);
  }

  for (const draftDesign of design.draftDesigns) {
    addDraft(
      draftDesign.draft.id,
      draftDesign.draft.status,
      draftDesign.draft.listings.map((listing) => listing.id),
      draftDesign.draft.updatedAt,
    );
    for (const listing of draftDesign.listings) listingById.set(listing.id, listing);
    for (const pair of [...draftDesign.lightPairs, ...draftDesign.darkPairs]) {
      if (pair.listing) listingById.set(pair.listing.id, pair.listing);
    }
    for (const job of draftDesign.jobs) jobById.set(job.id, job);
    for (const job of draftDesign.draft.mockupJobs) jobById.set(job.id, job);
  }

  for (const job of design.mockupJobs) jobById.set(job.id, job);

  const usageListingIds = design.usages.map((usage) => usage.listingId);
  if (usageListingIds.length > 0) {
    const usageListings = await prisma.listing.findMany({
      where: { id: { in: usageListingIds } },
      select: retentionListingSelect,
    });
    for (const listing of usageListings) {
      listingById.set(listing.id, listing);
      if (listing.wizardDraft) {
        addDraft(
          listing.wizardDraft.id,
          listing.wizardDraft.status,
          [listing.id],
          listing.wizardDraft.updatedAt,
        );
      }
    }
  }

  return {
    design,
    listings: Array.from(listingById.values()),
    drafts: Array.from(draftById.values()),
    mockupJobs: Array.from(jobById.values()),
  };
}

export async function verifyProviderMedia(
  listings: RetentionListing[],
  designId: string,
): Promise<string | null> {
  const verifiedPrintify = new Set<string>();
  const verifiedShopify = new Set<string>();

  try {
    for (const listing of listings) {
      if (!listing.storeId || !listing.printifyProductId || !listing.shopifyProductId) {
        return "PROVIDER_IDS_MISSING";
      }

      const printifyKey = `${listing.storeId}:${listing.printifyProductId}`;
      if (!verifiedPrintify.has(printifyKey)) {
        const reason = await verifyPrintifyListingMedia(listing, designId);
        if (reason) return reason;
        verifiedPrintify.add(printifyKey);
      }

      const shopifyKey = `${listing.storeId}:${listing.shopifyProductId}`;
      if (!verifiedShopify.has(shopifyKey)) {
        const reason = await verifyShopifyListingMedia(listing);
        if (reason) return reason;
        verifiedShopify.add(shopifyKey);
      }
    }
  } catch {
    return "PROVIDER_READBACK_FAILED";
  }

  return null;
}

async function verifyPrintifyListingMedia(
  listing: RetentionListing,
  designId: string,
): Promise<string | null> {
  if (!listing.storeId || !listing.printifyProductId) return "PROVIDER_IDS_MISSING";
  const expectedArtworkIds = getExpectedPrintifyArtworkIds({
    designId,
    listingDesignId: listing.designId,
    wizardDraft: listing.wizardDraft,
    wizardDraftDesign: listing.wizardDraftDesign,
    wizardDraftDesignPair: listing.wizardDraftDesignPair,
  });
  if (!expectedArtworkIds?.length) return "PRINTIFY_ARTWORK_ID_MISSING";

  const { client, externalShopId } = await getClientForStore(listing.storeId);
  const product = await client.getProduct(externalShopId, listing.printifyProductId);
  const actualArtworkIds = new Set(
    (product.print_areas ?? []).flatMap((area) =>
      (area.placeholders ?? []).flatMap((placeholder) =>
        (placeholder.images ?? []).map((image) => image.id),
      ),
    ),
  );
  return expectedArtworkIds.every((imageId) => actualArtworkIds.has(imageId))
    ? null
    : "PRINTIFY_ARTWORK_NOT_VERIFIED";
}

async function verifyShopifyListingMedia(listing: RetentionListing): Promise<string | null> {
  if (!listing.storeId || !listing.shopifyProductId) return "PROVIDER_IDS_MISSING";
  const tokens = await getDecryptedTokens(listing.storeId);
  if (!tokens.shopifyToken) return "SHOPIFY_CREDENTIALS_MISSING";
  const store = await prisma.store.findUnique({
    where: { id: listing.storeId },
    select: { shopifyDomain: true },
  });
  if (!store?.shopifyDomain) return "SHOPIFY_STORE_MISSING";
  const client = new ShopifyClient(store.shopifyDomain, tokens.shopifyToken);
  const media = await client.graphql<ShopifyMediaReadback>(
    `query ListingAssetRetentionMedia($id: ID!) {
      product(id: $id) {
        id
        media(first: 100) {
          pageInfo { hasNextPage }
          nodes {
            __typename
            ... on MediaImage { status image { url } }
          }
        }
      }
    }`,
    { id: listing.shopifyProductId },
  );
  const imageMedia =
    media.product?.media.nodes.filter((node) => node.__typename === "MediaImage") ?? [];
  return media.product?.media.pageInfo.hasNextPage ||
    imageMedia.length === 0 ||
    imageMedia.some((node) => node.status !== "READY" || !node.image?.url)
    ? "SHOPIFY_MEDIA_NOT_READY"
    : null;
}

function latestJobsForDesign(jobs: RetentionMockupJob[]): RetentionMockupJob[] {
  const latestByDesign = new Map<string, RetentionMockupJob>();
  for (const job of jobs) {
    const key = job.draftDesignId ?? job.designId;
    if (!key) continue;
    const current = latestByDesign.get(key);
    if (!current || job.createdAt > current.createdAt) latestByDesign.set(key, job);
  }
  return Array.from(latestByDesign.values()).filter(
    (job) => job.status.toLowerCase() === "completed",
  );
}

async function collectSourceKeys(
  inventory: DesignInventory,
  jobs: RetentionMockupJob[],
): Promise<string[]> {
  const { design } = inventory;
  const jobIds = new Set(jobs.map((job) => job.id));
  const imageById = new Map(jobs.flatMap((job) => job.images).map((image) => [image.id, image]));
  const keys = new Set<string>();

  if (
    !isDesignUploadAssetKey(design.storagePath, design.id, "original") &&
    !isAutoQueueDesignAssetKey(design.storagePath)
  ) {
    throw new Error("UNCLASSIFIED_DESIGN_ASSET");
  }
  if (
    design.previewPath &&
    !isDesignUploadAssetKey(design.previewPath, design.id, "preview") &&
    !isAutoQueueDesignAssetKey(design.previewPath)
  ) {
    throw new Error("UNCLASSIFIED_DESIGN_ASSET");
  }
  keys.add(design.storagePath);
  if (design.previewPath) keys.add(design.previewPath);
  keys.add(
    `printify/normalized/v${PRINTIFY_ASSET_VERSION}/${design.id}.v${PRINTIFY_ASSET_VERSION}.png`,
  );
  for (const key of await collectNormalizedDesignAssetKeys(design.id)) keys.add(key);

  for (const image of imageById.values()) {
    const key = image.compositeUrl;
    if (!key || !isRetentionOwnedAssetKey(key, design.id)) continue;
    if (key.startsWith("custom-mockups/renders/") && !jobIds.has(key.split("/")[2])) continue;
    if (key.startsWith("mockups/composite_") && key !== `mockups/composite_${image.id}.png`)
      continue;
    keys.add(key);
  }

  for (const jobId of jobIds) {
    if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) continue;
    for (const key of await listFilesInJobRenderDirectory(jobId)) keys.add(key);
  }

  for (const key of keys) {
    if (await hasExternalReference(key, design.id, jobIds)) {
      throw new Error("SHARED_ASSET_REFERENCE");
    }
  }

  return Array.from(keys).sort();
}

export async function collectNormalizedDesignAssetKeys(designId: string): Promise<string[]> {
  const storage = getStorage();
  const rootKey = "printify/normalized";
  let versions: Dirent[];
  try {
    versions = await readdir(await assertSafeExistingPath(storage, rootKey), {
      withFileTypes: true,
    });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }

  const escapedId = designId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const assetName = new RegExp(`^${escapedId}\\.v\\d+\\.png$`, "i");
  const keys: string[] = [];
  for (const version of versions) {
    if (!version.isDirectory() || version.isSymbolicLink() || !/^v\d+$/.test(version.name))
      continue;
    const versionKey = `${rootKey}/${version.name}`;
    const files = await readdir(await assertSafeExistingPath(storage, versionKey), {
      withFileTypes: true,
    });
    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink() || !assetName.test(file.name)) continue;
      const key = `${versionKey}/${file.name}`;
      await assertSafeExistingPath(storage, key);
      if (isRetentionOwnedAssetKey(key, designId)) keys.push(key);
    }
  }
  return keys;
}

export async function listFilesInJobRenderDirectory(jobId: string): Promise<string[]> {
  return listFilesInRetentionDirectory(`custom-mockups/renders/${jobId}`);
}

export async function listFilesInWizardDirectory(wizardId: string): Promise<string[]> {
  if (!/^[a-zA-Z0-9_-]+$/.test(wizardId)) throw new Error("UNSAFE_STORAGE_KEY");
  return listFilesInRetentionDirectory(`custom-mockups/drafts/${wizardId}`);
}

async function listFilesInRetentionDirectory(prefix: string): Promise<string[]> {
  const storage = getStorage();
  let entries: Dirent[];
  try {
    entries = await readdir(await assertSafeExistingPath(storage, prefix), { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }

  const files: string[] = [];
  for (const entry of entries) {
    const childKey = `${prefix}/${entry.name}`;
    if (!isSafeStorageKey(childKey) || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      files.push(...(await listDirectoryFiles(storage, childKey)));
    } else if (entry.isFile()) {
      await assertSafeExistingPath(storage, childKey);
      files.push(childKey);
    }
  }
  return files;
}

async function listDirectoryFiles(
  storage: LocalDiskStorage,
  directoryKey: string,
): Promise<string[]> {
  const entries = await readdir(await assertSafeExistingPath(storage, directoryKey), {
    withFileTypes: true,
  });
  const files: string[] = [];
  for (const entry of entries) {
    const childKey = `${directoryKey}/${entry.name}`;
    if (!isSafeStorageKey(childKey) || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) files.push(...(await listDirectoryFiles(storage, childKey)));
    else if (entry.isFile()) {
      await assertSafeExistingPath(storage, childKey);
      files.push(childKey);
    }
  }
  return files;
}

async function listDesignThumbnailKeys(designId: string): Promise<string[]> {
  try {
    return await listDirectoryFiles(getStorage(), `listing-thumbnails/${designId}`);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

async function hasExternalReference(
  key: string,
  designId: string,
  jobIds: Set<string>,
): Promise<boolean> {
  const [designReference, imageReference, libraryReference, mailboxReference, gmailReference] =
    await Promise.all([
      prisma.design.findFirst({
        where: {
          id: { not: designId },
          OR: [{ storagePath: key }, { previewPath: key }],
        },
        select: { id: true },
      }),
      prisma.mockupImage.findFirst({
        where: {
          OR: [{ compositeUrl: key }, { sourceUrl: key }],
          mockupJob: { id: { notIn: Array.from(jobIds) } },
        },
        select: { id: true },
      }),
      prisma.mockupLibraryItem.findFirst({
        where: { OR: [{ storagePath: key }, { previewPath: key }] },
        select: { id: true },
      }),
      prisma.mailboxComposerAttachment.findFirst({
        where: { storagePath: key },
        select: { id: true },
      }),
      prisma.gmailMessageAttachment.findFirst({
        where: { storagePath: key },
        select: { id: true },
      }),
    ]);
  return Boolean(
    designReference || imageReference || libraryReference || mailboxReference || gmailReference,
  );
}

async function purgeDesignAssets(input: {
  inventory: DesignInventory;
  sourceKeys: string[];
  visibleImages: RetentionMockupImage[];
  track: "published" | "abandoned";
  now: Date;
  cutoff: Date;
}): Promise<{
  purged: boolean;
  deletedFiles: number;
  deletedBytes: number;
  draftsDeleted: number;
  draftsDeferred: number;
}> {
  const { design } = input.inventory;
  const leaseToken = randomUUID();
  const claimed = await claimDesignPurge({
    inventory: input.inventory,
    sourceKeys: input.sourceKeys,
    leaseToken,
    track: input.track,
    now: input.now,
    cutoff: input.cutoff,
  });
  if (!claimed) {
    return {
      purged: false,
      deletedFiles: 0,
      deletedBytes: 0,
      draftsDeleted: 0,
      draftsDeferred: 0,
    };
  }

  try {
    const purge = await prisma.designAssetPurge.findUnique({ where: { designId: design.id } });
    if (!purge || purge.leaseToken !== leaseToken) throw new Error("PURGE_LEASE_LOST");

    // Once source files have already been deleted, a thumbnail that cannot be
    // rebuilt must not block finishing the manifest. Abandoned purges remove the
    // wizard entirely, so no thumbnails are kept or rebuilt there.
    const thumbnails =
      input.track === "abandoned"
        ? new Map<string, string>()
        : await createListingThumbnails(
            design.id,
            input.visibleImages,
            leaseToken,
            purge.deletedKeys.length > 0,
          );
    for (const [imageId, thumbnailPath] of thumbnails) {
      await prisma.mockupImage.updateMany({ where: { id: imageId }, data: { thumbnailPath } });
    }

    const ownJobIds = new Set(
      input.inventory.mockupJobs
        .filter((job) => isMockupJobOwnedByDesign(job, design.id))
        .map((job) => job.id),
    );
    let deletedFiles = 0;
    let deletedBytes = 0;
    for (const key of purge.sourceKeys) {
      await assertLease(design.id, leaseToken);
      if (purge.deletedKeys.includes(key)) continue;
      if (await hasExternalReference(key, design.id, ownJobIds)) {
        throw new Error("SHARED_ASSET_REFERENCE");
      }
      const bytes = await unlinkSafeStorageKey(getStorage(), key);
      await prisma.designAssetPurge.updateMany({
        where: { designId: design.id, leaseToken },
        data: { deletedKeys: { push: key }, lastError: null },
      });
      deletedFiles++;
      deletedBytes += bytes;
    }

    let draftsDeleted = 0;
    let draftsDeferred = 0;
    let thumbnailsPendingDelete = false;
    const finalized = await prisma.$transaction(async (tx) => {
      const owned = await tx.designAssetPurge.findUnique({ where: { designId: design.id } });
      if (!owned || owned.leaseToken !== leaseToken) return false;
      if (owned.deletedKeys.length !== owned.sourceKeys.length) return false;
      const updated = await tx.design.updateMany({
        where: { id: design.id, assetRetentionState: "PURGING" },
        data: { assetRetentionState: "PURGED", assetsPurgedAt: new Date() },
      });
      if (updated.count === 0) return false;
      await tx.designAssetPurge.update({
        where: { designId: design.id },
        data: { leaseToken: null, leaseExpiresAt: null, lastError: null },
      });

      // Abandoned purges also hard-delete wizard drafts, but only once every
      // design a draft can still touch is PURGED — the cascade would otherwise
      // wipe a sibling design's mockup jobs and image rows with it.
      if (owned.purgeDrafts) {
        for (const draftId of input.inventory.drafts.map((draft) => draft.id)) {
          const linkedAlive = await tx.wizardDraftDesign.count({
            where: { draftId, design: { assetRetentionState: { not: "PURGED" } } },
          });
          const directAlive = await tx.wizardDraft.count({
            where: { id: draftId, design: { assetRetentionState: { not: "PURGED" } } },
          });
          if (linkedAlive + directAlive > 0) {
            draftsDeferred++;
            continue;
          }
          await tx.wizardDraft.delete({ where: { id: draftId } });
          draftsDeleted++;
        }
        // Thumbnails for a fully removed wizard are wiped too; while a draft is
        // deferred (a sibling design still alive) they stay so its UI works.
        thumbnailsPendingDelete = draftsDeferred === 0;
      }
      return true;
    });

    if (finalized && thumbnailsPendingDelete) {
      for (const key of await listDesignThumbnailKeys(design.id)) {
        deletedBytes += await unlinkSafeStorageKey(getStorage(), key);
        deletedFiles++;
      }
    }

    return { purged: finalized, deletedFiles, deletedBytes, draftsDeleted, draftsDeferred };
  } catch (error) {
    await prisma.designAssetPurge
      .updateMany({
        where: { designId: design.id, leaseToken },
        data: { leaseExpiresAt: new Date(), lastError: classifyStorageError(error) },
      })
      .catch(() => undefined);
    throw error;
  }
}

async function claimDesignPurge(input: {
  inventory: DesignInventory;
  sourceKeys: string[];
  leaseToken: string;
  track: "published" | "abandoned";
  now: Date;
  cutoff: Date;
}): Promise<boolean> {
  const designId = input.inventory.design.id;
  return prisma.$transaction(async (tx) => {
    await lockDesignAssetRetention(tx, [designId]);
    const freshDesign = await tx.design.findUnique({
      where: { id: designId },
      include: retentionDesignInclude,
    });
    if (!freshDesign || freshDesign.assetRetentionState === "PURGED") return false;

    const existing = await tx.designAssetPurge.findUnique({ where: { designId } });
    if (existing && existing.track !== "legacy") return false;
    if (existing?.leaseExpiresAt && existing.leaseExpiresAt > input.now) return false;

    // A persisted manifest means a previous run already committed to this purge;
    // resume it without re-checking eligibility so an interrupted purge always finishes.
    const resuming = Boolean(existing?.sourceKeys.length);
    if (!resuming) {
      const freshInventory = await loadDesignInventory(freshDesign);
      const blocked =
        input.track === "abandoned"
          ? getAbandonedPurgeBlockReason({
              design: { updatedAt: freshDesign.updatedAt },
              listings: freshInventory.listings,
              drafts: freshInventory.drafts,
              draftDesigns: freshDesign.draftDesigns,
              mockupJobs: freshInventory.mockupJobs,
              cutoff: input.cutoff,
            })
          : getRetentionBlockReason({
              listings: freshInventory.listings,
              drafts: freshInventory.drafts,
              mockupJobs: freshInventory.mockupJobs,
              cutoff: input.cutoff,
            });
      if (blocked) return false;
    }

    if (freshDesign.assetRetentionState === "RETAINED") {
      const transitioned = await tx.design.updateMany({
        where: { id: designId, assetRetentionState: "RETAINED" },
        data: { assetRetentionState: "PURGING" },
      });
      if (transitioned.count !== 1) return false;
    }

    await tx.designAssetPurge.upsert({
      where: { designId },
      create: {
        designId,
        sourceKeys: input.sourceKeys,
        purgeDrafts: input.track === "abandoned",
        leaseToken: input.leaseToken,
        leaseExpiresAt: new Date(input.now.getTime() + LEASE_MS),
      },
      update: {
        ...(existing?.sourceKeys.length ? {} : { sourceKeys: input.sourceKeys }),
        purgeDrafts: input.track === "abandoned",
        leaseToken: input.leaseToken,
        leaseExpiresAt: new Date(input.now.getTime() + LEASE_MS),
        lastError: null,
      },
    });
    return true;
  });
}

async function assertLease(designId: string, leaseToken: string): Promise<void> {
  const renewed = await prisma.designAssetPurge.updateMany({
    where: { designId, leaseToken },
    data: { leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
  });
  if (renewed.count !== 1) throw new Error("PURGE_LEASE_LOST");
}

/**
 * Reuse an already-written thumbnail: either the recorded path or the deterministic
 * key (covers a crash between the atomic rename and the DB pointer update).
 */
async function findReusableThumbnail(
  storage: LocalDiskStorage,
  designId: string,
  image: RetentionMockupImage,
  key: string,
  edge: number,
): Promise<string | null> {
  const candidate =
    image.thumbnailPath?.startsWith(`listing-thumbnails/${designId}/`) === true
      ? image.thumbnailPath
      : key;
  if (!isSafeStorageKey(candidate)) return null;
  try {
    const storedPath = await assertSafeExistingPath(storage, candidate);
    const existing = await sharp(storedPath, { failOn: "error" }).metadata();
    if (existing.width && existing.height && existing.width <= edge && existing.height <= edge) {
      return candidate;
    }
  } catch {
    // Rebuild missing or invalid thumbnails from the still-retained source.
  }
  return null;
}

async function createListingThumbnails(
  designId: string,
  images: RetentionMockupImage[],
  leaseToken: string,
  tolerateMissingSource: boolean,
): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  const storage = getStorage();
  const edge = maxListingThumbnailEdge();

  for (const image of images) {
    await assertLease(designId, leaseToken);
    const key = `listing-thumbnails/${designId}/${image.id}.webp`;
    if (!isSafeStorageKey(key)) throw new Error("UNSAFE_THUMBNAIL_KEY");
    const reusable = await findReusableThumbnail(storage, designId, image, key, edge);
    if (reusable) {
      paths.set(image.id, reusable);
      continue;
    }
    const source = image.compositeUrl || image.sourceUrl;
    if (!source || source.startsWith("mockup://")) {
      if (tolerateMissingSource) continue;
      throw new Error("LISTING_IMAGE_SOURCE_MISSING");
    }
    let sourceBuffer: Buffer;
    try {
      sourceBuffer = await readThumbnailSource(storage, source);
    } catch (error) {
      if (tolerateMissingSource) continue;
      throw error;
    }
    const thumbnail = await buildThumbnailBuffer(sourceBuffer, edge);
    const tempKey = `${key}.tmp-${randomUUID()}`;
    try {
      await storage.putBuffer(tempKey, thumbnail, "image/webp");
      await rename(await assertSafeExistingPath(storage, tempKey), storage.resolvePath(key));
    } finally {
      await storage.delete(tempKey).catch(() => undefined);
    }
    paths.set(image.id, key);
  }
  return paths;
}

export async function preflightListingThumbnails(images: RetentionMockupImage[]): Promise<number> {
  const storage = getStorage();
  const edge = maxListingThumbnailEdge();
  let totalBytes = 0;
  for (const image of images) {
    if (
      image.thumbnailPath?.startsWith("listing-thumbnails/") &&
      isSafeStorageKey(image.thumbnailPath)
    ) {
      try {
        const filePath = await assertSafeExistingPath(storage, image.thumbnailPath);
        const existing = await sharp(filePath, { failOn: "error" }).metadata();
        if (
          existing.width &&
          existing.height &&
          existing.width <= edge &&
          existing.height <= edge
        ) {
          totalBytes += (await stat(filePath)).size;
          continue;
        }
      } catch {
        // Rebuild in memory to confirm the retained source can produce a thumbnail.
      }
    }
    const source = image.compositeUrl || image.sourceUrl;
    if (!source || source.startsWith("mockup://")) throw new Error("LISTING_IMAGE_SOURCE_MISSING");
    // Dry-run must not hit provider hosts; remote sources stay unestimated.
    if (!isSafeStorageKey(source)) continue;
    totalBytes += (await buildThumbnailBuffer(await readThumbnailSource(storage, source), edge))
      .length;
  }
  return totalBytes;
}

export async function sumStoredKeyBytes(keys: string[]): Promise<number> {
  const storage = getStorage();
  let totalBytes = 0;
  for (const key of keys) {
    try {
      const path = await assertSafeExistingPath(storage, key);
      const metadata = await stat(path);
      if (metadata.isFile()) totalBytes += metadata.size;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  return totalBytes;
}

export async function buildThumbnailBuffer(source: Buffer, edge: number): Promise<Buffer> {
  const thumbnail = await sharp(source, { failOn: "error" })
    .rotate()
    .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 70 })
    .toBuffer();
  const metadata = await sharp(thumbnail, { failOn: "error" }).metadata();
  if (!metadata.width || !metadata.height || metadata.width > edge || metadata.height > edge) {
    throw new Error("LISTING_THUMBNAIL_INVALID");
  }
  return thumbnail;
}

export async function readThumbnailSource(
  storage: LocalDiskStorage,
  source: string,
): Promise<Buffer> {
  if (isSafeStorageKey(source)) {
    return readFile(await assertSafeExistingPath(storage, source));
  }

  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw new Error("LISTING_IMAGE_SOURCE_UNSUPPORTED");
  }
  if (
    url.protocol !== "https:" ||
    !(url.hostname === "printify.com" || url.hostname.endsWith(".printify.com"))
  ) {
    throw new Error("LISTING_IMAGE_HOST_UNSUPPORTED");
  }
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("LISTING_IMAGE_DOWNLOAD_FAILED");
  const finalUrl = new URL(response.url);
  if (
    finalUrl.protocol !== "https:" ||
    !(finalUrl.hostname === "printify.com" || finalUrl.hostname.endsWith(".printify.com"))
  ) {
    throw new Error("LISTING_IMAGE_HOST_UNSUPPORTED");
  }
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > MAX_REMOTE_IMAGE_BYTES) throw new Error("LISTING_IMAGE_TOO_LARGE");
  return readResponseLimited(response, MAX_REMOTE_IMAGE_BYTES);
}

async function readResponseLimited(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) throw new Error("LISTING_IMAGE_DOWNLOAD_FAILED");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytesRead += value.byteLength;
    if (bytesRead > maxBytes) {
      await reader.cancel();
      throw new Error("LISTING_IMAGE_TOO_LARGE");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, bytesRead);
}

function recordSkip(result: ListingAssetRetentionRunResult, reason: string): void {
  result.skipReasons[reason] = (result.skipReasons[reason] ?? 0) + 1;
}

function classifyStorageError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("SHARED_ASSET_REFERENCE")) return "SHARED_ASSET_REFERENCE";
  if (message.includes("PURGE_LEASE_LOST")) return "PURGE_LEASE_LOST";
  if (message.startsWith("LISTING_")) return message;
  if (message.includes("OUTSIDE_UPLOAD_DIR") || message.includes("UNSAFE_STORAGE_KEY")) {
    return "UNSAFE_STORAGE_PATH";
  }
  if (message.includes("SYMLINK")) return "UNSAFE_STORAGE_PATH";
  if (message.includes("UNCLASSIFIED_DESIGN_ASSET")) return "UNCLASSIFIED_DESIGN_ASSET";
  return "STORAGE_OR_IMAGE_ERROR";
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function envInteger(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) ? value : fallback;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}
