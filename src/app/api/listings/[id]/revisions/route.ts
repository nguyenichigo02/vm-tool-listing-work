/**
 * GET /api/listings/[id]/revisions — Fetch listing revision history + linked design info
 * and available store designs (for Swap Design mode).
 */

import { type NextRequest, NextResponse } from "next/server";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("listings");
  if (response) return response;

  const { id } = await params;
  const listing = await prisma.listing.findFirst({
    where: { id, tenantId: session.tenantId, archivedAt: null },
    select: {
      id: true,
      title: true,
      status: true,
      storeId: true,
      designId: true,
      appliedDesignVersion: true,
      blockPrintifyMockups: true,
      shopifyProductId: true,
      printifyProductId: true,
      createdAt: true,
      wizardDraftDesign: {
        select: {
          design: {
            select: {
              id: true,
              name: true,
              currentVersion: true,
              previewPath: true,
              width: true,
              height: true,
            },
          },
        },
      },
      wizardDraftDesignPair: {
        select: {
          lightDesign: {
            select: {
              design: {
                select: {
                  id: true,
                  name: true,
                  currentVersion: true,
                  previewPath: true,
                  width: true,
                  height: true,
                },
              },
            },
          },
          darkDesign: {
            select: {
              design: {
                select: {
                  id: true,
                  name: true,
                  currentVersion: true,
                  previewPath: true,
                  width: true,
                  height: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!listing) {
    return NextResponse.json({ error: "Không tìm thấy listing" }, { status: 404 });
  }

  const [revisions, directDesign, storeDesigns] = await Promise.all([
    prisma.listingRevision.findMany({
      where: { listingId: listing.id, tenantId: session.tenantId },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
    listing.designId
      ? prisma.design.findFirst({
          where: { id: listing.designId, tenantId: session.tenantId },
          select: {
            id: true,
            name: true,
            currentVersion: true,
            previewPath: true,
            width: true,
            height: true,
          },
        })
      : Promise.resolve(null),
    prisma.design.findMany({
      where: {
        tenantId: session.tenantId,
        status: "ACTIVE",
        assetRetentionState: "RETAINED",
        ...(listing.storeId ? { storeId: listing.storeId } : {}),
      },
      select: {
        id: true,
        name: true,
        currentVersion: true,
        previewPath: true,
        width: true,
        height: true,
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  ]);

  const currentDesign =
    listing.wizardDraftDesignPair?.lightDesign?.design ??
    directDesign ??
    listing.wizardDraftDesign?.design ??
    null;
  const darkDesignRaw = listing.wizardDraftDesignPair?.darkDesign?.design ?? null;
  const darkDesign =
    darkDesignRaw && darkDesignRaw.id !== currentDesign?.id ? darkDesignRaw : null;

  const storage = getStorage();

  return NextResponse.json({
    listing: {
      id: listing.id,
      title: listing.title,
      status: listing.status,
      storeId: listing.storeId,
      designId: listing.designId,
      appliedDesignVersion: listing.appliedDesignVersion,
      blockPrintifyMockups: listing.blockPrintifyMockups,
      shopifyProductId: listing.shopifyProductId,
      printifyProductId: listing.printifyProductId,
      createdAt: listing.createdAt.toISOString(),
    },
    currentDesign: currentDesign
      ? {
          ...currentDesign,
          previewUrl: currentDesign.previewPath
            ? storage.getPublicUrl(currentDesign.previewPath)
            : null,
        }
      : null,
    darkDesign: darkDesign
      ? {
          ...darkDesign,
          previewUrl: darkDesign.previewPath
            ? storage.getPublicUrl(darkDesign.previewPath)
            : null,
        }
      : null,
    revisions: revisions.map((r) => ({
      ...r,
      previewUrl: r.previewPath ? storage.getPublicUrl(r.previewPath) : null,
      createdAt: r.createdAt.toISOString(),
    })),
    storeDesigns: storeDesigns.map((d) => ({
      ...d,
      previewUrl: d.previewPath ? storage.getPublicUrl(d.previewPath) : null,
    })),
  });
}
