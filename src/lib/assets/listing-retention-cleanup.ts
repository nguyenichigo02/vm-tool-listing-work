import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";
import type { WizardRetentionSnapshot } from "@/lib/wizard/retention-snapshot";
import {
  buildThumbnailBuffer,
  collectNormalizedDesignAssetKeys,
  listFilesInJobRenderDirectory,
  listFilesInWizardDirectory,
  readThumbnailSource,
  resumeLegacyDesignPurges,
  retentionListingSelect,
  sumStoredKeyBytes,
  verifyProviderMedia,
} from "./design-retention-cleanup";
import { lockDesignAssetRetention, lockWizardAssetRetention } from "./retention-lock";
import {
  DEFAULT_RETENTION_DAYS,
  isSafeStorageKey,
  maxListingThumbnailEdge,
  retentionCutoff,
} from "./retention-policy";
import { assertSafeExistingPath, unlinkSafeStorageKey } from "./retention-storage";
import { runUnusedDesignRetention } from "./unused-design-retention-cleanup";
import {
  classifyWizardRetention,
  isWizardDesignUploadKey,
  isWizardMockupKey,
  type WizardRetentionTrack,
} from "./wizard-retention-policy";

const LEASE_MS = 10 * 60 * 1000;
const wizardInclude = {
  design: true,
  draftDesigns: { include: { design: true } },
  designPairs: true,
  mockupJobs: { include: { images: true } },
  draftMockupItems: { include: { mockup: true } },
  listings: {
    select: {
      ...retentionListingSelect,
      title: true,
      wizardDraftDesignId: true,
      wizardDraftDesignPairId: true,
      orderLineItems: { select: { id: true }, take: 1 },
    },
  },
  assetPurge: true,
} satisfies Prisma.WizardDraftInclude;
type Wizard = Prisma.WizardDraftGetPayload<{ include: typeof wizardInclude }>;
type Image = Wizard["mockupJobs"][number]["images"][number];
type Db = typeof prisma | Prisma.TransactionClient;
type Plan = {
  sourceKeys: string[];
  designIds: string[];
  mockupLibraryIds: string[];
  sharedDesigns: number;
};

export type ListingAssetRetentionRunResult = {
  mode: "dry-run" | "delete";
  cutoff: string;
  scannedWizards: number;
  eligibleWizards: number;
  purgedWizards: number;
  deletedWizards: number;
  skippedWizards: number;
  retainedSharedDesigns: number;
  scannedUnusedDesigns: number;
  eligibleUnusedDesigns: number;
  purgedUnusedDesigns: number;
  skippedUnusedDesigns: number;
  unusedDesignContinuationAfterId: string | null;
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

function designsOf(wizard: Wizard) {
  return [
    ...new Map(
      [
        ...(wizard.design ? [wizard.design] : []),
        ...wizard.draftDesigns.map((row) => row.design),
      ].map((design) => [design.id, design]),
    ).values(),
  ];
}

function decisionFor(wizard: Wizard, cutoff: Date) {
  const pairedIds = new Set(
    wizard.designPairs.flatMap((pair) => [pair.lightDraftDesignId, pair.darkDraftDesignId]),
  );
  const units = [
    ...wizard.designPairs.map((pair) => pair.id),
    ...wizard.draftDesigns.filter((row) => !pairedIds.has(row.id)).map((row) => row.id),
  ];
  if (units.length === 0 && wizard.designId) units.push(wizard.designId);
  const decision = classifyWizardRetention({
    cutoff,
    updatedAt: wizard.updatedAt,
    activityDates: [
      ...designsOf(wizard).map((row) => row.updatedAt),
      ...wizard.draftDesigns.map((row) => row.updatedAt),
      ...wizard.designPairs.map((row) => row.updatedAt),
      ...wizard.draftMockupItems.map((row) => row.updatedAt),
    ],
    expectedUnitIds: units,
    listingUnitIds: wizard.listings.map(
      (listing) =>
        listing.wizardDraftDesignPairId ?? listing.wizardDraftDesignId ?? listing.designId ?? "",
    ),
    listings: wizard.listings,
    mockupJobs: wizard.mockupJobs,
  });
  return "track" in decision &&
    decision.track === "abandoned" &&
    wizard.listings.some((listing) => listing.orderLineItems.length)
    ? ({ reason: "LISTING_HAS_ORDERS" } as const)
    : decision;
}

function imagesByListing(wizard: Wizard): Map<string, Image[]> {
  const latest = new Map<string, Wizard["mockupJobs"][number]>();
  for (const job of wizard.mockupJobs) {
    if (job.status.toLowerCase() !== "completed") continue;
    const unit = job.draftDesignId ?? job.designId ?? wizard.designId ?? "legacy";
    const current = latest.get(unit);
    if (!current || current.createdAt < job.createdAt) latest.set(unit, job);
  }
  return new Map(
    wizard.listings.map((listing) => {
      const pair = wizard.designPairs.find((row) => row.id === listing.wizardDraftDesignPairId);
      const ownerIds = new Set(
        pair
          ? [pair.lightDraftDesignId, pair.darkDraftDesignId]
          : [listing.wizardDraftDesignId ?? listing.designId ?? wizard.designId ?? "legacy"],
      );
      const images = [...latest.entries()]
        .filter(([owner, job]) => ownerIds.has(owner) && job.status === "completed")
        .flatMap(([, job]) => job.images.filter((image) => image.included));
      return [listing.id, images.sort((a, b) => a.sortOrder - b.sortOrder)];
    }),
  );
}

async function hasExternalReference(
  db: Db,
  key: string,
  draftId: string,
  designIds: string[],
  libraryIds: string[],
): Promise<boolean> {
  const references = await Promise.all([
    db.design.count({
      where: { id: { notIn: designIds }, OR: [{ storagePath: key }, { previewPath: key }] },
    }),
    db.mockupImage.count({
      where: {
        mockupJob: { draftId: { not: draftId } },
        OR: [{ sourceUrl: key }, { compositeUrl: key }, { thumbnailPath: key }],
      },
    }),
    db.mockupLibraryItem.count({
      where: { id: { notIn: libraryIds }, OR: [{ storagePath: key }, { previewPath: key }] },
    }),
    db.mailboxComposerAttachment.count({ where: { storagePath: key } }),
    db.gmailMessageAttachment.count({ where: { storagePath: key } }),
  ]);
  return references.some((count) => count > 0);
}

async function designIsShared(db: Db, designId: string, wizard: Wizard): Promise<boolean> {
  const listingIds = wizard.listings.map((listing) => listing.id);
  const references = await Promise.all([
    db.wizardDraft.count({ where: { id: { not: wizard.id }, designId } }),
    db.wizardDraftDesign.count({ where: { draftId: { not: wizard.id }, designId } }),
    db.mockupJob.count({ where: { draftId: { not: wizard.id }, designId } }),
    db.designUsage.count({ where: { designId, listingId: { notIn: listingIds } } }),
    db.listing.count({ where: { designId, id: { notIn: listingIds } } }),
  ]);
  return references.some((count) => count > 0);
}

async function buildPlan(db: Db, wizard: Wizard): Promise<Plan> {
  const plan: Plan = { sourceKeys: [], designIds: [], mockupLibraryIds: [], sharedDesigns: 0 };
  const keys = new Set<string>();
  const jobIds = new Set(wizard.mockupJobs.map((job) => job.id));
  for (const design of designsOf(wizard)) {
    // Old design manifests must finish before a wizard can take ownership.
    if (design.assetRetentionState === "PURGING") throw new Error("DESIGN_PURGE_IN_PROGRESS");
    if (await designIsShared(db, design.id, wizard)) {
      plan.sharedDesigns++;
      continue;
    }
    if (
      (await hasExternalReference(db, design.storagePath, wizard.id, [design.id], [])) ||
      (design.previewPath &&
        (await hasExternalReference(db, design.previewPath, wizard.id, [design.id], [])))
    ) {
      plan.sharedDesigns++;
      continue;
    }
    if (
      !isWizardDesignUploadKey(design.storagePath, "original") ||
      (design.previewPath && !isWizardDesignUploadKey(design.previewPath, "preview"))
    )
      throw new Error("UNCLASSIFIED_DESIGN_ASSET");
    plan.designIds.push(design.id);
    keys.add(design.storagePath);
    if (design.previewPath) keys.add(design.previewPath);
    for (const key of await collectNormalizedDesignAssetKeys(design.id)) keys.add(key);
  }
  for (const item of wizard.draftMockupItems) {
    const references = await db.mockupLibraryItem.count({
      where: {
        id: item.mockupId,
        OR: [
          { templateItems: { some: {} } },
          { draftMockupItems: { some: { draftId: { not: wizard.id } } } },
        ],
      },
    });
    if (references) continue;
    plan.mockupLibraryIds.push(item.mockupId);
    for (const key of [item.mockup.storagePath, item.mockup.previewPath]) {
      if (!key) continue;
      if (!isSafeStorageKey(key) || !key.startsWith(`mockups/library/${wizard.tenantId}/`))
        throw new Error("UNCLASSIFIED_WIZARD_ASSET");
      keys.add(key);
    }
  }
  for (const job of wizard.mockupJobs) {
    for (const image of job.images) {
      for (const key of [image.sourceUrl, image.compositeUrl]) {
        if (!key || /^https?:\/\//i.test(key) || key.startsWith("mockup://")) continue;
        // Library/template originals are shared sources, never job render outputs.
        if (key.startsWith("mockups/library/") || key.startsWith("custom-mockups/templates/"))
          continue;
        if (!isWizardMockupKey(key, wizard.id, jobIds, image.id))
          throw new Error("UNCLASSIFIED_WIZARD_ASSET");
        keys.add(key);
      }
      if (image.thumbnailPath) {
        if (
          !isSafeStorageKey(image.thumbnailPath) ||
          !image.thumbnailPath.startsWith("listing-thumbnails/")
        )
          throw new Error("UNCLASSIFIED_WIZARD_ASSET");
        keys.add(image.thumbnailPath);
      }
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(job.id)) throw new Error("UNSAFE_STORAGE_KEY");
    for (const key of await listFilesInJobRenderDirectory(job.id)) keys.add(key);
  }
  for (const key of await listFilesInWizardDirectory(wizard.id)) keys.add(key);
  for (const key of keys) {
    if (!(await hasExternalReference(db, key, wizard.id, plan.designIds, plan.mockupLibraryIds)))
      plan.sourceKeys.push(key);
  }
  plan.sourceKeys.sort();
  plan.mockupLibraryIds = [...new Set(plan.mockupLibraryIds)];
  return plan;
}

export async function runListingAssetRetention(input: {
  mode: "dry-run" | "delete";
  now?: Date;
  retentionDays?: number;
  maxWizards?: number;
  maxDesigns?: number;
  afterWizardId?: string | null;
  afterUnusedDesignId?: string | null;
  unusedDesignsOnly?: boolean;
}): Promise<ListingAssetRetentionRunResult> {
  const cutoff = retentionCutoff(
    input.now ?? new Date(),
    Math.max(DEFAULT_RETENTION_DAYS, input.retentionDays ?? DEFAULT_RETENTION_DAYS),
  );
  const budget = Math.min(
    200,
    Math.max(
      1,
      input.maxWizards ??
        input.maxDesigns ??
        (Number.parseInt(
          process.env.LISTING_ASSET_RETENTION_MAX_WIZARDS_PER_RUN ??
            process.env.LISTING_ASSET_RETENTION_MAX_DESIGNS_PER_RUN ??
            "25",
          10,
        ) ||
          25),
    ),
  );
  const result: ListingAssetRetentionRunResult = {
    mode: input.mode,
    cutoff: cutoff.toISOString(),
    scannedWizards: 0,
    eligibleWizards: 0,
    purgedWizards: 0,
    deletedWizards: 0,
    skippedWizards: 0,
    retainedSharedDesigns: 0,
    scannedUnusedDesigns: 0,
    eligibleUnusedDesigns: 0,
    purgedUnusedDesigns: 0,
    skippedUnusedDesigns: 0,
    unusedDesignContinuationAfterId: null,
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
  // Complete only persisted pre-upgrade manifests; never select new design candidates.
  if (
    !input.unusedDesignsOnly &&
    (await prisma.designAssetPurge.count({
      where: {
        track: "legacy",
        design: { assetRetentionState: "PURGING" },
        sourceKeys: { isEmpty: false },
      },
    }))
  ) {
    const legacy = await resumeLegacyDesignPurges({ mode: input.mode, maxDesigns: budget });
    result.deletedFiles += legacy.deletedFiles;
    result.deletedBytes += legacy.deletedBytes;
    result.errors += legacy.errors;
  }
  let cursor = input.afterWizardId ?? undefined;
  let candidates = 0;
  while (!input.unusedDesignsOnly) {
    const batch = await prisma.wizardDraft.findMany({
      where: {
        assetRetentionState: { in: ["RETAINED", "PURGING"] },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: "asc" },
      take: 25,
      include: wizardInclude,
    });
    if (!batch.length) break;
    for (const wizard of batch) {
      if (candidates >= budget) {
        result.continuationAfterId = cursor ?? null;
        break;
      }
      result.scannedWizards++;
      result.scannedDesigns += designsOf(wizard).length;
      try {
        const decision = wizard.assetPurge
          ? {
              track: wizard.assetPurge.track as WizardRetentionTrack,
              completedAt: wizard.updatedAt,
            }
          : decisionFor(wizard, cutoff);
        if ("reason" in decision) {
          skip(result, decision.reason);
          cursor = wizard.id;
          continue;
        }
        const plan = wizard.assetPurge
          ? { ...wizard.assetPurge, sharedDesigns: 0 }
          : await buildPlan(prisma, wizard);
        const images = imagesByListing(wizard);
        if (
          decision.track === "published" &&
          !wizard.retentionSnapshot &&
          [...images.values()].some((rows) => rows.length === 0)
        )
          throw new Error("NO_LISTING_IMAGES");
        // Failed provider checks still consume this batch's candidate budget.
        candidates++;
        if (input.mode === "dry-run") {
          result.estimatedBytesToDelete += await sumStoredKeyBytes(plan.sourceKeys);
          if (decision.track === "published" && !wizard.retentionSnapshot) {
            for (const image of new Map(
              [...images.values()].flat().map((row) => [row.id, row]),
            ).values()) {
              const source = image.thumbnailPath || image.compositeUrl || image.sourceUrl;
              // A dry-run never downloads remote provider images.
              if (isSafeStorageKey(source))
                result.estimatedThumbnailBytes += (
                  await buildThumbnailBuffer(
                    await readImageSource(image, true),
                    maxListingThumbnailEdge(),
                  )
                ).length;
            }
          }
          result.providerChecksDeferred +=
            decision.track === "published" ? designsOf(wizard).length : 0;
        } else if (!wizard.assetPurge && decision.track === "published") {
          for (const design of designsOf(wizard)) {
            const linkedListings = wizard.listings.filter(
              (listing) =>
                listing.designId === design.id ||
                listing.wizardDraftDesign?.designId === design.id ||
                listing.wizardDraftDesignPair?.lightDesign.designId === design.id ||
                listing.wizardDraftDesignPair?.darkDesign.designId === design.id,
            );
            const reason = await verifyProviderMedia(linkedListings, design.id);
            if (reason) throw new Error(reason);
          }
          result.providerVerifiedDesigns += designsOf(wizard).length;
        }
        result.eligibleWizards++;
        result.eligibleDesigns += plan.designIds.length;
        result.retainedSharedDesigns += plan.sharedDesigns;
        if (decision.track === "abandoned") result.abandonedCandidates++;
        if (input.mode === "delete") {
          result.deleteCandidates++;
          await purgeWizard(wizard, decision.track, decision.completedAt, cutoff, result);
        }
      } catch (error) {
        result.errors++;
        const message = error instanceof Error ? error.message : "RETENTION_ERROR";
        skip(result, /^[A-Z][A-Z0-9_]+$/.test(message) ? message : "RETENTION_ERROR");
      }
      cursor = wizard.id;
    }
    if (result.continuationAfterId) break;
  }
  if (!result.continuationAfterId) {
    const unused = await runUnusedDesignRetention({
      mode: input.mode,
      cutoff,
      maxDesigns: budget,
      afterDesignId: input.afterUnusedDesignId,
    });
    result.scannedUnusedDesigns = unused.scanned;
    result.eligibleUnusedDesigns = unused.eligible;
    result.purgedUnusedDesigns = unused.purged;
    result.skippedUnusedDesigns = unused.skipped;
    result.unusedDesignContinuationAfterId = unused.continuationAfterId;
    result.scannedDesigns += unused.scanned;
    result.eligibleDesigns += unused.eligible;
    result.purgedDesigns += unused.purged;
    result.skippedDesigns += unused.skipped;
    result.deletedFiles += unused.deletedFiles;
    result.deletedBytes += unused.deletedBytes;
    result.estimatedBytesToDelete += unused.estimatedBytesToDelete;
    result.errors += unused.errors;
    if (input.mode === "delete") result.deleteCandidates += unused.eligible;
    for (const [reason, count] of Object.entries(unused.skipReasons))
      result.skipReasons[reason] = (result.skipReasons[reason] ?? 0) + count;
  }
  console.info("[ListingAssetRetention] Wizard run finished", result);
  return result;
}

async function claimWizard(
  wizard: Wizard,
  track: WizardRetentionTrack,
  cutoff: Date,
  token: string,
) {
  return prisma.$transaction(
    async (tx) => {
      await lockWizardAssetRetention(tx, wizard.id);
      const fresh = await tx.wizardDraft.findUnique({
        where: { id: wizard.id },
        include: wizardInclude,
      });
      if (!fresh || fresh.assetRetentionState === "PURGED") return null;
      await lockDesignAssetRetention(
        tx,
        designsOf(fresh).map((row) => row.id),
      );
      if (fresh.assetPurge?.leaseExpiresAt && fresh.assetPurge.leaseExpiresAt > new Date())
        return null;
      let plan: Plan;
      if (fresh.assetPurge) {
        if (fresh.assetPurge.track !== track) throw new Error("PURGE_TRACK_CHANGED");
        plan = { ...fresh.assetPurge, sharedDesigns: 0 };
      } else {
        const decision = decisionFor(fresh, cutoff);
        if ("reason" in decision || decision.track !== track) return null;
        // Reject changes since provider verification / dry-run inventory.
        if (
          fresh.updatedAt.getTime() !== wizard.updatedAt.getTime() ||
          JSON.stringify(fresh.listings) !== JSON.stringify(wizard.listings)
        )
          return null;
        plan = await buildPlan(tx, fresh);
      }
      await tx.wizardAssetPurge.upsert({
        where: { draftId: wizard.id },
        create: {
          draftId: wizard.id,
          track,
          sourceKeys: plan.sourceKeys,
          designIds: plan.designIds,
          mockupLibraryIds: plan.mockupLibraryIds,
          leaseToken: token,
          leaseExpiresAt: new Date(Date.now() + LEASE_MS),
        },
        update: {
          leaseToken: token,
          leaseExpiresAt: new Date(Date.now() + LEASE_MS),
          lastError: null,
        },
      });
      await tx.wizardDraft.update({
        where: { id: wizard.id },
        data: { assetRetentionState: "PURGING" },
      });
      await tx.design.updateMany({
        where: { id: { in: plan.designIds } },
        data: { assetRetentionState: "PURGING" },
      });
      return { wizard: fresh, plan, deletedKeys: fresh.assetPurge?.deletedKeys ?? [] };
    },
    { timeout: 60_000 },
  );
}

async function assertLease(draftId: string, token: string) {
  const lease = await prisma.wizardAssetPurge.updateMany({
    where: { draftId, leaseToken: token },
    data: { leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
  });
  if (lease.count !== 1) throw new Error("PURGE_LEASE_LOST");
}

async function readImageSource(image: Image, localOnly = false): Promise<Buffer> {
  let lastError: unknown;
  for (const source of [...new Set([image.thumbnailPath, image.compositeUrl, image.sourceUrl])]) {
    if (!source || source.startsWith("mockup://") || (localOnly && !isSafeStorageKey(source)))
      continue;
    try {
      return await readThumbnailSource(getStorage(), source);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("LISTING_IMAGE_SOURCE_MISSING");
}

async function archiveWizard(wizard: Wizard, completedAt: Date, token: string): Promise<void> {
  if (wizard.retentionSnapshot) return;
  const storage = getStorage();
  const paths = new Map<string, string>();
  const byListing = imagesByListing(wizard);
  if ([...byListing.values()].some((rows) => rows.length === 0))
    throw new Error("NO_LISTING_IMAGES");
  for (const image of new Map(
    [...byListing.values()].flat().map((row) => [row.id, row]),
  ).values()) {
    await assertLease(wizard.id, token);
    const key = `wizard-thumbnails/${wizard.id}/${image.id}.webp`;
    // Atomic replacement also covers a crash before the snapshot pointer was saved.
    const buffer = await buildThumbnailBuffer(
      await readImageSource(image),
      maxListingThumbnailEdge(),
    );
    const temporary = `${key}.tmp-${randomUUID()}`;
    try {
      await storage.putBuffer(temporary, buffer, "image/webp");
      await rename(await assertSafeExistingPath(storage, temporary), storage.resolvePath(key));
    } finally {
      await storage.delete(temporary).catch(() => undefined);
    }
    paths.set(image.id, key);
  }
  const snapshot: WizardRetentionSnapshot = {
    version: 1,
    completedAt: completedAt.toISOString(),
    listings: wizard.listings.map((listing) => ({
      id: listing.id,
      title: listing.title,
      publishedAt: listing.publishedAt!.toISOString(),
      thumbnails: (byListing.get(listing.id) ?? []).map((image) => ({
        path: paths.get(image.id)!,
        colorName: image.colorName,
        viewPosition: image.viewPosition,
      })),
    })),
  };
  const updated = await prisma.wizardDraft.updateMany({
    where: { id: wizard.id, assetPurge: { is: { leaseToken: token } } },
    data: { retentionSnapshot: snapshot as unknown as Prisma.InputJsonValue },
  });
  if (updated.count !== 1) throw new Error("PURGE_LEASE_LOST");
}

async function purgeWizard(
  wizard: Wizard,
  track: WizardRetentionTrack,
  completedAt: Date,
  cutoff: Date,
  result: ListingAssetRetentionRunResult,
) {
  const token = randomUUID();
  const claimed = await claimWizard(wizard, track, cutoff, token);
  if (!claimed) {
    skip(result, "PURGE_CLAIM_NOT_ACQUIRED");
    return;
  }
  try {
    if (track === "published") await archiveWizard(claimed.wizard, completedAt, token);
    for (const key of claimed.plan.sourceKeys) {
      await assertLease(wizard.id, token);
      if (claimed.deletedKeys.includes(key)) continue;
      if (
        await hasExternalReference(
          prisma,
          key,
          wizard.id,
          claimed.plan.designIds,
          claimed.plan.mockupLibraryIds,
        )
      )
        throw new Error("SHARED_ASSET_REFERENCE");
      const bytes = await unlinkSafeStorageKey(getStorage(), key);
      const updated = await prisma.wizardAssetPurge.updateMany({
        where: { draftId: wizard.id, leaseToken: token },
        data: { deletedKeys: { push: key } },
      });
      if (updated.count !== 1) throw new Error("PURGE_LEASE_LOST");
      result.deletedFiles++;
      result.deletedBytes += bytes;
    }
    await prisma.$transaction(
      async (tx) => {
        await lockWizardAssetRetention(tx, wizard.id);
        await lockDesignAssetRetention(tx, claimed.plan.designIds);
        const manifest = await tx.wizardAssetPurge.findUnique({ where: { draftId: wizard.id } });
        if (
          !manifest ||
          manifest.leaseToken !== token ||
          manifest.sourceKeys.some((key) => !manifest.deletedKeys.includes(key))
        )
          throw new Error("PURGE_LEASE_LOST");
        const listingIds = claimed.wizard.listings.map((listing) => listing.id);
        await tx.mockupJob.deleteMany({ where: { draftId: wizard.id } });
        await tx.wizardDraftMockupLibraryPick.deleteMany({ where: { draftId: wizard.id } });
        await tx.wizardDraftMockupItem.deleteMany({ where: { draftId: wizard.id } });
        await tx.wizardDraftDesignPair.deleteMany({ where: { draftId: wizard.id } });
        await tx.wizardDraftDesign.deleteMany({ where: { draftId: wizard.id } });
        await tx.wizardDraft.update({ where: { id: wizard.id }, data: { designId: null } });
        await tx.mockupLibraryItem.deleteMany({
          where: {
            id: { in: manifest.mockupLibraryIds },
            templateItems: { none: {} },
            draftMockupItems: { none: {} },
          },
        });
        // An archived listing reads its thumbnail snapshot and provider IDs. Detach
        // even shared artwork so the last remaining editable wizard can later purge it.
        await tx.listing.updateMany({
          where: { id: { in: listingIds } },
          data: { designId: null },
        });
        await tx.designUsage.deleteMany({ where: { listingId: { in: listingIds } } });
        await tx.design.deleteMany({ where: { id: { in: manifest.designIds } } });
        await tx.publishOutbox.deleteMany({ where: { draftId: wizard.id } });
        await tx.publishJob.deleteMany({ where: { listingId: { in: listingIds } } });
        await tx.publishAttempt.deleteMany({ where: { listingId: { in: listingIds } } });
        if (track === "abandoned") {
          await tx.listing.deleteMany({ where: { id: { in: listingIds } } });
          await tx.wizardDraft.delete({ where: { id: wizard.id } });
        } else {
          await tx.wizardDraft.update({
            where: { id: wizard.id },
            data: {
              assetRetentionState: "PURGED",
              assetsPurgedAt: new Date(),
              currentStep: 5,
              templateId: null,
              aiContent: Prisma.DbNull,
              placementOverride: Prisma.DbNull,
              priceBySizeOverride: Prisma.DbNull,
              enabledSizesByColor: Prisma.DbNull,
              enabledColorIds: [],
              enabledSizes: [],
              enabledVariantIdsOverride: [],
              mockupsStale: false,
              mockupsStaleReason: null,
              printifyDraftProductId: null,
              printifyImageId: null,
              printifyPublishImageId: null,
              printifyPublishAssetVersion: 0,
            },
          });
          await tx.wizardAssetPurge.delete({ where: { draftId: wizard.id } });
        }
      },
      { timeout: 30_000 },
    );
    result.purgedWizards++;
    result.purgedDesigns += claimed.plan.designIds.length;
    if (track === "abandoned") {
      result.deletedWizards++;
      result.draftsDeleted++;
    }
  } catch (error) {
    await prisma.wizardAssetPurge.updateMany({
      where: { draftId: wizard.id, leaseToken: token },
      data: {
        leaseExpiresAt: new Date(),
        lastError: error instanceof Error ? error.message : "RETENTION_ERROR",
      },
    });
    throw error;
  }
}

function skip(result: ListingAssetRetentionRunResult, reason: string) {
  result.skipReasons[reason] = (result.skipReasons[reason] ?? 0) + 1;
  result.skippedWizards++;
}
