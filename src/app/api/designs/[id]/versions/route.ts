/**
 * GET  /api/designs/[id]/versions — List all versions of a design + affected published listings
 * POST /api/designs/[id]/versions — Upload a new file version (v2, v3...) for the same design
 *                                   and optionally sync selected listings with Printify mockup blocker.
 */

import { type NextRequest, NextResponse } from "next/server";
import sharp from "sharp";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import {
  buildListingsForDesignWhere,
  buildPrintifySafePublishFlags,
  ensureInitialDesignVersion,
} from "@/lib/listings/design-sync";
import {
  executeListingDesignSync,
  type ListingSyncExecutionResult,
} from "@/lib/listings/sync-executor";
import { getStorage } from "@/lib/storage/local-disk";

const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_BYTES = 50 * 1024 * 1024; // 50 MB

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("designs");
  if (response) return response;

  const { id } = await params;
  const design = await prisma.design.findFirst({
    where: { id, tenantId: session.tenantId, status: "ACTIVE" },
    select: {
      id: true,
      name: true,
      storeId: true,
      ownerUserId: true,
      storagePath: true,
      previewPath: true,
      width: true,
      height: true,
      dpi: true,
      fileSizeBytes: true,
      mimeType: true,
      currentVersion: true,
      createdAt: true,
    },
  });

  if (!design) {
    return NextResponse.json({ error: "Không tìm thấy design" }, { status: 404 });
  }

  await ensureInitialDesignVersion(design);

  const [versions, affectedListings] = await Promise.all([
    prisma.designVersion.findMany({
      where: { designId: design.id },
      orderBy: { version: "desc" },
    }),
    prisma.listing.findMany({
      where: buildListingsForDesignWhere(session.tenantId, design.id),
      select: {
        id: true,
        title: true,
        status: true,
        storeId: true,
        appliedDesignVersion: true,
        blockPrintifyMockups: true,
        shopifyProductId: true,
        printifyProductId: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const storage = getStorage();

  return NextResponse.json({
    design: {
      ...design,
      previewUrl: design.previewPath ? storage.getPublicUrl(design.previewPath) : null,
    },
    versions: versions.map((v) => ({
      ...v,
      previewUrl: v.previewPath ? storage.getPublicUrl(v.previewPath) : null,
      createdAt: v.createdAt.toISOString(),
    })),
    affectedListings: affectedListings.map((l) => ({
      ...l,
      createdAt: l.createdAt.toISOString(),
    })),
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("designs");
  if (response) return response;

  const { id } = await params;
  const design = await prisma.design.findFirst({
    where: { id, tenantId: session.tenantId, status: "ACTIVE" },
  });

  if (!design) {
    return NextResponse.json({ error: "Không tìm thấy design" }, { status: 404 });
  }

  const formData = await request.formData();
  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Vui lòng chọn file ảnh PNG/JPG hợp lệ" }, { status: 400 });
  }

  if (!ALLOWED_MIMES.has(file.type)) {
    return NextResponse.json(
      { error: "Chỉ hỗ trợ định dạng PNG, JPG hoặc WebP" },
      { status: 400 },
    );
  }

  if (file.size <= 0 || file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: "Kích thước file phải lớn hơn 0 và nhỏ hơn 50MB" },
      { status: 400 },
    );
  }

  const note = String(formData.get("note") ?? "").trim().slice(0, 500) || null;
  const blockPrintifyMockups = formData.get("blockPrintifyMockups") !== "false";

  let syncListingIds: string[] = [];
  const rawSyncIds = formData.get("syncListingIds");
  if (typeof rawSyncIds === "string" && rawSyncIds.trim()) {
    try {
      const parsed = JSON.parse(rawSyncIds);
      if (Array.isArray(parsed)) {
        syncListingIds = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      return NextResponse.json({ error: "syncListingIds không hợp lệ" }, { status: 400 });
    }
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  let meta: sharp.Metadata;
  try {
    meta = await sharp(buffer).metadata();
  } catch {
    return NextResponse.json({ error: "Không thể đọc metadata ảnh" }, { status: 400 });
  }

  const width = meta.width ?? design.width;
  const height = meta.height ?? design.height;
  const dpi = meta.density ?? design.dpi ?? 300;
  const ext = file.type === "image/jpeg" ? "jpg" : file.type === "image/webp" ? "webp" : "png";

  await ensureInitialDesignVersion(design);

  const latestVersionRow = await prisma.designVersion.findFirst({
    where: { designId: design.id },
    orderBy: { version: "desc" },
    select: { version: true },
  });
  const nextVersion = Math.max(design.currentVersion, latestVersionRow?.version ?? 1) + 1;

  const storage = getStorage();
  const storageKey = `designs/versions/${design.id}_v${nextVersion}.${ext}`;
  const previewKey = `designs/previews/${design.id}_v${nextVersion}.webp`;

  await storage.putBuffer(storageKey, buffer, file.type);

  const previewBuffer = await sharp(buffer)
    .resize({ width: 640, height: 640, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer();
  await storage.putBuffer(previewKey, previewBuffer, "image/webp");

  const printifyPublishFlags = buildPrintifySafePublishFlags(blockPrintifyMockups);

  const result = await prisma.$transaction(async (tx) => {
    const versionRecord = await tx.designVersion.create({
      data: {
        designId: design.id,
        version: nextVersion,
        storagePath: storageKey,
        previewPath: previewKey,
        width,
        height,
        dpi,
        fileSizeBytes: buffer.length,
        mimeType: file.type,
        note,
        createdBy: session.id,
      },
    });

    const updatedDesign = await tx.design.update({
      where: { id: design.id },
      data: {
        currentVersion: nextVersion,
        storagePath: storageKey,
        previewPath: previewKey,
        width,
        height,
        dpi,
        fileSizeBytes: buffer.length,
        mimeType: file.type,
        originalFilename: file.name || design.originalFilename,
      },
    });

    let syncedListingIdsResolved: string[] = [];
    if (syncListingIds.length > 0) {
      const targetListings = await tx.listing.findMany({
        where: {
          AND: [
            { id: { in: syncListingIds } },
            buildListingsForDesignWhere(session.tenantId, design.id),
          ],
        },
        select: { id: true, appliedDesignVersion: true },
      });

      for (const listing of targetListings) {
        await tx.listing.update({
          where: { id: listing.id },
          data: {
            appliedDesignVersion: nextVersion,
            blockPrintifyMockups,
          },
        });

        await tx.listingRevision.create({
          data: {
            tenantId: session.tenantId,
            listingId: listing.id,
            action: "file_update",
            summary: `Cập nhật file design "${design.name}" từ v${listing.appliedDesignVersion} → v${nextVersion}`,
            note,
            blockPrintifyMockups,
            designId: design.id,
            designVersion: nextVersion,
            designName: design.name,
            storagePath: storageKey,
            previewPath: previewKey,
            createdBy: session.id,
          },
        });
        syncedListingIdsResolved.push(listing.id);
      }
    }

    return { versionRecord, updatedDesign, syncedListingIds: syncedListingIdsResolved };
  });

  const syncResults: Array<{ listingId: string; result: ListingSyncExecutionResult }> = [];
  for (const listingId of result.syncedListingIds) {
    const syncResult = await executeListingDesignSync({
      tenantId: session.tenantId,
      listingId,
      blockPrintifyMockups,
    });
    syncResults.push({ listingId, result: syncResult });
  }

  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.id,
    action: "design.version_uploaded",
    resourceType: "design",
    resourceId: design.id,
    metadata: {
      version: nextVersion,
      width,
      height,
      syncedCount: result.syncedListingIds.length,
      blockPrintifyMockups,
      printifyPublishFlags: { ...printifyPublishFlags },
    },
    ...getRequestInfo(request),
  });

  return NextResponse.json({
    version: {
      ...result.versionRecord,
      previewUrl: storage.getPublicUrl(previewKey),
      createdAt: result.versionRecord.createdAt.toISOString(),
    },
    currentVersion: nextVersion,
    syncedListingsCount: result.syncedListingIds.length,
    syncResults,
    printifyPublishFlags,
  });
}
