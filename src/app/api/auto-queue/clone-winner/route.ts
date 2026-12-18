import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import { evaluatePreflightGates } from "@/lib/auto-queue/preflight";
import {
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
  getTemplateWizardDefaults,
} from "@/lib/auto-queue/service";
import {
  adaptDescriptionHtmlForCatalog,
  adaptTitleForCatalog,
  fetchShopifyProductSeo,
} from "@/lib/auto-queue/shopify-catalog";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";

const cloneWinnerSchema = z.object({
  sourceListingId: z.string().min(1).optional(),
  shopifyProductId: z.string().min(1).optional(),
  storeId: z.string().min(1).optional(),
  designId: z.string().min(1).optional(),
  darkDesignId: z.string().min(1).nullable().optional(),
  sourceTitle: z.string().min(1).max(300).optional(),
  targetTemplateIds: z.array(z.string().min(1)).min(1).max(10),
  colorsByTemplateId: z.record(z.string(), z.array(z.string().min(1)).min(1)).optional(),
});

export async function POST(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => null);
  const parsed = cloneWinnerSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { sourceListingId, targetTemplateIds, colorsByTemplateId } = parsed.data;
  const isRealListingId = Boolean(sourceListingId && !sourceListingId.startsWith("shopify:"));

  let storeId: string | null = parsed.data.storeId ?? null;
  let resolvedDesignId: string | null = parsed.data.designId ?? null;
  let resolvedDarkDesignId: string | null = parsed.data.darkDesignId ?? null;
  let resolvedShopifyProductId: string | null =
    parsed.data.shopifyProductId ??
    (sourceListingId?.startsWith("shopify:") ? sourceListingId.slice("shopify:".length) : null);
  let sourceTitle = parsed.data.sourceTitle ?? "";
  let sourceDescriptionHtml = "";
  let sourceTags: string[] = [];
  let sourceCollections: string[] = [];
  let sourcePriceUsd = 32.99;
  let sourceColorNames: string[] = [];
  let sourceKeySuffix = "";

  if (isRealListingId && sourceListingId) {
    const source = await prisma.listing.findFirst({
      where: {
        id: sourceListingId,
        tenantId: session.tenantId,
        archivedAt: null,
      },
      include: {
        variants: { select: { colorName: true } },
        wizardDraftDesign: { select: { designId: true } },
        wizardDraftDesignPair: {
          select: {
            lightDesign: { select: { designId: true } },
            darkDesign: { select: { designId: true } },
          },
        },
      },
    });

    if (source) {
      storeId = source.storeId ?? storeId;
      // Prefer explicitly supplied active designId / darkDesignId (e.g. after deleting & re-uploading)
      // and only fall back to the legacy Listing's linked design IDs when none were provided.
      if (!resolvedDesignId) {
        resolvedDesignId =
          source.designId ??
          source.wizardDraftDesign?.designId ??
          source.wizardDraftDesignPair?.lightDesign?.designId ??
          source.wizardDraftDesignPair?.darkDesign?.designId ??
          null;
      }
      if (!resolvedDarkDesignId) {
        const legacyDarkId = source.wizardDraftDesignPair?.darkDesign?.designId ?? null;
        if (legacyDarkId && legacyDarkId !== resolvedDesignId) {
          resolvedDarkDesignId = legacyDarkId;
        }
      }
      sourceTitle = source.title;
      sourceDescriptionHtml = source.descriptionHtml;
      sourceTags = source.tags;
      sourceCollections = source.organizationCollections;
      sourcePriceUsd = source.priceUsd;
      sourceColorNames = [...new Set(source.variants.map((v) => v.colorName))];
      sourceKeySuffix = source.id.slice(-6);
      if (source.shopifyProductId && !resolvedShopifyProductId) {
        resolvedShopifyProductId = source.shopifyProductId;
      }
    }
  }

  if (!storeId || !resolvedDesignId) {
    return NextResponse.json(
      { error: "Không tìm thấy store hoặc file design gốc trong thư viện tool để clone." },
      { status: 404 },
    );
  }

  const [design, darkDesignRecord, store] = await Promise.all([
    prisma.design.findFirst({
      where: { id: resolvedDesignId, tenantId: session.tenantId, status: "ACTIVE", deletedAt: null },
      select: { id: true, name: true, dpi: true },
    }),
    resolvedDarkDesignId
      ? prisma.design.findFirst({
          where: {
            id: resolvedDarkDesignId,
            tenantId: session.tenantId,
            status: "ACTIVE",
            deletedAt: null,
          },
          select: { id: true },
        })
      : Promise.resolve(null),
    prisma.store.findFirst({
      where: { id: storeId, tenantId: session.tenantId, deletedAt: null },
      select: { id: true, defaultPriceUsd: true },
    }),
  ]);
  resolvedDarkDesignId = darkDesignRecord?.id ?? null;
  if (!design || !store) {
    return NextResponse.json(
      { error: "Không tìm thấy sẵn file design trong thư viện tool — vui lòng upload đúng design để tiếp tục." },
      { status: 404 },
    );
  }

  if (!sourceTitle) sourceTitle = design.name;
  if (!sourceKeySuffix) sourceKeySuffix = design.id.slice(-6);
  if (!sourceDescriptionHtml && resolvedShopifyProductId) {
    const shopifySeo = await fetchShopifyProductSeo(storeId, resolvedShopifyProductId);
    if (shopifySeo) {
      if (shopifySeo.descriptionHtml.trim()) {
        sourceDescriptionHtml = shopifySeo.descriptionHtml;
      }
      if (!parsed.data.sourceTitle && shopifySeo.title.trim()) {
        sourceTitle = shopifySeo.title;
      }
      if (sourceTags.length === 0 && shopifySeo.tags.length > 0) {
        sourceTags = shopifySeo.tags;
      }
    }
  }
  if (!sourceDescriptionHtml) {
    sourceDescriptionHtml = formatDescriptionHtml(
      `<p>Original <strong>${sourceTitle}</strong> graphic artwork printed on soft unisex cotton apparel.</p>`,
    );
  }

  const [config, templates] = await Promise.all([
    getOrCreateAutoQueueConfig(session.tenantId, storeId),
    prisma.storeMockupTemplate.findMany({
      where: { id: { in: targetTemplateIds }, storeId },
      select: { id: true, name: true, blueprintTitle: true, enabledSizes: true },
    }),
  ]);

  const hasDarkPair = Boolean(resolvedDarkDesignId);
  const createdIds: string[] = [];

  for (const tpl of templates) {
    const sheetRowKey = `WIN-${sourceKeySuffix}-${tpl.id.slice(-6)}`.toUpperCase();
    const exists = await prisma.autoQueueItem.findUnique({
      where: {
        tenantId_storeId_sheetRowKey: {
          tenantId: session.tenantId,
          storeId,
          sheetRowKey,
        },
      },
      select: { id: true },
    });
    if (exists) continue;

    const [{ colors: tplStoreColors, toneMap }, tplDefaults] = await Promise.all([
      getStoreColorToneMap(storeId, session.tenantId, tpl.id),
      getTemplateWizardDefaults(storeId, tpl.id),
    ]);

    const maxColors = tplDefaults.maxColors;
    const targetTemplateColors =
      tplDefaults.templateColorNames.length > 0
        ? tplDefaults.templateColorNames
        : tplStoreColors.slice(0, maxColors).map((c) => c.name);

    // Use user-picked colors if provided; otherwise select all configured colors of the target catalog
    const userPickedColors = colorsByTemplateId?.[tpl.id];
    const colors =
      userPickedColors && userPickedColors.length > 0
        ? [...new Set(userPickedColors)].slice(0, maxColors)
        : targetTemplateColors.slice(0, maxColors);

    const adaptedTitle = adaptTitleForCatalog(sourceTitle, tpl.name);
    const adaptedDescriptionHtml = adaptDescriptionHtmlForCatalog(sourceDescriptionHtml, tpl.name);
    const retailPriceUsd =
      tplDefaults.basePriceUsd ?? (sourcePriceUsd || Number(store.defaultPriceUsd) || 32.99);
    const costPriceUsd = tplDefaults.estimatedCostUsd;
    const tags = tplDefaults.defaultTags.length > 0 ? tplDefaults.defaultTags : sourceTags;
    const collections =
      tplDefaults.defaultCollections.length > 0
        ? tplDefaults.defaultCollections
        : sourceCollections;

    const preflight = evaluatePreflightGates({
      title: adaptedTitle,
      dpi: design.dpi,
      minDpi: config.minDpi,
      selectedColors: colors,
      colorToneMap: toneMap,
      hasDarkPair,
      trademarkBlacklist: config.trademarkBlacklist,
      retailPriceUsd,
      costPriceUsd,
      minMarginUsd: Number(config.minMarginUsd),
      autoTrimmed: config.autoTrimWhitespace,
      blockPrintifyMockups: true,
    });

    const created = await prisma.autoQueueItem.create({
      data: {
        tenantId: session.tenantId,
        storeId,
        designId: design.id,
        darkDesignId: resolvedDarkDesignId,
        templateId: tpl.id,
        sheetRowKey,
        status: preflight.status,
        title: adaptedTitle,
        descriptionHtml: adaptedDescriptionHtml,
        tags,
        collections,
        altText: "",
        selectedColors: colors,
        retailPriceUsd,
        costPriceUsd,
        autoTrimmed: config.autoTrimWhitespace,
        blockPrintifyMockups: true,
        gates: preflight.gates as unknown as object,
        issueType: preflight.issueType,
        flaggedKeyword: preflight.flaggedKeyword,
        issueMessage: preflight.issueMessage,
        createdBy: session.id,
      },
      select: { id: true },
    });
    createdIds.push(created.id);
  }

  return NextResponse.json({
    clonedCount: createdIds.length,
    itemIds: createdIds,
  });
}
