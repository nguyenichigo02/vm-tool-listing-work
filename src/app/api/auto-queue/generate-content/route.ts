import { NextResponse } from "next/server";
import sharp from "sharp";
import { z } from "zod";
import { generateCacheKey, getCachedContent, saveToCache } from "@/lib/ai/cache";
import { parseAIError } from "@/lib/ai/errors";
import { getAiProvider } from "@/lib/ai/factory";
import { withRetry } from "@/lib/ai/retry";
import { recordAiUsageEvent } from "@/lib/ai/usage";
import { requireFeature } from "@/lib/auth/guards";
import { evaluatePreflightGates } from "@/lib/auto-queue/preflight";
import { getOrCreateAutoQueueConfig, getStoreColorToneMap } from "@/lib/auto-queue/service";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";
import { normalizeOrganizationCollections } from "@/lib/wizard/product-organization";

const generateSchema = z.object({
  storeId: z.string().min(1),
  itemIds: z.array(z.string().min(1)).min(1).max(20),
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
    getStoreColorToneMap(storeId),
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
  const storage = getStorage();
  let generatedCount = 0;
  let cacheHits = 0;
  const errors: string[] = [];
  const updatedItems: Array<Record<string, unknown>> = [];

  for (const item of items) {
    if (item.status === "APPROVED") continue;
    const tpl = item.templateId ? templateMap.get(item.templateId) : null;
    const productType = tpl?.blueprintTitle || tpl?.name || "Unisex T-Shirt";

    // Prepare compact resized design image for multimodal AI (e.g. Gemini Vision)
    let designImageBase64: string | undefined;
    let designImageMimeType: string | undefined;
    try {
      const imgPath = item.design.previewPath || item.design.storagePath;
      if (imgPath) {
        const rawBuf = await storage.getBuffer(imgPath);
        const resized = await sharp(rawBuf, { limitInputPixels: false })
          .resize({ width: 768, height: 768, fit: "inside", withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer();
        designImageBase64 = resized.toString("base64");
        designImageMimeType = "image/webp";
      }
    } catch {
      // Fallback to text-only prompt if image read fails
    }

    const cacheInput = {
      designName: item.design.name,
      productType,
      colors: item.selectedColors,
      placement: "FRONT",
    };
    const input = {
      ...cacheInput,
      designImageBase64,
      designImageMimeType,
    };

    try {
      const cacheKey = generateCacheKey(
        cacheInput,
        aiConfig.provider,
        aiConfig.model,
        aiConfig.systemPrompt,
      );
      const cached = await getCachedContent(cacheKey);
      const content = cached
        ? cached
        : await Promise.race([
            withRetry(() => generator.generate(input), { maxAttempts: 2 }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("AI provider timeout (45s)")), 45_000),
            ),
          ]);

      if (!cached) {
        await saveToCache(cacheKey, content, aiConfig.provider, aiConfig.model);
      } else {
        cacheHits++;
      }

      // Preserve the queue item's "Idea Title + T-shirt" title
      const nextTitle = item.title;
      const nextDescHtml = formatDescriptionHtml(content.description || item.descriptionHtml);
      const nextTags = Array.isArray(content.tags) ? content.tags.slice(0, 15) : item.tags;
      const nextCollections =
        item.collections.length > 0
          ? item.collections
          : normalizeOrganizationCollections(
              (content as { collections?: string[] }).collections ?? item.collections,
            );
      const nextAltText = content.altText?.trim() || item.altText;

      const preflight = evaluatePreflightGates({
        title: nextTitle,
        dpi: item.design.dpi,
        minDpi: config.minDpi,
        selectedColors: item.selectedColors,
        colorToneMap: toneMap,
        hasDarkPair: false,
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
          descriptionHtml: nextDescHtml,
          tags: nextTags,
          collections: nextCollections,
          altText: nextAltText,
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
        },
      });
      updatedItems.push({
        ...updated,
        approvedAt: updated.approvedAt?.toISOString() ?? null,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      });

      await recordAiUsageEvent({
        tenantId: session.tenantId,
        provider: aiConfig.provider,
        model: aiConfig.model,
        status: "success",
        cacheHit: Boolean(cached),
        tokensIn: cached ? undefined : content.tokensIn,
        tokensOut: cached ? undefined : content.tokensOut,
      });

      generatedCount++;
    } catch (err) {
      const parsedErr = parseAIError(err);
      errors.push(`${item.sheetRowKey}: ${parsedErr.userMessage}`);
    }
  }

  return NextResponse.json({
    generatedCount,
    cacheHits,
    provider: aiConfig.provider,
    model: aiConfig.model,
    updatedItems,
    errors,
  });
}
