import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";
import { runUnusedDesignRetention } from "./unused-design-retention-cleanup";

// Opt-in only, against a disposable local database with an explicit test name.
const testUrl = process.env.RETENTION_TEST_DATABASE_URL;
const enabled = Boolean(
  testUrl &&
    process.env.DATABASE_URL === testUrl &&
    new URL(testUrl).hostname === "127.0.0.1" &&
    new URL(testUrl).pathname === "/retention_unused_test" &&
    process.env.UPLOAD_DIR?.includes("unused-retention-test-"),
);
const old = new Date("2026-09-01T00:00:00Z");
const recent = new Date("2026-10-12T00:00:00Z");
const cutoff = new Date("2026-10-06T00:00:00Z");
let tenantId: string;

async function design(updatedAt = old, sharedPath?: string) {
  const id = `retention-${randomUUID()}`;
  const storagePath = sharedPath ?? `originals/${id}.png`;
  const previewPath = `previews/${id}.webp`;
  const normalized = `printify/normalized/v1/${id}.v1.png`;
  const row = await prisma.design.create({
    data: {
      id,
      tenantId,
      ownerUserId: "test",
      name: id,
      originalFilename: "test.png",
      storagePath,
      previewPath,
      createdAt: old,
      updatedAt,
      width: 1,
      height: 1,
      fileSizeBytes: 4,
      mimeType: "image/png",
    },
  });
  for (const key of [storagePath, previewPath, normalized])
    await getStorage().putBuffer(key, Buffer.from("test"));
  return { row, keys: [storagePath, previewPath, normalized] };
}

const run = (mode: "dry-run" | "delete") =>
  runUnusedDesignRetention({ mode, cutoff, maxDesigns: 100 });

describe.skipIf(!enabled)("unused retention with PostgreSQL and real files", () => {
  beforeAll(async () => {
    tenantId = (await prisma.tenant.create({ data: { name: "Unused retention integration" } })).id;
  });
  afterAll(async () => {
    if (tenantId) {
      await prisma.listing.deleteMany({ where: { tenantId } });
      await prisma.wizardDraft.deleteMany({ where: { tenantId } });
      await prisma.design.deleteMany({ where: { tenantId } });
      await prisma.auditEvent.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
    await prisma.$disconnect();
  });

  it("deletes only unused old artwork and preserves recent, wizard, listing and shared sources", async () => {
    const unused = await design();
    const fresh = await design(recent);
    const linked = await design();
    await prisma.wizardDraft.create({ data: { tenantId, designId: linked.row.id } });
    const listed = await design();
    await prisma.listing.create({
      data: {
        tenantId,
        designId: listed.row.id,
        title: "Protected",
        descriptionHtml: "",
        tags: [],
        priceUsd: 1,
        createdBy: "test",
      },
    });
    const shared = await design();
    const holder = await design(recent, shared.row.storagePath);

    const inventory = await run("dry-run");
    expect(inventory).toMatchObject({
      eligible: 1,
      purged: 0,
      estimatedBytesToDelete: 12,
      errors: 0,
    });
    expect(await prisma.designAssetPurge.count()).toBe(0);
    expect(await getStorage().exists(unused.row.storagePath)).toBe(true);
    const result = await run("delete");
    expect(result).toMatchObject({ purged: 1, deletedFiles: 3, deletedBytes: 12, errors: 0 });
    expect(await prisma.design.findUnique({ where: { id: unused.row.id } })).toBeNull();
    expect(await prisma.designAssetPurge.count()).toBe(0);
    for (const key of unused.keys) expect(await getStorage().exists(key)).toBe(false);
    for (const entry of [fresh, linked, listed, shared, holder]) {
      expect(await prisma.design.findUnique({ where: { id: entry.row.id } })).not.toBeNull();
      for (const key of entry.keys) expect(await getStorage().exists(key)).toBe(true);
    }
    expect(
      await prisma.auditEvent.count({
        where: { resourceId: unused.row.id, action: "design.purged" },
      }),
    ).toBe(1);
  });

  it("resumes a persisted unused manifest after an original file was already deleted", async () => {
    const partial = await design(recent);
    await getStorage().delete(partial.row.storagePath);
    await prisma.design.update({
      where: { id: partial.row.id },
      data: { assetRetentionState: "PURGING" },
    });
    await prisma.designAssetPurge.create({
      data: {
        designId: partial.row.id,
        track: "unused",
        sourceKeys: partial.keys,
        deletedKeys: [partial.row.storagePath],
      },
    });
    expect((await run("delete")).purged).toBe(1);
    expect(await prisma.design.findUnique({ where: { id: partial.row.id } })).toBeNull();
    for (const key of partial.keys) expect(await getStorage().exists(key)).toBe(false);
  });

  it("serializes competing cleaners so one design is purged/audited only once", async () => {
    const concurrent = await design();
    const results = await Promise.all([run("delete"), run("delete")]);
    expect(results.reduce((sum, result) => sum + result.purged, 0)).toBe(1);
    expect(results.reduce((sum, result) => sum + result.errors, 0)).toBe(0);
    expect(await prisma.design.findUnique({ where: { id: concurrent.row.id } })).toBeNull();
    expect(
      await prisma.auditEvent.count({
        where: { resourceId: concurrent.row.id, action: "design.purged" },
      }),
    ).toBe(1);
  });

  it("keeps legacy manifests separate and waits 7 days after a manual soft-delete", async () => {
    const legacy = await design(recent);
    await prisma.design.update({
      where: { id: legacy.row.id },
      data: { assetRetentionState: "PURGING" },
    });
    const manifest = await prisma.designAssetPurge.create({
      data: { designId: legacy.row.id, sourceKeys: legacy.keys },
    });
    expect(manifest.track).toBe("legacy");
    const expired = await design();
    await prisma.design.update({
      where: { id: expired.row.id },
      data: { status: "DELETED", deletedAt: old, updatedAt: old },
    });
    const justDeleted = await design();
    await prisma.design.update({
      where: { id: justDeleted.row.id },
      data: { status: "DELETED", deletedAt: recent, updatedAt: recent },
    });
    expect((await run("delete")).purged).toBe(1);
    expect(await prisma.design.findUnique({ where: { id: expired.row.id } })).toBeNull();
    for (const entry of [legacy, justDeleted]) {
      expect(await prisma.design.findUnique({ where: { id: entry.row.id } })).not.toBeNull();
      for (const key of entry.keys) expect(await getStorage().exists(key)).toBe(true);
    }
  });
});
