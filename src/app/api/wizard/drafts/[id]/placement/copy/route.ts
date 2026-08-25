import { NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { copyPlacementOnce } from "@/lib/placement/copy-to-variants";
import type { PlacementData, ViewKey } from "@/lib/placement/types";
import { getDraftMutationGuard } from "@/lib/wizard/mutation-guard";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await validateSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const { id: draftId } = await params;
    const guard = await getDraftMutationGuard(draftId, session.tenantId);
    if (guard) return NextResponse.json(guard.body, { status: guard.status });
    const body = await request.json();
    const { fromVariantKey, view, targetVariantKeys } = body as {
      fromVariantKey: string;
      view: ViewKey;
      targetVariantKeys: string[];
    };

    if (!fromVariantKey || !view || !targetVariantKeys || targetVariantKeys.length === 0) {
      return NextResponse.json(
        { error: "fromVariantKey, view, and targetVariantKeys are required" },
        { status: 400 },
      );
    }

    const draft = await db.wizardDraft.findUnique({
      where: { id: draftId },
    });

    if (!draft) {
      return NextResponse.json({ error: "Draft not found" }, { status: 404 });
    }

    let placementData = draft.placementOverride as unknown as PlacementData;
    if (!placementData || placementData.version !== 2) {
      return NextResponse.json(
        { error: "No placement data to copy" },
        { status: 400 },
      );
    }

    // Apply copy
    const newVariants = copyPlacementOnce(
      placementData.variants,
      fromVariantKey,
      view,
      targetVariantKeys,
    );
    
    placementData.variants = newVariants;

    // Save
    await db.wizardDraft.update({
      where: { id: draftId },
      data: {
        placementOverride: placementData as any,
      },
    });

    return NextResponse.json({
      success: true,
      placementData,
    });
  } catch (error) {
    console.error(`POST /api/wizard/drafts/placement/copy error:`, error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
