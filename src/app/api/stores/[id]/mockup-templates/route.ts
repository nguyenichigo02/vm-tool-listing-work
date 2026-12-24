/**
 * GET /api/stores/:id/mockup-templates — List templates for wizard/settings
 * POST /api/stores/:id/mockup-templates — Create template (1:N)
 * PATCH /api/stores/:id/mockup-templates — Update default template placement
 */

import type { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { requireAnyFeature, requireFeature } from "@/lib/auth/guards";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import {
  normalizeMoneyValue,
  normalizePriceBySizeDefault,
} from "@/lib/pricing/template-pricing";
import { enqueueCatalogRefresh } from "@/lib/printify/catalog-queue";
import { enrichColorHex } from "@/lib/printify/color-hex";
import {
  createTemplate,
  loadTemplateDefaultCollections,
  loadTemplateDefaultTags,
  updateTemplatePlacement,
} from "@/lib/stores/store-service";
import {
  getTemplateReadiness,
  getTemplateReadinessLabel,
} from "@/lib/stores/template-readiness";
import {
  normalizeOrganizationCollections,
  normalizeTags,
} from "@/lib/wizard/product-organization";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireAnyFeature(["stores", "wizard", "mockup_library"]);
  if (response) return response;

  const { id: storeId } = await params;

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
    },
  });

  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  // Collect unique blueprint+provider pairs to query cache for real hex
  const bpPairs = new Set<string>();
  for (const t of store.templates) {
    bpPairs.add(`${t.printifyBlueprintId}:${t.printifyPrintProviderId}`);
  }
  const cacheHexMap = new Map<string, string>();
  for (const pair of bpPairs) {
    const [bpId, ppId] = pair.split(":").map(Number);
    const cachedColors = await prisma.printifyVariantCache.findMany({
      where: { blueprintId: bpId, printProviderId: ppId },
      distinct: ["colorName"],
      select: { colorName: true, colorHex: true },
    });
    for (const c of cachedColors) {
      if (c.colorHex) cacheHexMap.set(c.colorName, c.colorHex);
    }
  }
  const defaultTagsByTemplateId = await loadTemplateDefaultTags(
    store.templates.map((template) => template.id),
  );
  const defaultCollectionsByTemplateId = await loadTemplateDefaultCollections(
    store.templates.map((template) => template.id),
  );

  const templates = store.templates.map((template) => {
    const readiness = getTemplateReadiness(template);
    const customMockupCountByColorId = new Map<string, number>();
    for (const item of template.mockupItems) {
      const colorIds = Array.isArray(item.appliesToColorIds) ? item.appliesToColorIds.filter((v): v is string => typeof v === "string") : [];
      if (colorIds.length === 0) {
        for (const entry of template.colors) {
          customMockupCountByColorId.set(entry.color.id, (customMockupCountByColorId.get(entry.color.id) ?? 0) + 1);
        }
      } else {
        for (const colorId of colorIds) {
          customMockupCountByColorId.set(colorId, (customMockupCountByColorId.get(colorId) ?? 0) + 1);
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
        sortOrder: entry.sortOrder,
        customMockupCount: customMockupCountByColorId.get(entry.color.id) ?? 0,
        hasCustomMockup: (customMockupCountByColorId.get(entry.color.id) ?? 0) > 0,
      })),
    };
  });

  return NextResponse.json({ templates });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("stores");
  if (response) return response;

  const { id } = await params;

  // Verify store belongs to tenant
  const store = await prisma.store.findFirst({
    where: { id, tenantId: session.tenantId },
    include: {
      printifyShop: { select: { printifyAccountId: true } },
    },
  });
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const body = await request.json();

  const data = body as {
    name: string;
    printifyBlueprintId: number;
    printifyPrintProviderId: number;
    previewUrl?: string;
    position?: "FRONT" | "BACK" | "SLEEVE";
    defaultPlacement?: Record<string, unknown>;
    colorIds?: string[];
    defaultMockupSource?: "PRINTIFY" | "CUSTOM";
    blueprintTitle?: string;
    printProviderTitle?: string;
    enabledVariantIds?: number[];
    enabledSizes?: string[];
    defaultAspectRatio?: string;
    blueprintImageUrl?: string;
    blueprintBrand?: string;
    basePriceUsd?: number | string | null;
    priceBySizeDefault?: Record<string, unknown> | null;
    defaultTags?: unknown;
    defaultCollections?: unknown;
  };

  if (!data.name || !data.printifyBlueprintId || !data.printifyPrintProviderId) {
    return NextResponse.json(
      { error: "name, printifyBlueprintId, and printifyPrintProviderId required" },
      { status: 400 },
    );
  }

  if (data.basePriceUsd != null && normalizeMoneyValue(data.basePriceUsd) == null) {
    return NextResponse.json(
      { error: "basePriceUsd must be a positive finite number" },
      { status: 400 },
    );
  }
  if (
    data.priceBySizeDefault != null &&
    normalizePriceBySizeDefault(data.priceBySizeDefault) == null
  ) {
    return NextResponse.json(
      { error: "priceBySizeDefault must be { sizeName: positivePrice }" },
      { status: 400 },
    );
  }

  const result = await createTemplate(id, {
    ...data,
    defaultPlacement: data.defaultPlacement as Prisma.InputJsonValue,
    defaultMockupSource: data.defaultMockupSource,
    basePriceUsd: data.basePriceUsd ?? null,
    priceBySizeDefault: data.priceBySizeDefault ?? null,
    defaultTags: normalizeTags(data.defaultTags),
    defaultCollections: normalizeOrganizationCollections(data.defaultCollections),
  });
  await enqueueTemplateCatalogPrewarm({
    tenantId: session.tenantId,
    blueprintId: data.printifyBlueprintId,
    printProviderId: data.printifyPrintProviderId,
    preferredAccountId: store.printifyShop?.printifyAccountId ?? null,
  });
  return NextResponse.json(result);
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("stores");
  if (response) return response;

  const { id } = await params;

  // Verify store belongs to tenant
  const store = await prisma.store.findFirst({
    where: { id, tenantId: session.tenantId },
  });
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  // Find default template
  const defaultTemplate = await prisma.storeMockupTemplate.findFirst({
    where: { storeId: id, isDefault: true },
  });

  if (!defaultTemplate) {
    return NextResponse.json(
      { error: "Template not configured. Set up Blueprint & Provider first." },
      { status: 400 },
    );
  }

  const body = await request.json();
  const { defaultPlacement } = body as {
    defaultPlacement: Record<string, unknown>;
  };

  if (!defaultPlacement) {
    return NextResponse.json(
      { error: "defaultPlacement required" },
      { status: 400 },
    );
  }

  const result = await updateTemplatePlacement(defaultTemplate.id, defaultPlacement as Prisma.InputJsonValue);
  return NextResponse.json(result);
}

async function enqueueTemplateCatalogPrewarm(input: {
  tenantId: string;
  blueprintId: number;
  printProviderId: number;
  preferredAccountId: string | null;
}): Promise<void> {
  await enqueueCatalogRefresh({
    ...input,
    includeOutOfStock: true,
  }).catch((error) => {
    console.warn("[PrintifyCatalog] Failed to enqueue template catalog prewarm:", {
      blueprintId: input.blueprintId,
      printProviderId: input.printProviderId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
