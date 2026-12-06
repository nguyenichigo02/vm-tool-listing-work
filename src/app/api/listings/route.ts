/**
 * GET /api/listings — List all listings for tenant
 */

import { type NextRequest, NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { resolveMaxLinkedDesignVersion } from "@/lib/listings/design-sync";

export async function GET(request: NextRequest) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const searchParams = request.nextUrl.searchParams;
  const status = searchParams.get("status");
  const requestedPage = Number.parseInt(searchParams.get("page") || "1", 10);
  const requestedLimit = Number.parseInt(searchParams.get("limit") || "20", 10);
  const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit =
    Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 20;
  const storeId = searchParams.get("storeId")?.trim();
  const q = searchParams.get("q")?.trim();
  const skip = (page - 1) * limit;

  const where: Record<string, unknown> = {
    tenantId: session.tenantId,
    archivedAt: null,
  };

  if (status && status !== "all") {
    where.status = status;
  }

  if (storeId) {
    where.storeId = storeId;
  }

  if (q) {
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { variants: { some: { sku: { contains: q, mode: "insensitive" } } } },
    ];
  }

  const [listings, total] = await Promise.all([
    prisma.listing.findMany({
      where,
      include: {
        variants: { select: { id: true, colorName: true, colorHex: true } },
        publishJobs: { select: { id: true, stage: true, status: true } },
        wizardDraftDesign: {
          select: { design: { select: { id: true, name: true, currentVersion: true } } },
        },
        wizardDraftDesignPair: {
          select: {
            baseName: true,
            lightDesign: {
              select: { design: { select: { id: true, name: true, currentVersion: true } } },
            },
            darkDesign: {
              select: { design: { select: { id: true, name: true, currentVersion: true } } },
            },
          },
        },
        _count: { select: { revisions: true } },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.listing.count({ where }),
  ]);

  const designIds = Array.from(
    new Set(listings.map((l) => l.designId).filter((id): id is string => Boolean(id))),
  );
  const designs =
    designIds.length > 0
      ? await prisma.design.findMany({
          where: { id: { in: designIds }, tenantId: session.tenantId },
          select: { id: true, name: true, currentVersion: true },
        })
      : [];
  const designMap = new Map(designs.map((d) => [d.id, d]));

  const enriched = listings.map((l) => {
    const linked = l.designId ? designMap.get(l.designId) : undefined;
    const currentDesignVersion = resolveMaxLinkedDesignVersion({
      design: linked,
      wizardDraftDesign: l.wizardDraftDesign,
      wizardDraftDesignPair: l.wizardDraftDesignPair,
    });
    const designName =
      linked?.name ??
      l.wizardDraftDesign?.design?.name ??
      l.wizardDraftDesignPair?.baseName ??
      null;
    return {
      ...l,
      currentDesignVersion,
      designName,
      revisionCount: l._count.revisions,
    };
  });

  return NextResponse.json({ listings: enriched, total, page, limit });
}
