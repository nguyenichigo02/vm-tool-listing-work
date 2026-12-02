/**
 * POST /api/designs/[id]/rollback — Restore a design to a previous DesignVersion non-destructively
 * (creates a new latest version pointing to the restored file so history is preserved).
 */

import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { buildPrintifySafePublishFlags } from "@/lib/listings/design-sync";
import { getStorage } from "@/lib/storage/local-disk";

const RollbackSchema = z.object({
  targetVersion: z.number().int().min(1),
  syncAffectedListings: z.boolean().optional().default(true),
  blockPrintifyMockups: z.boolean().optional().default(true),
});

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("designs");
  if (response) return response;

  const { id } = await params;
  const parsed = RollbackSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu rollback không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { targetVersion, syncAffectedListings, blockPrintifyMockups } = parsed.data;

  const design = await prisma.design.findFirst({
    where: { id, tenantId: session.tenantId, status: "ACTIVE" },
  });
  if (!design) {
    return NextResponse.json({ error: "Không tìm thấy design" }, { status: 404 });
  }

  const targetRow = await prisma.designVersion.findUnique({
    where: { designId_version: { designId: design.id, version: targetVersion } },
  });
  if (!targetRow) {
    return NextResponse.json(
      { error: `Không tìm thấy phiên bản v${targetVersion}` },
      { status: 404 },
    );
  }

  const latestRow = await prisma.designVersion.findFirst({
    where: { designId: design.id },
    orderBy: { version: "desc" },
    select: { version: true },
  });
  const nextVersion = Math.max(design.currentVersion, latestRow?.version ?? 1) + 1;
  const printifyPublishFlags = buildPrintifySafePublishFlags(blockPrintifyMockups);

  const result = await prisma.$transaction(async (tx) => {
    const restoredVersion = await tx.designVersion.create({
      data: {
        designId: design.id,
        version: nextVersion,
        storagePath: targetRow.storagePath,
        previewPath: targetRow.previewPath,
        width: targetRow.width,
        height: targetRow.height,
        dpi: targetRow.dpi,
        fileSizeBytes: targetRow.fileSizeBytes,
        mimeType: targetRow.mimeType,
        note: `Rollback về bản v${targetVersion}`,
        createdBy: session.userId,
      },
    });

    await tx.design.update({
      where: { id: design.id },
      data: {
        currentVersion: nextVersion,
        storagePath: targetRow.storagePath,
        previewPath: targetRow.previewPath,
        width: targetRow.width,
        height: targetRow.height,
        dpi: targetRow.dpi,
        fileSizeBytes: targetRow.fileSizeBytes,
        mimeType: targetRow.mimeType,
      },
    });

    let syncedCount = 0;
    if (syncAffectedListings) {
      const affected = await tx.listing.findMany({
        where: {
          tenantId: session.tenantId,
          designId: design.id,
          archivedAt: null,
        },
        select: { id: true },
      });

      for (const listing of affected) {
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
            action: "rollback",
            summary: `Rollback design "${design.name}" về v${targetVersion} (lưu thành v${nextVersion})`,
            note: `Rollback từ Design Library`,
            blockPrintifyMockups,
            designId: design.id,
            designVersion: nextVersion,
            designName: design.name,
            storagePath: targetRow.storagePath,
            previewPath: targetRow.previewPath,
            createdBy: session.userId,
          },
        });
        syncedCount += 1;
      }
    }

    return { restoredVersion, syncedCount };
  });

  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.userId,
    action: "design.rolled_back",
    resourceType: "design",
    resourceId: design.id,
    metadata: {
      targetVersion,
      newVersion: nextVersion,
      syncedCount: result.syncedCount,
      blockPrintifyMockups,
      printifyPublishFlags: { ...printifyPublishFlags },
    },
    ...getRequestInfo(request),
  });

  const storage = getStorage();
  return NextResponse.json({
    version: {
      ...result.restoredVersion,
      previewUrl: result.restoredVersion.previewPath
        ? storage.getPublicUrl(result.restoredVersion.previewPath)
        : null,
      createdAt: result.restoredVersion.createdAt.toISOString(),
    },
    currentVersion: nextVersion,
    syncedListingsCount: result.syncedCount,
    printifyPublishFlags,
  });
}
