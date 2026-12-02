/**
 * POST /api/listings/[id]/rollback — Restore a listing to a previous ListingRevision snapshot
 * (always enforces Printify mockup blocker `images: false` by default).
 */

import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { buildPrintifySafePublishFlags } from "@/lib/listings/design-sync";

const ListingRollbackSchema = z.object({
  revisionId: z.string().min(1),
  blockPrintifyMockups: z.boolean().optional().default(true),
});

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("listings");
  if (response) return response;

  const { id } = await params;
  const parsed = ListingRollbackSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Thiếu revisionId hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { revisionId, blockPrintifyMockups } = parsed.data;

  const listing = await prisma.listing.findFirst({
    where: { id, tenantId: session.tenantId, archivedAt: null },
  });
  if (!listing) {
    return NextResponse.json({ error: "Không tìm thấy listing" }, { status: 404 });
  }

  const targetRevision = await prisma.listingRevision.findFirst({
    where: { id: revisionId, listingId: listing.id, tenantId: session.tenantId },
  });
  if (!targetRevision) {
    return NextResponse.json({ error: "Không tìm thấy bản ghi lịch sử cần rollback" }, { status: 404 });
  }

  const printifyPublishFlags = buildPrintifySafePublishFlags(blockPrintifyMockups);

  const newRevision = await prisma.$transaction(async (tx) => {
    await tx.listing.update({
      where: { id: listing.id },
      data: {
        designId: targetRevision.designId ?? listing.designId,
        appliedDesignVersion: targetRevision.designVersion ?? listing.appliedDesignVersion,
        blockPrintifyMockups,
      },
    });

    return tx.listingRevision.create({
      data: {
        tenantId: session.tenantId,
        listingId: listing.id,
        action: "rollback",
        summary: `Rollback về "${targetRevision.designName || "bản trước"}"${targetRevision.designVersion ? ` (v${targetRevision.designVersion})` : ""}`,
        note: `Khôi phục từ revision ${targetRevision.id}`,
        blockPrintifyMockups,
        designId: targetRevision.designId,
        designVersion: targetRevision.designVersion,
        designName: targetRevision.designName,
        storagePath: targetRevision.storagePath,
        previewPath: targetRevision.previewPath,
        placementSnapshot: targetRevision.placementSnapshot ?? undefined,
        createdBy: session.userId,
      },
    });
  });

  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.userId,
    action: "listing.rolled_back",
    resourceType: "listing",
    resourceId: listing.id,
    metadata: {
      restoredRevisionId: targetRevision.id,
      designId: targetRevision.designId,
      designVersion: targetRevision.designVersion,
      blockPrintifyMockups,
      printifyPublishFlags: { ...printifyPublishFlags },
    },
    ...getRequestInfo(request),
  });

  return NextResponse.json({
    listingId: listing.id,
    designId: targetRevision.designId ?? listing.designId,
    appliedDesignVersion: targetRevision.designVersion ?? listing.appliedDesignVersion,
    blockPrintifyMockups,
    printifyPublishFlags,
    revision: { ...newRevision, createdAt: newRevision.createdAt.toISOString() },
  });
}
