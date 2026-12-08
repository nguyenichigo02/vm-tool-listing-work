import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import {
  computeMaxColorsForSizes,
  evaluatePreflightGates,
} from "@/lib/auto-queue/preflight";
import {
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
} from "@/lib/auto-queue/service";
import { prisma } from "@/lib/db";

const cloneWinnerSchema = z.object({
  sourceListingId: z.string().min(1),
  targetTemplateIds: z.array(z.string().min(1)).min(1).max(10),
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

  const { sourceListingId, targetTemplateIds } = parsed.data;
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

  const resolvedDesignId =
    source?.designId ??
    source?.wizardDraftDesign?.designId ??
    source?.wizardDraftDesignPair?.lightDesign?.designId ??
    source?.wizardDraftDesignPair?.darkDesign?.designId ??
    null;
  const resolvedDarkDesignId =
    source?.wizardDraftDesignPair?.darkDesign?.designId &&
    source.wizardDraftDesignPair.darkDesign.designId !== resolvedDesignId
      ? source.wizardDraftDesignPair.darkDesign.designId
      : null;

  if (!source || !source.storeId || !resolvedDesignId) {
    return NextResponse.json(
      { error: "Source listing not found or missing store/design" },
      { status: 404 },
    );
  }

  const design = await prisma.design.findFirst({
    where: { id: resolvedDesignId, tenantId: session.tenantId, deletedAt: null },
    select: { id: true, name: true, dpi: true },
  });
  if (!design) {
    return NextResponse.json({ error: "Linked design not found" }, { status: 404 });
  }

  const [config, { colors: storeColors, toneMap }, templates] = await Promise.all([
    getOrCreateAutoQueueConfig(session.tenantId, source.storeId),
    getStoreColorToneMap(source.storeId, session.tenantId),
    prisma.storeMockupTemplate.findMany({
      where: { id: { in: targetTemplateIds }, storeId: source.storeId },
      select: { id: true, name: true, enabledSizes: true },
    }),
  ]);

  const sourceColorNames = [...new Set(source.variants.map((v) => v.colorName))];
  const fallbackColorNames = storeColors.slice(0, 6).map((c) => c.name);
  const createdIds: string[] = [];

  for (const tpl of templates) {
    const sheetRowKey = `WIN-${source.id.slice(-6)}-${tpl.id.slice(-6)}`.toUpperCase();
    const exists = await prisma.autoQueueItem.findUnique({
      where: {
        tenantId_storeId_sheetRowKey: {
          tenantId: session.tenantId,
          storeId: source.storeId,
          sheetRowKey,
        },
      },
      select: { id: true },
    });
    if (exists) continue;

    const maxColors = computeMaxColorsForSizes(tpl.enabledSizes.length || 8);
    const colors = (sourceColorNames.length > 0 ? sourceColorNames : fallbackColorNames).slice(
      0,
      maxColors,
    );
    const adaptedTitle = /\b(Unisex\s+)?(Tee|T-Shirt|Shirt)\b/i.test(source.title)
      ? source.title.replace(/\b(Unisex\s+)?(Tee|T-Shirt|Shirt)\b/i, tpl.name)
      : `${source.title} — ${tpl.name}`;

    const preflight = evaluatePreflightGates({
      title: adaptedTitle,
      dpi: design.dpi,
      minDpi: config.minDpi,
      selectedColors: colors,
      colorToneMap: toneMap,
      hasDarkPair: true,
      trademarkBlacklist: config.trademarkBlacklist,
      retailPriceUsd: source.priceUsd,
      costPriceUsd: 12.0,
      minMarginUsd: Number(config.minMarginUsd),
      autoTrimmed: config.autoTrimWhitespace,
      blockPrintifyMockups: true,
    });

    const created = await prisma.autoQueueItem.create({
      data: {
        tenantId: session.tenantId,
        storeId: source.storeId,
        designId: design.id,
        darkDesignId: resolvedDarkDesignId,
        templateId: tpl.id,
        sheetRowKey,
        status: preflight.status,
        title: adaptedTitle,
        descriptionHtml: source.descriptionHtml,
        tags: source.tags,
        collections: source.organizationCollections,
        selectedColors: colors,
        retailPriceUsd: source.priceUsd,
        costPriceUsd: 12.0,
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
