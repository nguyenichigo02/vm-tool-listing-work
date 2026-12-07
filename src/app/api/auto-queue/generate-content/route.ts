import { NextResponse } from "next/server";
import { z } from "zod";
import { parseAIError } from "@/lib/ai/errors";
import { getAiProvider } from "@/lib/ai/factory";
import { requireFeature } from "@/lib/auth/guards";
import { generateQueueItemSeo } from "@/lib/auto-queue/ai-seo";
import { evaluatePreflightGates } from "@/lib/auto-queue/preflight";
import { getOrCreateAutoQueueConfig, getStoreColorToneMap } from "@/lib/auto-queue/service";
import { prisma } from "@/lib/db";

const generateSchema = z.object({
  storeId: z.string().min(1),
  itemIds: z.array(z.string().min(1)).min(1).max(50),
});

export async function POST(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => null);
  const parsed = generateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { storeId, itemIds } = parsed.data;
  const [config, { toneMap }, items, templates] = await Promise.all([
    getOrCreateAutoQueueConfig(session.tenantId, storeId),
    getStoreColorToneMap(storeId, session.tenantId),
    prisma.autoQueueItem.findMany({
      where: { id: { in: itemIds }, tenantId: session.tenantId, storeId },
      include: {
        design: {
          select: {
            id: true,
            name: true,
            dpi: true,
            storagePath: true,
            previewPath: true,
            width: true,
            height: true,
          },
        },
      },
    }),
    prisma.storeMockupTemplate.findMany({
      where: { storeId },
      select: { id: true, name: true, blueprintTitle: true },
    }),
  ]);

  if (items.length === 0) {
    return NextResponse.json({ error: "No matching queue items found" }, { status: 404 });
  }

  const templateMap = new Map(templates.map((t) => [t.id, t]));

  let providerInfo;
  try {
    providerInfo = await getAiProvider(session.tenantId);
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Chưa cấu hình AI Provider trong AI Settings.",
      },
      { status: 400 },
    );
  }

  const { generator, config: aiConfig } = providerInfo;
  let generatedCount = 0;
  let cacheHits = 0;
  const errors: string[] = [];
  const updatedItems: Array<Record<string, unknown>> = [];

  const editableItems = items.filter((item) => item.status !== "APPROVED");
  const AI_SEO_CONCURRENCY = 5;
  let nextIdx = 0;

  const processItem = async (item: (typeof editableItems)[number]) => {
    const tpl = item.templateId ? templateMap.get(item.templateId) : null;
    const productType = tpl?.blueprintTitle || tpl?.name || "Unisex T-Shirt";

    try {
      const seo = await generateQueueItemSeo({
        tenantId: session.tenantId,
        generator,
        aiConfig,
        designName: item.design.name,
        designImagePath: item.design.previewPath || item.design.storagePath,
        productType,
        selectedColors: item.selectedColors,
        existingCollections: item.collections,
        fallbackDescriptionHtml: item.descriptionHtml,
        fallbackTags: item.tags,
        fallbackAltText: item.altText,
        bypassCache: true,
      });

      if (seo.cacheHit) cacheHits++;

      const nextTitle = item.title;
      const preflight = evaluatePreflightGates({
        title: nextTitle,
        dpi: item.design.dpi,
        minDpi: config.minDpi,
        selectedColors: item.selectedColors,
        colorToneMap: toneMap,
        hasDarkPair: Boolean(item.darkDesignId),
        trademarkBlacklist: config.trademarkBlacklist,
        retailPriceUsd: item.retailPriceUsd,
        costPriceUsd: item.costPriceUsd,
        minMarginUsd: Number(config.minMarginUsd),
        autoTrimmed: item.autoTrimmed,
        blockPrintifyMockups: item.blockPrintifyMockups,
      });

      const updated = await prisma.autoQueueItem.update({
        where: { id: item.id },
        data: {
          title: nextTitle,
          descriptionHtml: seo.descriptionHtml,
          tags: seo.tags,
          collections: seo.collections,
          altText: seo.altText,
          aiGenerated: true,
          status: preflight.status,
          gates: preflight.gates as unknown as object,
          issueType: preflight.issueType,
          flaggedKeyword: preflight.flaggedKeyword,
          issueMessage: preflight.issueMessage,
        },
        include: {
          design: {
            select: {
              id: true,
              name: true,
              previewPath: true,
              storagePath: true,
              width: true,
              height: true,
              dpi: true,
            },
          },
          darkDesign: {
            select: {
              id: true,
              name: true,
              previewPath: true,
              storagePath: true,
              width: true,
              height: true,
              dpi: true,
            },
          },
        },
      });
      updatedItems.push({
        ...updated,
        approvedAt: updated.approvedAt?.toISOString() ?? null,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      });

      generatedCount++;
    } catch (err) {
      const parsedErr = parseAIError(err);
      errors.push(`${item.sheetRowKey}: ${parsedErr.userMessage}`);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(AI_SEO_CONCURRENCY, editableItems.length) }, async () => {
      while (nextIdx < editableItems.length) {
        const current = editableItems[nextIdx++];
        if (current) await processItem(current);
      }
    }),
  );

  return NextResponse.json({
    generatedCount,
    cacheHits,
    provider: aiConfig.provider,
    model: aiConfig.model,
    updatedItems,
    errors,
  });
}
