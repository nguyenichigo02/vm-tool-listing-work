import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: {} as Record<string, any>,
  events: [] as string[],
  verify: vi.fn(async () => null as string | null),
  unused: vi.fn(),
  unlink: vi.fn(async (key: string) => {
    mocks.events.push(`unlink:${key}`);
    return 100;
  }),
  storage: {
    putBuffer: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    resolvePath: (key: string) => `/uploads/${key}`,
  },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.db }));
vi.mock("./unused-design-retention-cleanup", () => ({ runUnusedDesignRetention: mocks.unused }));
vi.mock("@/lib/storage/local-disk", () => ({ getStorage: () => mocks.storage }));
vi.mock("node:fs/promises", () => ({ rename: vi.fn(async () => undefined) }));
vi.mock("./retention-lock", () => ({
  lockDesignAssetRetention: vi.fn(),
  lockWizardAssetRetention: vi.fn(),
}));
vi.mock("./retention-storage", () => ({
  assertSafeExistingPath: async (_storage: unknown, key: string) => `/uploads/${key}`,
  unlinkSafeStorageKey: (_storage: unknown, key: string) => mocks.unlink(key),
}));
vi.mock("./design-retention-cleanup", () => ({
  retentionListingSelect: {},
  verifyProviderMedia: mocks.verify,
  collectNormalizedDesignAssetKeys: async (id: string) => [`printify/normalized/v1/${id}.v1.png`],
  listFilesInJobRenderDirectory: async (id: string) => [`custom-mockups/renders/${id}/orphan.webp`],
  listFilesInWizardDirectory: async () => [],
  sumStoredKeyBytes: async (keys: string[]) => keys.length * 100,
  buildThumbnailBuffer: async () => Buffer.from("thumb"),
  readThumbnailSource: async () => Buffer.from("source"),
  resumeLegacyDesignPurges: vi.fn(),
}));

import { runListingAssetRetention } from "./listing-retention-cleanup";

const old = new Date("2026-08-01T00:00:00Z");
const now = new Date("2026-10-09T00:00:00Z");
function sample(id = "wizard") {
  const design = {
    id: "design",
    storagePath: "originals/upload-uuid.png",
    previewPath: "previews/upload-uuid.webp",
    updatedAt: old,
    assetRetentionState: "RETAINED",
  };
  return {
    id,
    tenantId: "tenant",
    updatedAt: old,
    status: "PUBLISHED",
    designId: "design",
    design,
    assetRetentionState: "RETAINED",
    retentionSnapshot: null,
    assetPurge: null,
    draftDesigns: [{ id: "unit", designId: "design", design, updatedAt: old }],
    designPairs: [],
    draftMockupItems: [],
    mockupJobs: [
      {
        id: "job",
        draftId: id,
        designId: "design",
        draftDesignId: "unit",
        status: "completed",
        createdAt: old,
        updatedAt: old,
        images: [
          {
            id: "image",
            sourceUrl: "https://images.printify.com/image.png",
            compositeUrl: "mockups/printify_cached.webp",
            included: true,
            sortOrder: 0,
            colorName: "Black",
            viewPosition: "front",
            thumbnailPath: null,
          },
        ],
      },
    ],
    listings: [
      {
        id: "listing",
        title: "Design shirt",
        designId: "design",
        wizardDraftDesignId: "unit",
        wizardDraftDesignPairId: null,
        wizardDraftDesign: { designId: "design" },
        wizardDraftDesignPair: null,
        wizardDraft: { id, designId: "design" },
        status: "ACTIVE",
        createdAt: old,
        publishedAt: old,
        shopifyProductId: "shopify",
        printifyProductId: "printify",
        activePublishAttemptId: null,
        publishAttempts: [
          {
            attemptNo: 1,
            status: "SUCCEEDED",
            createdAt: old,
            updatedAt: old,
            completedAt: old,
            outbox: { status: "DISPATCHED" },
          },
        ],
        publishJobs: [],
        orderLineItems: [],
      },
    ],
  };
}

function database(
  initial: ReturnType<typeof sample>[],
  options: { sharedDesign?: boolean; sharedCache?: boolean } = {},
) {
  const rows: any[] = structuredClone(initial);
  const manifests = new Map<string, any>();
  const full = (row: any) => structuredClone({ ...row, assetPurge: manifests.get(row.id) ?? null });
  const noReferences = () => ({
    count: vi.fn(async () => 0),
    updateMany: vi.fn(async () => ({ count: 0 })),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  });
  for (const table of [
    "designAssetPurge",
    "design",
    "mockupJob",
    "mockupImage",
    "mockupLibraryItem",
    "mailboxComposerAttachment",
    "gmailMessageAttachment",
    "wizardDraftDesign",
    "wizardDraftDesignPair",
    "wizardDraftMockupLibraryPick",
    "wizardDraftMockupItem",
    "listing",
    "publishOutbox",
    "publishJob",
    "publishAttempt",
    "designUsage",
  ])
    mocks.db[table] = noReferences();
  mocks.db.$transaction = async (callback: (db: any) => unknown) => callback(mocks.db);
  mocks.db.wizardDraft = {
    findMany: vi.fn(async ({ where, take }: any) =>
      rows
        .filter(
          (row) => row.assetRetentionState !== "PURGED" && (!where.id || row.id > where.id.gt),
        )
        .slice(0, take)
        .map(full),
    ),
    findUnique: vi.fn(async ({ where }: any) => {
      const row = rows.find((row) => row.id === where.id);
      return row ? full(row) : null;
    }),
    count: vi.fn(async () => (options.sharedDesign ? 1 : 0)),
    update: vi.fn(async ({ where, data }: any) => {
      const row = rows.find((row) => row.id === where.id);
      Object.assign(row, data);
      return full(row);
    }),
    updateMany: vi.fn(async ({ where, data }: any) => {
      Object.assign(
        rows.find((row) => row.id === where.id),
        data,
      );
      mocks.events.push("snapshot");
      return { count: 1 };
    }),
    delete: vi.fn(async ({ where }: any) => {
      rows.splice(
        rows.findIndex((row) => row.id === where.id),
        1,
      );
      manifests.delete(where.id);
      return {};
    }),
  };
  mocks.db.wizardAssetPurge = {
    upsert: vi.fn(async ({ where, create, update }: any) => {
      const current = manifests.get(where.draftId);
      manifests.set(
        where.draftId,
        current ? { ...current, ...update } : { ...create, deletedKeys: [] },
      );
    }),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const row = manifests.get(where.draftId);
      if (!row || row.leaseToken !== where.leaseToken) return { count: 0 };
      if (data.deletedKeys) row.deletedKeys.push(data.deletedKeys.push);
      Object.assign(row, { ...data, deletedKeys: row.deletedKeys });
      return { count: 1 };
    }),
    findUnique: vi.fn(async ({ where }: any) => structuredClone(manifests.get(where.draftId))),
    delete: vi.fn(async ({ where }: any) => manifests.delete(where.draftId)),
  };
  mocks.db.design.updateMany = vi.fn(async () => ({ count: 1 }));
  if (options.sharedCache)
    mocks.db.mockupImage.count = vi.fn(async ({ where }: any) =>
      where.OR.some((condition: any) => condition.compositeUrl === "mockups/printify_cached.webp")
        ? 1
        : 0,
    );
  return { rows, manifests };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  mocks.unlink.mockImplementation(async (key: string) => {
    mocks.events.push(`unlink:${key}`);
    return 100;
  });
  mocks.verify.mockResolvedValue(null);
  mocks.unused.mockResolvedValue({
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
  });
});

describe("wizard cleanup lifecycle", () => {
  it("enforces a minimum of 7 days even with a shorter override", async () => {
    database([sample()]);
    const result = await runListingAssetRetention({ mode: "dry-run", now, retentionDays: 1 });
    expect(result.cutoff).toBe("2026-10-02T00:00:00.000Z");
  });
  it("dry-run estimates all local assets without DB/storage/provider writes", async () => {
    database([sample()]);
    const result = await runListingAssetRetention({ mode: "dry-run", now });
    expect(result.cutoff).toBe("2026-10-02T00:00:00.000Z");
    expect(result.eligibleWizards).toBe(1);
    expect(result.estimatedBytesToDelete).toBe(500);
    expect(result.estimatedThumbnailBytes).toBeGreaterThan(0);
    expect(mocks.db.$transaction).toBeTypeOf("function");
    expect(mocks.db.wizardAssetPurge.upsert).not.toHaveBeenCalled();
    expect(mocks.storage.putBuffer).not.toHaveBeenCalled();
    expect(mocks.unlink).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });
  it("saves an independent archive BEFORE deleting originals, then prunes intermediate data", async () => {
    const state = database([sample()]);
    const result = await runListingAssetRetention({ mode: "delete", now });
    expect(result.purgedWizards).toBe(1);
    expect(result.purgedDesigns).toBe(1);
    expect(state.rows[0].assetRetentionState).toBe("PURGED");
    expect(state.rows[0].retentionSnapshot.listings[0].thumbnails[0].path).toBe(
      "wizard-thumbnails/wizard/image.webp",
    );
    expect(mocks.events.indexOf("snapshot")).toBeLessThan(
      mocks.events.indexOf("unlink:originals/upload-uuid.png"),
    );
    expect(mocks.db.mockupJob.deleteMany).toHaveBeenCalled();
    expect(mocks.db.wizardDraftDesign.deleteMany).toHaveBeenCalled();
    expect(mocks.db.design.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["design"] } } });
    expect(mocks.db.publishAttempt.deleteMany).toHaveBeenCalled();
    expect(mocks.db.listing.deleteMany).not.toHaveBeenCalled();
    expect(mocks.db.wizardDraft.delete).not.toHaveBeenCalled();
  });
  it("deletes an old non-success wizard without creating thumbnails", async () => {
    const wizard = sample();
    wizard.status = "DRAFT";
    wizard.listings = [];
    const state = database([wizard]);
    const result = await runListingAssetRetention({ mode: "delete", now });
    expect(result.deletedWizards).toBe(1);
    expect(state.rows).toHaveLength(0);
    expect(mocks.storage.putBuffer).not.toHaveBeenCalled();
    expect(mocks.db.design.deleteMany).toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });
  it("retains artwork shared with another wizard while pruning this wizard's render data", async () => {
    database([sample()], { sharedDesign: true, sharedCache: true });
    const result = await runListingAssetRetention({ mode: "delete", now });
    expect(result.retainedSharedDesigns).toBe(1);
    expect(result.purgedWizards).toBe(1);
    expect(mocks.unlink.mock.calls.map(([key]) => key)).not.toContain("originals/upload-uuid.png");
    expect(mocks.unlink.mock.calls.map(([key]) => key)).not.toContain(
      "mockups/printify_cached.webp",
    );
    expect(mocks.db.design.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [] } } });
    expect(mocks.db.designUsage.deleteMany).toHaveBeenCalled();
    expect(mocks.db.listing.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["listing"] } },
      data: { designId: null },
    });
  });
  it("does not delete any files when live-provider verification fails", async () => {
    database([sample()]);
    mocks.verify.mockResolvedValue("SHOPIFY_MEDIA_NOT_READY");
    const result = await runListingAssetRetention({ mode: "delete", now });
    expect(result.skipReasons.SHOPIFY_MEDIA_NOT_READY).toBe(1);
    expect(mocks.unlink).not.toHaveBeenCalled();
    expect(mocks.db.wizardAssetPurge.upsert).not.toHaveBeenCalled();
  });
  it("resumes the persisted manifest after a partially deleted run", async () => {
    const state = database([sample()]);
    mocks.unlink.mockRejectedValueOnce(new Error("DISK_TEMPORARY_FAILURE"));
    const interrupted = await runListingAssetRetention({ mode: "delete", now });
    expect(interrupted.errors).toBe(1);
    expect(state.rows[0].assetRetentionState).toBe("PURGING");
    expect(state.rows[0].retentionSnapshot).toBeTruthy();
    const snapshotWrites = mocks.storage.putBuffer.mock.calls.length;
    // Eligibility no longer matters once a manifest has committed to deletion.
    state.rows[0].listings[0].publishAttempts[0].status = "FAILED";
    const resumed = await runListingAssetRetention({ mode: "delete", now });
    expect(resumed.purgedWizards).toBe(1);
    expect(mocks.storage.putBuffer.mock.calls.length).toBe(snapshotWrites);
    expect(state.manifests.size).toBe(0);
  });
  it("bounds dry-run candidates and returns a wizard cursor for continuation", async () => {
    database([sample("a"), sample("b")]);
    const first = await runListingAssetRetention({ mode: "dry-run", now, maxWizards: 1 });
    expect(first.scannedWizards).toBe(1);
    expect(first.continuationAfterId).toBe("a");
    expect(mocks.unused).not.toHaveBeenCalled();
    const next = await runListingAssetRetention({
      mode: "dry-run",
      now,
      maxWizards: 1,
      afterWizardId: first.continuationAfterId,
    });
    expect(next.scannedWizards).toBe(1);
    expect(next.continuationAfterId).toBeNull();
    expect(mocks.unused).toHaveBeenCalledOnce();
  });
  it("continues unused designs without rescanning wizards and includes their totals", async () => {
    database([sample()]);
    mocks.unused.mockResolvedValue({
      scanned: 2,
      eligible: 1,
      purged: 1,
      skipped: 1,
      deletedFiles: 3,
      deletedBytes: 300,
      estimatedBytesToDelete: 0,
      errors: 0,
      skipReasons: { SHARED_ASSET_REFERENCE: 1 },
      continuationAfterId: "design-b",
    });
    const result = await runListingAssetRetention({
      mode: "delete",
      now,
      unusedDesignsOnly: true,
      afterUnusedDesignId: "design-a",
    });
    expect(mocks.db.wizardDraft.findMany).not.toHaveBeenCalled();
    expect(mocks.unused).toHaveBeenCalledWith(
      expect.objectContaining({ afterDesignId: "design-a" }),
    );
    expect(result).toMatchObject({
      scannedWizards: 0,
      scannedUnusedDesigns: 2,
      purgedUnusedDesigns: 1,
      purgedDesigns: 1,
      deletedBytes: 300,
      unusedDesignContinuationAfterId: "design-b",
      continuationAfterId: null,
    });
  });
});
