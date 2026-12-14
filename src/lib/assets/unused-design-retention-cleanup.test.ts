import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: {} as Record<string, any>,
  refs: {} as Record<string, number>,
  shared: {} as Record<string, number>,
  events: [] as string[],
  files: new Map<string, number>(),
  failKey: null as string | null,
  unlink: vi.fn(),
  storage: { getPublicUrl: (key: string) => `/api/files/${key}` },
}));
vi.mock("@/lib/db", () => ({ prisma: mocks.db }));
vi.mock("@/lib/storage/local-disk", () => ({ getStorage: () => mocks.storage }));
vi.mock("./retention-lock", () => ({ lockDesignAssetRetention: vi.fn() }));
vi.mock("./retention-storage", () => ({
  unlinkSafeStorageKey: (...args: unknown[]) => mocks.unlink(...args),
}));
vi.mock("./design-retention-cleanup", () => ({
  collectNormalizedDesignAssetKeys: async (id: string) => [`printify/normalized/v1/${id}.v1.png`],
  sumStoredKeyBytes: async (keys: string[]) =>
    keys.reduce((sum, key) => sum + (mocks.files.get(key) ?? 0), 0),
}));

import { runUnusedDesignRetention } from "./unused-design-retention-cleanup";

const old = new Date("2026-09-01T00:00:00Z");
const cutoff = new Date("2026-10-06T00:00:00Z");
const recent = new Date("2026-10-12T00:00:00Z");
function sample(id = "a") {
  return {
    id,
    tenantId: "tenant",
    name: id,
    createdAt: old,
    updatedAt: old,
    deletedAt: null,
    storagePath: `originals/${id}.png`,
    previewPath: `previews/${id}.webp`,
    status: "ACTIVE",
    assetRetentionState: "RETAINED",
    assetPurge: null,
  } as any;
}

function database(initial = [sample()]) {
  const rows = new Map<string, any>(initial.map((row) => [row.id, structuredClone(row)]));
  for (const row of rows.values()) {
    for (const key of [row.storagePath, row.previewPath, `printify/normalized/v1/${row.id}.v1.png`])
      if (key) mocks.files.set(key, 100);
  }
  mocks.db.$queryRaw = vi.fn(async () => []);
  mocks.db.$transaction = vi.fn(async (callback: (db: any) => unknown) => callback(mocks.db));
  mocks.db.design = {
    findMany: vi.fn(async ({ where, take }: any) =>
      [...rows.values()]
        .filter(
          (row) =>
            (!where.id || row.id > where.id.gt) &&
            ((row.assetRetentionState === "PURGING" && row.assetPurge?.track === "unused") ||
              (row.assetRetentionState === "RETAINED" &&
                !row.assetPurge &&
                row.createdAt < cutoff &&
                row.updatedAt < cutoff &&
                (!row.deletedAt || row.deletedAt < cutoff) &&
                ["wizardDraft", "wizardDraftDesign", "mockupJob", "designUsage"].every(
                  (table) => !mocks.refs[table],
                ))),
        )
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, take)
        .map((row) => structuredClone(row)),
    ),
    findUnique: vi.fn(async ({ where }: any) => structuredClone(rows.get(where.id) ?? null)),
    count: vi.fn(async () => mocks.shared.design ?? 0),
    update: vi.fn(async ({ where, data }: any) => {
      const row = rows.get(where.id);
      Object.assign(row, data, { updatedAt: new Date() });
      mocks.events.push("claim");
      return structuredClone(row);
    }),
    delete: vi.fn(async ({ where }: any) => {
      mocks.events.push("delete-row");
      rows.delete(where.id);
    }),
  };
  for (const table of [
    "wizardDraft",
    "wizardDraftDesign",
    "mockupJob",
    "designUsage",
    "listing",
    "autoQueueItem",
  ])
    mocks.db[table] = { count: vi.fn(async () => mocks.refs[table] ?? 0) };
  for (const table of [
    "mockupImage",
    "mockupLibraryItem",
    "storeMockupTemplate",
    "mailboxComposerAttachment",
    "gmailMessageAttachment",
  ])
    mocks.db[table] = { count: vi.fn(async () => mocks.shared[table] ?? 0) };
  function updateManifest({ where, data }: any) {
    const manifest = rows.get(where.designId)?.assetPurge;
    if (!manifest || (where.leaseToken && where.leaseToken !== manifest.leaseToken))
      return { count: 0 };
    const { deletedKeys, ...rest } = data;
    Object.assign(manifest, rest);
    if (deletedKeys) manifest.deletedKeys.push(deletedKeys.push);
    return structuredClone(manifest);
  }
  mocks.db.designAssetPurge = {
    upsert: vi.fn(async ({ where, create, update }: any) => {
      const row = rows.get(where.designId);
      row.assetPurge = row.assetPurge
        ? { ...row.assetPurge, ...update }
        : { ...create, deletedKeys: [] };
      mocks.events.push("manifest");
      return structuredClone(row.assetPurge);
    }),
    update: vi.fn(async (args: any) => updateManifest(args)),
    updateMany: vi.fn(async (args: any) => updateManifest(args)),
  };
  mocks.db.auditEvent = { create: vi.fn(async () => {}) };
  return rows;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.refs = {};
  mocks.shared = {};
  mocks.events.length = 0;
  mocks.files.clear();
  mocks.failKey = null;
  mocks.unlink.mockImplementation(async (_storage: unknown, key: string) => {
    if (key === mocks.failKey) throw new Error("DISK_TEMPORARY_FAILURE");
    mocks.events.push(`unlink:${key}`);
    const bytes = mocks.files.get(key) ?? 0;
    mocks.files.delete(key);
    return bytes;
  });
});

const run = (mode: "dry-run" | "delete" = "delete", extra = {}) =>
  runUnusedDesignRetention({ mode, cutoff, maxDesigns: 25, ...extra });

describe("unused design retention", () => {
  it("inventories an unused upload without making any writes in dry-run", async () => {
    database();
    const result = await run("dry-run");
    expect(result).toMatchObject({
      scanned: 1,
      eligible: 1,
      estimatedBytesToDelete: 300,
      purged: 0,
    });
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
    expect(mocks.unlink).not.toHaveBeenCalled();
    expect(mocks.db.auditEvent.create).not.toHaveBeenCalled();
  });

  it("requires both upload and last edit/deletion to be older than 7 days", async () => {
    const rows = [
      { ...sample("a"), createdAt: recent },
      { ...sample("b"), updatedAt: recent },
      { ...sample("c"), status: "DELETED", deletedAt: recent },
      { ...sample("d"), createdAt: cutoff },
    ];
    database(rows);
    expect((await run()).scanned).toBe(0);
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it.each(["wizardDraft", "wizardDraftDesign", "mockupJob", "designUsage", "listing"])(
    "protects a design referenced by %s",
    async (table) => {
      database();
      mocks.refs[table] = 1;
      expect((await run()).purged).toBe(0);
      expect(mocks.unlink).not.toHaveBeenCalled();
      expect(mocks.db.design.delete).not.toHaveBeenCalled();
    },
  );

  it.each([
    "design",
    "mockupImage",
    "mockupLibraryItem",
    "storeMockupTemplate",
    "mailboxComposerAttachment",
    "gmailMessageAttachment",
  ])("protects files referenced by %s", async (table) => {
    database();
    mocks.shared[table] = 1;
    const result = await run();
    expect(result.skipReasons.SHARED_ASSET_REFERENCE).toBe(1);
    expect(mocks.db.design.update).not.toHaveBeenCalled();
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("checks public URL aliases and normalized files for shared references", async () => {
    database();
    mocks.db.mockupImage.count.mockImplementation(async ({ where }: any) =>
      where.OR.some((part: any) =>
        part.sourceUrl?.in.includes("/api/files/printify/normalized/v1/a.v1.png"),
      )
        ? 1
        : 0,
    );
    expect((await run()).skipReasons.SHARED_ASSET_REFERENCE).toBe(1);
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("persists its manifest before deleting originals, previews and normalized files", async () => {
    const rows = database();
    const result = await run();
    expect(result).toMatchObject({ purged: 1, deletedFiles: 3, deletedBytes: 300, errors: 0 });
    expect(rows.size).toBe(0);
    expect(mocks.events.indexOf("manifest")).toBeLessThan(
      mocks.events.indexOf("unlink:originals/a.png"),
    );
    expect(mocks.events.at(-1)).toBe("delete-row");
    expect(mocks.db.auditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: { name: "a", reason: "unused_retention_expired" },
        }),
      }),
    );
  });

  it("rechecks wizard references under the lock after the scan", async () => {
    database();
    mocks.db.wizardDraft.count.mockResolvedValueOnce(0).mockResolvedValue(1);
    const result = await run();
    expect(result.skipReasons.UNUSED_DESIGN_REFERENCED).toBe(1);
    expect(mocks.db.designAssetPurge.upsert).not.toHaveBeenCalled();
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("does not claim an upload that was edited after the scan", async () => {
    const rows = database();
    mocks.db.design.findUnique.mockImplementation(async () => ({
      ...structuredClone(rows.get("a")),
      updatedAt: recent,
    }));
    expect((await run()).skipReasons.PURGE_CLAIM_NOT_ACQUIRED).toBe(1);
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("resumes a partially deleted manifest even though claiming changed updatedAt", async () => {
    const rows = database();
    mocks.failKey = "previews/a.webp";
    const first = await run();
    expect(first.errors).toBe(1);
    expect(rows.get("a").assetRetentionState).toBe("PURGING");
    expect(rows.get("a").assetPurge).toMatchObject({
      track: "unused",
      deletedKeys: ["originals/a.png"],
      leaseToken: null,
    });
    mocks.failKey = null;
    const resumed = await run();
    expect(resumed).toMatchObject({ purged: 1, deletedFiles: 2, errors: 0 });
    expect(mocks.events.filter((event) => event === "unlink:originals/a.png")).toHaveLength(1);
    expect(rows.size).toBe(0);
  });

  it("does not take over a live lease or a legacy purge", async () => {
    const row = sample();
    row.assetRetentionState = "PURGING";
    row.assetPurge = {
      track: "unused",
      sourceKeys: [row.storagePath],
      deletedKeys: [],
      leaseToken: "other",
      leaseExpiresAt: new Date(Date.now() + 60_000),
    };
    const rows = database([row]);
    expect((await run()).skipReasons.PURGE_CLAIM_NOT_ACQUIRED).toBe(1);
    rows.get("a").assetPurge.track = "legacy";
    expect((await run()).scanned).toBe(0);
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("rechecks a resumed design instead of deleting newly referenced files", async () => {
    const rows = database();
    mocks.failKey = "previews/a.webp";
    await run();
    mocks.failKey = null;
    mocks.shared.mockupLibraryItem = 1;
    expect((await run()).skipReasons.SHARED_ASSET_REFERENCE).toBe(1);
    expect(rows.has("a")).toBe(true);
    expect(mocks.files.has("previews/a.webp")).toBe(true);
  });

  it("refuses traversal and unclassified asset paths", async () => {
    database([{ ...sample(), storagePath: "originals/../important.env" }]);
    expect((await run()).skipReasons.UNCLASSIFIED_DESIGN_ASSET).toBe(1);
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("bounds scans and continues past skipped shared designs without starvation", async () => {
    database([sample("a"), sample("b"), sample("c")]);
    mocks.shared.design = 1;
    const first = await run("dry-run", { maxDesigns: 1 });
    expect(first).toMatchObject({ scanned: 1, skipped: 1, continuationAfterId: "a" });
    const next = await run("dry-run", { maxDesigns: 2, afterDesignId: first.continuationAfterId });
    expect(next).toMatchObject({ scanned: 2, skipped: 2, continuationAfterId: null });
  });

  it("purges unreferenced Auto Queue designs in designs/lark-png and designs/upscaled", async () => {
    const row = {
      ...sample("aq1"),
      storagePath: "designs/upscaled/aq1_4200x4800.png",
      previewPath: "designs/lark-png/rec1_123.png",
    };
    const rows = database([row]);
    const res = await run();
    expect(res).toMatchObject({ scanned: 1, purged: 1, errors: 0 });
    expect(rows.size).toBe(0);
    expect(mocks.files.has("designs/upscaled/aq1_4200x4800.png")).toBe(false);
    expect(mocks.files.has("designs/lark-png/rec1_123.png")).toBe(false);
  });

  it("skips unused purge when design is still referenced by AutoQueueItem", async () => {
    const rows = database();
    mocks.refs.autoQueueItem = 1;
    const res = await run();
    expect(res.skipReasons.UNUSED_DESIGN_REFERENCED).toBe(1);
    expect(rows.has("a")).toBe(true);
    expect(mocks.unlink).not.toHaveBeenCalled();
  });
});
