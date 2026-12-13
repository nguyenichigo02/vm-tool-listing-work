import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";
import { collectNormalizedDesignAssetKeys, sumStoredKeyBytes } from "./design-retention-cleanup";
import { lockDesignAssetRetention } from "./retention-lock";
import { isRetentionOwnedAssetKey } from "./retention-policy";
import { unlinkSafeStorageKey } from "./retention-storage";
import { isWizardDesignUploadKey } from "./wizard-retention-policy";

const LEASE_MS = 10 * 60 * 1000;
const include = { assetPurge: true } satisfies Prisma.DesignInclude;
type Design = Prisma.DesignGetPayload<{ include: typeof include }>;
type Db = typeof prisma | Prisma.TransactionClient;

export type UnusedDesignRetentionResult = {
  scanned: number;
  eligible: number;
  purged: number;
  skipped: number;
  deletedFiles: number;
  deletedBytes: number;
  estimatedBytesToDelete: number;
  errors: number;
  skipReasons: Record<string, number>;
  continuationAfterId: string | null;
};

// Both dates matter: an old upload edited/reassigned yesterday gets a new grace period.
function oldEnough(design: Design, cutoff: Date): boolean {
  return (
    design.createdAt < cutoff &&
    design.updatedAt < cutoff &&
    (!design.deletedAt || design.deletedAt < cutoff)
  );
}

async function hasDesignReferences(db: Db, designId: string): Promise<boolean> {
  const counts = await Promise.all([
    db.wizardDraft.count({ where: { designId } }),
    db.wizardDraftDesign.count({ where: { designId } }),
    db.mockupJob.count({ where: { designId } }),
    db.designUsage.count({ where: { designId } }),
    // Listing.designId is not a Prisma relation; checking usages alone is insufficient.
    db.listing.count({ where: { designId } }),
    db.autoQueueItem.count({ where: { OR: [{ designId }, { darkDesignId: designId }] } }),
  ]);
  return counts.some((count) => count > 0);
}

function assetAliases(key: string): string[] {
  const paths = [key, getStorage().getPublicUrl(key), `/media/${key}`];
  const origin = process.env.NEXT_PUBLIC_APP_URL;
  if (origin) {
    for (const path of [...paths].filter((value) => value.startsWith("/"))) {
      paths.push(new URL(path, origin).href);
    }
  }
  return [...new Set(paths)];
}

async function hasFileReferences(db: Db, key: string, designId: string): Promise<boolean> {
  const values = { in: assetAliases(key) };
  const counts = await Promise.all([
    db.design.count({
      where: { id: { not: designId }, OR: [{ storagePath: values }, { previewPath: values }] },
    }),
    db.mockupImage.count({
      where: { OR: [{ sourceUrl: values }, { compositeUrl: values }, { thumbnailPath: values }] },
    }),
    db.mockupLibraryItem.count({
      where: { OR: [{ storagePath: values }, { previewPath: values }] },
    }),
    db.storeMockupTemplate.count({
      where: { OR: [{ previewUrl: values }, { blueprintImageUrl: values }] },
    }),
    db.mailboxComposerAttachment.count({ where: { storagePath: values } }),
    db.gmailMessageAttachment.count({ where: { storagePath: values } }),
  ]);
  return counts.some((count) => count > 0);
}

function assertOwnedKeys(design: Design, keys: string[]): void {
  if (
    !isWizardDesignUploadKey(design.storagePath, "original") ||
    (design.previewPath && !isWizardDesignUploadKey(design.previewPath, "preview")) ||
    keys.length === 0 ||
    keys.some(
      (key) =>
        key !== design.storagePath &&
        key !== design.previewPath &&
        !(key.startsWith("printify/normalized/") && isRetentionOwnedAssetKey(key, design.id)),
    )
  ) {
    throw new Error("UNCLASSIFIED_DESIGN_ASSET");
  }
}

async function assertUnused(db: Db, design: Design, keys: string[]): Promise<void> {
  assertOwnedKeys(design, keys);
  if (await hasDesignReferences(db, design.id)) throw new Error("UNUSED_DESIGN_REFERENCED");
  for (const key of keys) {
    if (await hasFileReferences(db, key, design.id)) throw new Error("SHARED_ASSET_REFERENCE");
  }
}

async function lockAndRead(tx: Prisma.TransactionClient, id: string): Promise<Design | null> {
  // This is the same advisory lock used by design selection and mockup creation.
  await lockDesignAssetRetention(tx, [id]);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM designs WHERE id = ${id} FOR UPDATE`);
  return tx.design.findUnique({ where: { id }, include });
}

async function claim(design: Design, keys: string[], cutoff: Date, token: string) {
  return prisma.$transaction(
    async (tx) => {
      const fresh = await lockAndRead(tx, design.id);
      if (!fresh || fresh.assetRetentionState === "PURGED") return null;
      const existing = fresh.assetPurge;
      if (existing && existing.track !== "unused") return null;
      if (existing?.leaseExpiresAt && existing.leaseExpiresAt > new Date()) return null;
      const resuming = fresh.assetRetentionState === "PURGING" && existing?.track === "unused";
      if (!resuming && (fresh.assetRetentionState !== "RETAINED" || !oldEnough(fresh, cutoff)))
        return null;
      const sourceKeys = resuming ? existing.sourceKeys : keys;
      await assertUnused(tx, fresh, sourceKeys);
      if (
        !resuming &&
        (fresh.storagePath !== design.storagePath || fresh.previewPath !== design.previewPath)
      )
        return null;
      await tx.design.update({
        where: { id: design.id },
        data: { assetRetentionState: "PURGING" },
      });
      const leaseExpiresAt = new Date(Date.now() + LEASE_MS);
      return tx.designAssetPurge.upsert({
        where: { designId: design.id },
        create: {
          designId: design.id,
          track: "unused",
          sourceKeys,
          leaseToken: token,
          leaseExpiresAt,
        },
        update: { leaseToken: token, leaseExpiresAt, lastError: null },
      });
    },
    { timeout: 30_000 },
  );
}

async function checkLease(tx: Prisma.TransactionClient, id: string, token: string) {
  const fresh = await lockAndRead(tx, id);
  const manifest = fresh?.assetPurge;
  if (
    !fresh ||
    fresh.assetRetentionState !== "PURGING" ||
    manifest?.track !== "unused" ||
    manifest.leaseToken !== token
  )
    throw new Error("PURGE_LEASE_LOST");
  await assertUnused(tx, fresh, manifest.sourceKeys);
  await tx.designAssetPurge.update({
    where: { designId: id },
    data: { leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
  });
  return fresh;
}

async function purge(
  design: Design,
  keys: string[],
  cutoff: Date,
  result: UnusedDesignRetentionResult,
) {
  const token = randomUUID();
  const manifest = await claim(design, keys, cutoff, token);
  if (!manifest) return false;
  try {
    const deleted = new Set(manifest.deletedKeys);
    for (const key of manifest.sourceKeys) {
      if (deleted.has(key)) continue;
      // Keep the lease/row lock through unlink and checkpoint so another worker
      // cannot take over between a successful lease check and file deletion.
      await prisma.$transaction(
        async (tx) => {
          await checkLease(tx, design.id, token);
          const bytes = await unlinkSafeStorageKey(getStorage(), key);
          await tx.designAssetPurge.update({
            where: { designId: design.id },
            data: { deletedKeys: { push: key } },
          });
          if (bytes > 0) result.deletedFiles++;
          result.deletedBytes += bytes;
        },
        { timeout: 30_000 },
      );
    }
    await prisma.$transaction(
      async (tx) => {
        const fresh = await checkLease(tx, design.id, token);
        await tx.auditEvent.create({
          data: {
            tenantId: fresh.tenantId,
            action: "design.purged",
            resourceType: "design",
            resourceId: design.id,
            metadata: { name: fresh.name, reason: "unused_retention_expired" },
          },
        });
        // The purge manifest is removed by the design FK's ON DELETE CASCADE.
        await tx.design.delete({ where: { id: design.id } });
      },
      { timeout: 30_000 },
    );
    return true;
  } catch (error) {
    await prisma.designAssetPurge.updateMany({
      where: { designId: design.id, track: "unused", leaseToken: token },
      data: { leaseToken: null, leaseExpiresAt: null, lastError: reasonOf(error) },
    });
    throw error;
  }
}

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : "UNUSED_DESIGN_RETENTION_ERROR";
  return /^[A-Z][A-Z0-9_]+$/.test(message) ? message : "UNUSED_DESIGN_RETENTION_ERROR";
}

export async function runUnusedDesignRetention(input: {
  mode: "dry-run" | "delete";
  cutoff: Date;
  maxDesigns: number;
  afterDesignId?: string | null;
}): Promise<UnusedDesignRetentionResult> {
  const result: UnusedDesignRetentionResult = {
    scanned: 0,
    eligible: 0,
    purged: 0,
    skipped: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    estimatedBytesToDelete: 0,
    errors: 0,
    skipReasons: {},
    continuationAfterId: null,
  };
  const limit = Math.min(200, Math.max(1, Math.floor(input.maxDesigns)));
  const rows = await prisma.design.findMany({
    where: {
      ...(input.afterDesignId ? { id: { gt: input.afterDesignId } } : {}),
      OR: [
        {
          assetRetentionState: "RETAINED",
          assetPurge: { is: null },
          createdAt: { lt: input.cutoff },
          updatedAt: { lt: input.cutoff },
          OR: [{ deletedAt: null }, { deletedAt: { lt: input.cutoff } }],
          wizardDrafts: { none: {} },
          draftDesigns: { none: {} },
          mockupJobs: { none: {} },
          usages: { none: {} },
          autoQueueItems: { none: {} },
          autoQueueDarkItems: { none: {} },
        },
        { assetRetentionState: "PURGING", assetPurge: { is: { track: "unused" } } },
      ],
    },
    orderBy: { id: "asc" },
    take: limit + 1,
    include,
  });
  for (const design of rows.slice(0, limit)) {
    result.scanned++;
    try {
      const keys =
        design.assetPurge?.track === "unused"
          ? design.assetPurge.sourceKeys
          : [
              ...new Set([
                design.storagePath,
                ...(design.previewPath ? [design.previewPath] : []),
                ...(await collectNormalizedDesignAssetKeys(design.id)),
              ]),
            ].sort();
      await assertUnused(prisma, design, keys);
      result.eligible++;
      if (input.mode === "dry-run") result.estimatedBytesToDelete += await sumStoredKeyBytes(keys);
      else if (await purge(design, keys, input.cutoff, result)) result.purged++;
      else throw new Error("PURGE_CLAIM_NOT_ACQUIRED");
    } catch (error) {
      result.skipped++;
      const reason = reasonOf(error);
      result.skipReasons[reason] = (result.skipReasons[reason] ?? 0) + 1;
      if (
        ![
          "UNUSED_DESIGN_REFERENCED",
          "SHARED_ASSET_REFERENCE",
          "PURGE_CLAIM_NOT_ACQUIRED",
        ].includes(reason)
      )
        result.errors++;
    }
  }
  if (rows.length > limit) result.continuationAfterId = rows[limit - 1].id;
  return result;
}
