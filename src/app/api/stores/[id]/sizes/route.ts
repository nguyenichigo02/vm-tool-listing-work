/**
 * GET /api/stores/:id/sizes
 * Returns grouped size options with cost data from PrintifyVariantCache.
 * Lazy-loads cache via dummy product strategy if needed.
 */

import { NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { getClientForStore } from "@/lib/printify/account";
import { catalogRefreshPendingResponse } from "@/lib/printify/catalog-http-response";
import { getCatalogVariants } from "@/lib/printify/catalog-service";
import { CatalogUnavailableError } from "@/lib/printify/catalog-types";
import {
  ensureVariantCostCache,
  groupSizes,
} from "@/lib/printify/variant-catalog";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id: storeId } = await params;

  const url = new URL(request.url);
  const templateId = url.searchParams.get("templateId");
  const queryBlueprintId = url.searchParams.get("blueprintId");
  const queryPrintProviderId = url.searchParams.get("printProviderId");

  let blueprintId: number;
  let printProviderId: number;
  let enabledSizes: string[] = [];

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
    enabledSizes = template.enabledSizes;
  }

  try {
    const { client, printifyShopId, externalShopId, tenantId, merchantAccountId } =
      await getClientForStore(storeId);

    // Lazy-load cost cache (creates dummy product if cache is stale/missing)
    const variants = await ensureVariantCostCache({
      client,
      printifyShopId,
      externalShopId,
      tenantId,
      blueprintId,
      printProviderId,
      preferredAccountId: merchantAccountId,
    });

    const sizes = groupSizes(variants);
    const availableSizesByColor = groupAvailableSizesByColor(
      variants.filter((variant) => variant.isAvailable),
    );

    return NextResponse.json({
      sizes,
      enabledSizes,
      availableSizesByColor,
    }, {
      headers: { "Cache-Control": "private, max-age=120" },
    });
  } catch (err) {
    // Fallback: return catalog-based sizes without cost data
    console.error(`[sizes] Cost cache failed for store ${storeId}:`, err);
    if (err instanceof CatalogUnavailableError) {
      return catalogRefreshPendingResponse(err);
    }

    let catalogResponse: Awaited<ReturnType<typeof getCatalogVariants>>;
    try {
      catalogResponse = await getCatalogVariants({
        tenantId: session.tenantId,
        blueprintId,
        printProviderId,
        preferredAccountId: null,
      });
    } catch (catalogError) {
      if (catalogError instanceof CatalogUnavailableError) {
        return catalogRefreshPendingResponse(catalogError);
      }
      throw catalogError;
    }

    // Extract unique sizes from catalog variant titles
    const sizeSet = new Map<string, number>();
    for (const v of catalogResponse.variants) {
      const size = v.options.size ?? "ONE_SIZE";
      sizeSet.set(size, (sizeSet.get(size) ?? 0) + 1);
    }

    const sizes = Array.from(sizeSet.entries()).map(([size, count]) => ({
      size,
      availableColors: count,
      isAvailable: true,
      costCents: 0,
      costDeltaCents: 0,
    }));
    const availableSizesByColor = groupAvailableSizesByColor(
      catalogResponse.variants.map((variant) => ({
        colorName: variant.options.color ?? "Unknown",
        size: variant.options.size ?? "ONE_SIZE",
      })),
    );

    return NextResponse.json({
      sizes,
      enabledSizes,
      availableSizesByColor,
      pricing: "unavailable",
      warning:
        "Không lấy được giá Printify. Variants vẫn dùng được, nhưng size delta sẽ = $0.",
    }, {
      headers: { "Cache-Control": "private, max-age=120" },
    });
  }
}

function groupAvailableSizesByColor(
  variants: Array<{ colorName: string; size: string }>,
): Record<string, string[]> {
  const sizesByColor = new Map<string, Set<string>>();
  for (const variant of variants) {
    const sizes = sizesByColor.get(variant.colorName) ?? new Set<string>();
    sizes.add(variant.size);
    sizesByColor.set(variant.colorName, sizes);
  }
  return Object.fromEntries(
    [...sizesByColor.entries()].map(([colorName, sizes]) => [colorName, [...sizes]]),
  );
}
