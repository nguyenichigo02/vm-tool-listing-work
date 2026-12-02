/**
 * POST /api/listings/[id]/update-design
 * Supports:
 * - mode: "sync_latest"  -> Sync outdated listing to linked design's latest version (same design)
 * - mode: "swap_design"  -> Swap listing to another design in the same store's Design Library
 * Always builds Printify-safe publish flags (`images: false` when blockPrintifyMockups = true).
 */

import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { buildPrintifySafePublishFlags } from "@/lib/listings/design-sync";

const UpdateListingDesignSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("sync_latest"),
    note: z.string().max(500).optional(),
    blockPrintifyMockups: z.boolean().optional().default(true),
  }),
  z.object({
    mode: z.literal("swap_design"),
    targetDesignId: z.string().min(1),
    newTitle: z.string().trim().min(1).max(255).optional(),
    note: z.string().max(500).optional(),
    blockPrintifyMockups: z.boolean().optional().default(true),
  }),
]);

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("listings");
  if (response) return response;

  const { id } = await params;
  const parsed = UpdateListingDesignSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu cập nhật design không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const listing = await prisma.listing.findFirst({
    where: { id, tenantId: session.tenantId, archivedAt: null },
  });
  if (!listing) {
    return NextResponse.json({ error: "Không tìm thấy listing" }, { status: 404 });
  }

  const data = parsed.data;
  const blockPrintifyMockups = data.blockPrintifyMockups;
  const printifyPublishFlags = buildPrintifySafePublishFlags(blockPrintifyMockups);

  if (data.mode === "sync_latest") {
    if (!listing.designId) {
      return NextResponse.json(
        { error: "Listing chưa gắn với design nào để đồng bộ" },
        { status: 400 },
      );
    }

    const design = await prisma.design.findFirst({
      where: { id: listing.designId, tenantId: session.tenantId, status: "ACTIVE" },
    });
    if (!design) {
      return NextResponse.json({ error: "Không tìm thấy design gốc" }, { status: 404 });
    }

    const revision = await prisma.$transaction(async (tx) => {
      await tx.listing.update({
        where: { id: listing.id },
        data: {
          appliedDesignVersion: design.currentVersion,
          blockPrintifyMockups,
        },
      });

      return tx.listingRevision.create({
        data: {
          tenantId: session.tenantId,
          listingId: listing.id,
          action: "file_update",
          summary: `Đồng bộ design "${design.name}" từ v${listing.appliedDesignVersion} → v${design.currentVersion}`,
          note: data.note?.trim() || null,
          blockPrintifyMockups,
          designId: design.id,
          designVersion: design.currentVersion,
          designName: design.name,
          storagePath: design.storagePath,
          previewPath: design.previewPath,
          createdBy: session.userId,
        },
      });
    });

    await logAudit({
      tenantId: session.tenantId,
      actorUserId: session.userId,
      action: "listing.design_synced",
      resourceType: "listing",
      resourceId: listing.id,
      metadata: {
        designId: design.id,
        fromVersion: listing.appliedDesignVersion,
        toVersion: design.currentVersion,
        blockPrintifyMockups,
        printifyPublishFlags: { ...printifyPublishFlags },
      },
      ...getRequestInfo(request),
    });

    return NextResponse.json({
      listingId: listing.id,
      designId: design.id,
      appliedDesignVersion: design.currentVersion,
      blockPrintifyMockups,
      printifyPublishFlags,
      revision: { ...revision, createdAt: revision.createdAt.toISOString() },
    });
  }

  // mode === "swap_design"
  const targetDesign = await prisma.design.findFirst({
    where: {
      id: data.targetDesignId,
      tenantId: session.tenantId,
      status: "ACTIVE",
      ...(listing.storeId ? { storeId: listing.storeId } : {}),
    },
  });
  if (!targetDesign) {
    return NextResponse.json(
      { error: "Không tìm thấy design đích trong cùng store" },
      { status: 404 },
    );
  }

  const nextTitle = data.newTitle || listing.title;

  const revision = await prisma.$transaction(async (tx) => {
    await tx.listing.update({
      where: { id: listing.id },
      data: {
        designId: targetDesign.id,
        appliedDesignVersion: targetDesign.currentVersion,
        title: nextTitle,
        blockPrintifyMockups,
      },
    });

    return tx.listingRevision.create({
      data: {
        tenantId: session.tenantId,
        listingId: listing.id,
        action: "design_swap",
        summary: `Đổi sang design "${targetDesign.name}" (v${targetDesign.currentVersion})`,
        note: data.note?.trim() || null,
        blockPrintifyMockups,
        designId: targetDesign.id,
        designVersion: targetDesign.currentVersion,
        designName: targetDesign.name,
        storagePath: targetDesign.storagePath,
        previewPath: targetDesign.previewPath,
        createdBy: session.userId,
      },
    });
  });

  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.userId,
    action: "listing.design_swapped",
    resourceType: "listing",
    resourceId: listing.id,
    metadata: {
      previousDesignId: listing.designId,
      targetDesignId: targetDesign.id,
      targetDesignVersion: targetDesign.currentVersion,
      titleChanged: nextTitle !== listing.title,
      blockPrintifyMockups,
      printifyPublishFlags: { ...printifyPublishFlags },
    },
    ...getRequestInfo(request),
  });

  return NextResponse.json({
    listingId: listing.id,
    designId: targetDesign.id,
    appliedDesignVersion: targetDesign.currentVersion,
    title: nextTitle,
    blockPrintifyMockups,
    printifyPublishFlags,
    revision: { ...revision, createdAt: revision.createdAt.toISOString() },
  });
}
