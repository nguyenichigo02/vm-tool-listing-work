/**
 * POST /api/stores/:id/variant-cache/refresh
 * Force-refresh the PrintifyVariantCache for this store's blueprint.
 */

import { NextResponse } from "next/server";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { getClientForStore } from "@/lib/printify/account";
import { ensureVariantCostCache } from "@/lib/printify/variant-catalog";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("stores");
  if (response) return response;

  const { id: storeId } = await params;

  const url = new URL(request.url);
  const templateId = url.searchParams.get("templateId");
  const queryBlueprintId = url.searchParams.get("blueprintId");
  const queryPrintProviderId = url.searchParams.get("printProviderId");

  let blueprintId: number;
  let printProviderId: number;

  if (queryBlueprintId && queryPrintProviderId) {
    blueprintId = parseInt(queryBlueprintId, 10);
    printProviderId = parseInt(queryPrintProviderId, 10);
  } else {
    const store = await prisma.store.findFirst({
      where: { id: storeId, tenantId: session.tenantId },
      include: {
        templates: {
          where: templateId ? { id: templateId } : { isDefault: true },
        },
      },
    });

    const template = store?.templates[0] ?? null;
    if (!template) {
      return NextResponse.json(
        { error: "Store template not found" },
        { status: 404 },
      );
    }
    blueprintId = template.printifyBlueprintId;
    printProviderId = template.printifyPrintProviderId;
  }

  try {
    const { client, printifyShopId, externalShopId, tenantId, merchantAccountId } =
      await getClientForStore(storeId);

    const variants = await ensureVariantCostCache({
      client,
      printifyShopId,
      externalShopId,
      tenantId,
      blueprintId,
      printProviderId,
      preferredAccountId: merchantAccountId,
      forceRefresh: true,
    });

    return NextResponse.json({
      success: true,
      variantsCount: variants.length,
      message: "Variant cost cache refreshed successfully",
    });
  } catch (err) {
    console.error(`[variant-cache-refresh] Failed for store ${storeId}:`, err);
    return NextResponse.json(
      {
        error: "Failed to refresh variant cache",
        details: err instanceof Error ? err.message : "Unknown error",
      },
      { status: 500 },
    );
  }
}
