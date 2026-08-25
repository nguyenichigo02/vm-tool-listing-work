/**
 * GET /api/stores/:id/wizard-config — Wizard configuration endpoint
 *
 * Combines templates + store-level colors into a single response, eliminating
 * the sequential waterfall of 2 API calls on step-3 page load. Sizes come
 * from the template's `enabledSizes` string array (cost data still fetched
 * lazily via /api/stores/:id/sizes when needed — that route calls Printify
 * cache which can't be inlined here).
 *
 * Next.js best practices:
 * - Route Handler (not Server Action) — client component needs a GET endpoint
 * - async params pattern per Next.js 15+
 * - Node.js runtime — needs Prisma
 */

import { NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
import {
  loadColorGroupOverrideMap,
  resolveEffectiveColorGroupValue,
} from "@/lib/designs/color-group-overrides";
import { prisma } from "@/lib/db";
import { enrichColorHex } from "@/lib/printify/color-hex";
import {
  loadTemplateDefaultCollections,
  loadTemplateDefaultTags,
} from "@/lib/stores/store-service";
import { getTemplateReadiness, getTemplateReadinessLabel } from "@/lib/stores/template-readiness";

export const runtime = "nodejs";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id: storeId } = await params;

  // Single query: store + templates (with colors) + store colors
  const store = await prisma.store.findFirst({
    where: { id: storeId, tenantId: session.tenantId },
    include: {
      templates: {
        orderBy: { sortOrder: "asc" },
        include: {
          colors: {
            orderBy: { sortOrder: "asc" },
            include: { color: true },
          },
          mockupItems: {
            where: { archivedAt: null },
            include: { mockup: true },
          },
        },
      },
      colors: {
        where: { enabled: true },
        orderBy: { sortOrder: "asc" },
      },
    },
  });

  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  // Build hex lookup in parallel — one query per unique blueprint+provider pair
  const bpPairs = new Set<string>();
  for (const t of store.templates) {
    bpPairs.add(`${t.printifyBlueprintId}:${t.printifyPrintProviderId}`);
  }
  const cacheHexMap = new Map<string, string>();
  await Promise.all(
    Array.from(bpPairs).map(async (pair) => {
      const [bpId, ppId] = pair.split(":").map(Number);
      const cachedColors = await prisma.printifyVariantCache.findMany({
        where: { blueprintId: bpId, printProviderId: ppId },
        distinct: ["colorName"],
        select: { colorName: true, colorHex: true },
      });
      for (const c of cachedColors) {
        if (c.colorHex) cacheHexMap.set(c.colorName, c.colorHex);
      }
    }),
  );
  const [defaultTagsByTemplateId, defaultCollectionsByTemplateId, globalColorGroupOverrides] =
    await Promise.all([
      loadTemplateDefaultTags(store.templates.map((template) => template.id)),
      loadTemplateDefaultCollections(store.templates.map((template) => template.id)),
      loadColorGroupOverrideMap(session.tenantId),
    ]);

  // Shape templates
  const templates = store.templates.map((template) => {
    const readiness = getTemplateReadiness(template);
    const customMockupCountByColorId = new Map<string, number>();
    for (const item of template.mockupItems) {
      const colorIds = Array.isArray(item.appliesToColorIds)
        ? item.appliesToColorIds.filter((v): v is string => typeof v === "string")
        : [];
      if (colorIds.length === 0) {
        for (const entry of template.colors) {
          customMockupCountByColorId.set(
            entry.color.id,
            (customMockupCountByColorId.get(entry.color.id) ?? 0) + 1,
          );
        }
      } else {
        for (const colorId of colorIds) {
          customMockupCountByColorId.set(
            colorId,
            (customMockupCountByColorId.get(colorId) ?? 0) + 1,
          );
        }
      }
    }

    return {
      id: template.id,
      name: template.name,
      isDefault: template.isDefault,
      sortOrder: template.sortOrder,
      printifyBlueprintId: template.printifyBlueprintId,
      printifyPrintProviderId: template.printifyPrintProviderId,
      blueprintTitle: template.blueprintTitle,
      printProviderTitle: template.printProviderTitle,
      defaultMockupSource: template.defaultMockupSource,
      basePriceUsd: template.basePriceUsd ? Number(template.basePriceUsd) : null,
      priceBySizeDefault: template.priceBySizeDefault ?? null,
      defaultTags: defaultTagsByTemplateId.get(template.id) ?? [],
      defaultCollections: defaultCollectionsByTemplateId.get(template.id) ?? [],

      enabledVariantIds: template.enabledVariantIds,
      enabledSizes: template.enabledSizes,
      // Per-color size map; null means use enabledSizes as global fallback
      enabledSizesByColor: (template.enabledSizesByColor ?? null) as Record<
        string,
        string[]
      > | null,
      defaultPlacement: template.defaultPlacement,
      readiness: {
        ready: readiness.ready,
        missing: readiness.missing,
        label: getTemplateReadinessLabel(template),
      },
      colors: template.colors.map((entry) => ({
        id: entry.color.id,
        name: entry.color.name,
        hex: cacheHexMap.get(entry.color.name) || enrichColorHex(entry.color.name, entry.color.hex),
        enabled: entry.color.enabled,
        colorGroup: resolveEffectiveColorGroupValue({
          colorName: entry.color.name,
          storeColorGroup: entry.color.colorGroup,
          globalOverrides: globalColorGroupOverrides,
        }),
        sortOrder: entry.sortOrder,
        customMockupCount: customMockupCountByColorId.get(entry.color.id) ?? 0,
        hasCustomMockup: (customMockupCountByColorId.get(entry.color.id) ?? 0) > 0,
      })),
    };
  });

  // Shape store-level colors (used as a fallback color list)
  const colors = store.colors.map((c) => ({
    id: c.id,
    name: c.name,
    hex: enrichColorHex(c.name, c.hex),
    enabled: c.enabled,
    colorGroup: resolveEffectiveColorGroupValue({
      colorName: c.name,
      storeColorGroup: c.colorGroup,
      globalOverrides: globalColorGroupOverrides,
    }),
    sortOrder: c.sortOrder,
  }));

  return NextResponse.json(
    { templates, colors },
    {
      headers: { "Cache-Control": "private, max-age=30" },
    },
  );
}
