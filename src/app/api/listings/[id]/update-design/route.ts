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
import {
  buildPrintifySafePublishFlags,
  resolveMaxLinkedDesignVersion,
} from "@/lib/listings/design-sync";
import { executeListingDesignSync } from "@/lib/listings/sync-executor";

const UpdateListingDesignSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("sync_latest"),
    note: z.string().max(500).optional(),
    blockPrintifyMockups: z.boolean().optional().default(true),
  }),
  z.object({
    mode: z.literal("swap_design"),
    targetDesignId: z.string().min(1),
    targetDarkDesignId: z.string().min(1).nullable().optional(),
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
    include: {
      wizardDraftDesign: {
        include: {
          design: true,
        },
      },
      wizardDraftDesignPair: {
        include: {
          lightDesign: { include: { design: true } },
          darkDesign: { include: { design: true } },
        },
      },
    },
  });
  if (!listing) {
    return NextResponse.json({ error: "Không tìm thấy listing" }, { status: 404 });
  }

  const data = parsed.data;
  const blockPrintifyMockups = data.blockPrintifyMockups;
  const printifyPublishFlags = buildPrintifySafePublishFlags(blockPrintifyMockups);

  if (data.mode === "sync_latest") {
    const directDesign = listing.designId
      ? await prisma.design.findFirst({
          where: { id: listing.designId, tenantId: session.tenantId, status: "ACTIVE" },
        })
      : null;

    const primaryDesign =
      directDesign ??
      listing.wizardDraftDesign?.design ??
      listing.wizardDraftDesignPair?.lightDesign.design ??
      listing.wizardDraftDesignPair?.darkDesign.design ??
      null;

    if (!primaryDesign) {
      return NextResponse.json(
        { error: "Listing chưa gắn với design nào để đồng bộ" },
        { status: 400 },
      );
    }

    const targetVersion =
      resolveMaxLinkedDesignVersion({
        design: directDesign,
        wizardDraftDesign: listing.wizardDraftDesign,
        wizardDraftDesignPair: listing.wizardDraftDesignPair,
      }) ?? primaryDesign.currentVersion;

    const revision = await prisma.$transaction(async (tx) => {
      await tx.listing.update({
        where: { id: listing.id },
        data: {
          appliedDesignVersion: targetVersion,
          blockPrintifyMockups,
        },
      });

      return tx.listingRevision.create({
        data: {
          tenantId: session.tenantId,
          listingId: listing.id,
          action: "file_update",
          summary: `Đồng bộ design "${primaryDesign.name}" từ v${listing.appliedDesignVersion} → v${targetVersion}`,
          note: data.note?.trim() || null,
          blockPrintifyMockups,
          designId: primaryDesign.id,
          designVersion: targetVersion,
          designName: primaryDesign.name,
          storagePath: primaryDesign.storagePath,
          previewPath: primaryDesign.previewPath,
          createdBy: session.id,
        },
      });
    });

    const syncResult = await executeListingDesignSync({
      tenantId: session.tenantId,
      listingId: listing.id,
      blockPrintifyMockups,
    });

    await logAudit({
      tenantId: session.tenantId,
      actorUserId: session.id,
      action: "listing.design_synced",
      resourceType: "listing",
      resourceId: listing.id,
      metadata: {
        designId: primaryDesign.id,
        fromVersion: listing.appliedDesignVersion,
        toVersion: targetVersion,
        blockPrintifyMockups,
        printifyPublishFlags: { ...printifyPublishFlags },
        shopifySynced: syncResult.shopify.synced,
        shopifyError: syncResult.shopify.error ?? null,
        printifySynced: syncResult.printify.synced,
        printifyError: syncResult.printify.error ?? null,
      },
      ...getRequestInfo(request),
    });

    return NextResponse.json({
      listingId: listing.id,
      designId: primaryDesign.id,
      appliedDesignVersion: targetVersion,
      blockPrintifyMockups,
      printifyPublishFlags,
      syncResult,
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

  const targetDarkDesign = data.targetDarkDesignId
    ? await prisma.design.findFirst({
        where: {
          id: data.targetDarkDesignId,
          tenantId: session.tenantId,
          status: "ACTIVE",
          ...(listing.storeId ? { storeId: listing.storeId } : {}),
        },
      })
    : null;

  const nextTitle = data.newTitle || listing.title;
  const effectiveVersion = Math.max(
    targetDesign.currentVersion,
    targetDarkDesign?.currentVersion ?? 0,
  );

  const revision = await prisma.$transaction(async (tx) => {
    await tx.listing.update({
      where: { id: listing.id },
      data: {
        designId: targetDesign.id,
        appliedDesignVersion: effectiveVersion,
        title: nextTitle,
        blockPrintifyMockups,
      },
    });

    if (listing.wizardDraftDesignPair) {
      await tx.wizardDraftDesign.update({
        where: { id: listing.wizardDraftDesignPair.lightDesign.id },
        data: { designId: targetDesign.id },
      });
      if (targetDarkDesign) {
        await tx.wizardDraftDesign.update({
          where: { id: listing.wizardDraftDesignPair.darkDesign.id },
          data: { designId: targetDarkDesign.id },
        });
      }
    } else if (listing.wizardDraftDesign) {
      await tx.wizardDraftDesign.update({
        where: { id: listing.wizardDraftDesign.id },
        data: { designId: targetDesign.id },
      });
    }

    return tx.listingRevision.create({
      data: {
        tenantId: session.tenantId,
        listingId: listing.id,
        action: "design_swap",
        summary: targetDarkDesign
          ? `Đổi cặp design sang "${targetDesign.name}" + "${targetDarkDesign.name}"`
          : `Đổi sang design "${targetDesign.name}" (v${targetDesign.currentVersion})`,
        note: data.note?.trim() || null,
        blockPrintifyMockups,
        designId: targetDesign.id,
        designVersion: effectiveVersion,
        designName: targetDesign.name,
        storagePath: targetDesign.storagePath,
        previewPath: targetDesign.previewPath,
        createdBy: session.id,
      },
    });
  });

  const syncResult = await executeListingDesignSync({
    tenantId: session.tenantId,
    listingId: listing.id,
    blockPrintifyMockups,
    overrideDesign: {
      id: targetDesign.id,
      storagePath: targetDesign.storagePath,
      originalFilename: targetDesign.originalFilename,
    },
    overrideDarkDesign: targetDarkDesign
      ? {
          id: targetDarkDesign.id,
          storagePath: targetDarkDesign.storagePath,
          originalFilename: targetDarkDesign.originalFilename,
        }
      : null,
  });

  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.id,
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
      shopifySynced: syncResult.shopify.synced,
      printifySynced: syncResult.printify.synced,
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
    syncResult,
    revision: { ...revision, createdAt: revision.createdAt.toISOString() },
  });
}
