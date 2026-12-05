import sharp from "sharp";
import { generateCacheKey, getCachedContent, saveToCache } from "@/lib/ai/cache";
import type { ContentGenerator } from "@/lib/ai/types";
import { withRetry } from "@/lib/ai/retry";
import { recordAiUsageEvent } from "@/lib/ai/usage";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { getStorage } from "@/lib/storage/local-disk";
import { normalizeOrganizationCollections } from "@/lib/wizard/product-organization";

export interface GenerateQueueItemSeoParams {
  tenantId: string;
  generator: ContentGenerator;
  aiConfig: {
    provider: string;
    model: string;
    systemPrompt: string;
  };
  designName: string;
  designImagePath: string | null;
  productType: string;
  selectedColors: string[];
  existingCollections: string[];
  fallbackDescriptionHtml: string;
  fallbackTags: string[];
  fallbackAltText: string;
}

export interface GenerateQueueItemSeoResult {
  descriptionHtml: string;
  tags: string[];
  collections: string[];
  altText: string;
  cacheHit: boolean;
}

/**
 * Generate rich SEO description/tags/altText for an Auto Queue item using multimodal vision
 * (sends resized 768px WebP of the design artwork to Gemini/AI provider).
 */
export async function generateQueueItemSeo(
  params: GenerateQueueItemSeoParams,
): Promise<GenerateQueueItemSeoResult> {
  let designImageBase64: string | undefined;
  let designImageMimeType: string | undefined;

  if (params.designImagePath) {
    try {
      const storage = getStorage();
      const rawBuf = await storage.getBuffer(params.designImagePath);
      const resized = await sharp(rawBuf, { limitInputPixels: false })
        .resize({ width: 768, height: 768, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer();
      designImageBase64 = resized.toString("base64");
      designImageMimeType = "image/webp";
    } catch {
      // Fallback to text-only prompt if image cannot be read
    }
  }

  const cacheInput = {
    designName: params.designName,
    productType: params.productType,
    colors: params.selectedColors,
    placement: "FRONT",
  };
  const input = {
    ...cacheInput,
    designImageBase64,
    designImageMimeType,
  };

  const cacheKey = generateCacheKey(
    cacheInput,
    params.aiConfig.provider,
    params.aiConfig.model,
    params.aiConfig.systemPrompt,
  );
  const cached = await getCachedContent(cacheKey);
  const content = cached
    ? cached
    : await Promise.race([
        withRetry(() => params.generator.generate(input), { maxAttempts: 2 }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("AI provider timeout (45s)")), 45_000),
        ),
      ]);

  if (!cached) {
    await saveToCache(cacheKey, content, params.aiConfig.provider, params.aiConfig.model);
  }

  await recordAiUsageEvent({
    tenantId: params.tenantId,
    provider: params.aiConfig.provider,
    model: params.aiConfig.model,
    status: "success",
    cacheHit: Boolean(cached),
    tokensIn: cached ? undefined : content.tokensIn,
    tokensOut: cached ? undefined : content.tokensOut,
  });

  const descriptionHtml = formatDescriptionHtml(
    content.description || params.fallbackDescriptionHtml,
  );
  const tags =
    Array.isArray(content.tags) && content.tags.length > 0
      ? content.tags.slice(0, 15)
      : params.fallbackTags;
  const collections =
    params.existingCollections.length > 0
      ? params.existingCollections
      : normalizeOrganizationCollections(
          (content as { collections?: string[] }).collections ?? params.existingCollections,
        );
  const altText = content.altText?.trim() || params.fallbackAltText;

  return {
    descriptionHtml,
    tags,
    collections,
    altText,
    cacheHit: Boolean(cached),
  };
}
