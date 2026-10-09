/**
 * POST /api/listings/:id/force-republish
 * Delete listing record and reset draft so user can publish again.
 */

import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { lockDesignAssetRetention, lockWizardAssetRetention } from "@/lib/assets/retention-lock";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id: listingId } = await params;

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${session.tenantId}), hashtext(${listingId}))`,
    );
    const listing = await tx.listing.findFirst({
      where: { id: listingId, tenantId: session.tenantId },
      select: {
        id: true,
        wizardDraftId: true,
        designId: true,
        wizardDraftDesign: { select: { designId: true } },
        wizardDraftDesignPair: {
          select: {
            lightDesign: { select: { designId: true } },
            darkDesign: { select: { designId: true } },
          },
        },
      },
    });

    if (!listing) {
      return NextResponse.json({ error: "Listing not found" }, { status: 404 });
    }
    if (!listing.wizardDraftId) {
      return NextResponse.json(
        { error: "Listing không liên kết với wizard draft" },
        { status: 400 },
      );
    }

    const [legacyDraft, draftDesigns] = await Promise.all([
      tx.wizardDraft.findUnique({
        where: { id: listing.wizardDraftId },
        select: { designId: true },
      }),
      tx.wizardDraftDesign.findMany({
        where: { draftId: listing.wizardDraftId },
        select: { designId: true },
      }),
    ]);
    const designIds = Array.from(
      new Set(
        [
          listing.designId,
          listing.wizardDraftDesign?.designId,
          listing.wizardDraftDesignPair?.lightDesign.designId,
          listing.wizardDraftDesignPair?.darkDesign.designId,
          legacyDraft?.designId,
          ...draftDesigns.map((draftDesign) => draftDesign.designId),
        ].filter((designId): designId is string => Boolean(designId)),
      ),
    );
    await lockWizardAssetRetention(tx, listing.wizardDraftId);
    const retainedWizard = await tx.wizardDraft.count({
      where: { id: listing.wizardDraftId, assetRetentionState: "RETAINED" },
    });
    if (!retainedWizard)
      return NextResponse.json(
        { error: "Wizard đã được dọn asset; không thể publish lại.", code: "WIZARD_ASSETS_PURGED" },
        { status: 409 },
      );
    await lockDesignAssetRetention(tx, designIds);
    const designs = await tx.design.findMany({
      where: { id: { in: designIds } },
      select: { assetRetentionState: true },
    });
    if (
      designs.length !== designIds.length ||
      designs.some((design) => design.assetRetentionState !== "RETAINED")
    ) {
      return NextResponse.json(
        {
          error: "Design đã được dọn asset; không thể tạo lại listing.",
          code: "DESIGN_ASSETS_PURGED",
        },
        { status: 409 },
      );
    }

    await tx.listing.delete({ where: { id: listingId } });
    await tx.wizardDraft.update({
      where: { id: listing.wizardDraftId },
      data: { status: "READY" },
    });
    return NextResponse.json({ ok: true });
  });
}
