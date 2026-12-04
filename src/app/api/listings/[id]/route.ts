/**
 * GET    /api/listings/:id — Detail
 * DELETE /api/listings/:id — Soft-delete (archived_at)
 */

import { NextResponse } from "next/server";
import { requireFeature } from "@/lib/auth/guards";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("listings");
  if (response) return response;

  const { id } = await params;

  const listing = await prisma.listing.findFirst({
    where: { id, tenantId: session.tenantId },
    include: {
      variants: true,
      publishJobs: { orderBy: { createdAt: "asc" } },
    },
  });

  if (!listing) {
    return NextResponse.json({ error: "Listing not found" }, { status: 404 });
  }

  return NextResponse.json({
    ...listing,
    descriptionHtml: formatDescriptionHtml(listing.descriptionHtml),
  });
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("listings");
  if (response) return response;

  const { id } = await params;

  const listing = await prisma.listing.findFirst({
    where: { id, tenantId: session.tenantId },
  });

  if (!listing) {
    return NextResponse.json({ error: "Listing not found" }, { status: 404 });
  }

  // Soft delete
  await prisma.listing.update({
    where: { id },
    data: { archivedAt: new Date() },
  });

  return NextResponse.json({ ok: true });
}
