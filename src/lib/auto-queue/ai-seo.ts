import sharp from "sharp";
import { generateCacheKey, getCachedContent, saveToCache } from "@/lib/ai/cache";
import type { ContentGenerator } from "@/lib/ai/types";
import { withRetry } from "@/lib/ai/retry";
import { recordAiUsageEvent } from "@/lib/ai/usage";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { getStorage } from "@/lib/storage/local-disk";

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
  designImageBuffer?: Buffer;
  productType: string;
  selectedColors: string[];
  existingCollections: string[];
  fallbackDescriptionHtml: string;
  fallbackTags: string[];
  fallbackAltText: string;
  bypassCache?: boolean;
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

  if (params.designImageBuffer || params.designImagePath) {
    try {
      const rawBuf =
        params.designImageBuffer ??
        (await getStorage().getBuffer(params.designImagePath!));
      const resized = await sharp(rawBuf, { limitInputPixels: false })
        .resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true })
        .flatten({ background: { r: 209, g: 213, b: 219 } })
        .webp({ quality: 75 })
        .toBuffer();
      designImageBase64 = resized.toString("base64");
      designImageMimeType = "image/webp";
    } catch {
      // Fallback to text-only prompt if image cannot be read
    }
  }

  const cleanDesignName =
    params.designName
      .replace(/[\s_-]*(?:ver[\s_-]*)?(?:s[aá]ng|t[oố]i|light|dark)$/i, "")
      .trim() || params.designName;

  const cacheInput = {
    designName: cleanDesignName,
    productType: params.productType,
    colors: params.selectedColors,
    placement: "FRONT",
    descriptionOnly: true,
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
  const cached = params.bypassCache ? null : await getCachedContent(cacheKey);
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
  // Keep tags & collections strictly from the Wizard/Store template or user edits — do not auto-generate
  const tags = params.fallbackTags;
  const collections = params.existingCollections;
  // Keep Alt Text (SEO) strictly from explicit user input / fallback — do not auto-fill via AI
  const altText = params.fallbackAltText;

  return {
    descriptionHtml,
    tags,
    collections,
    altText,
    cacheHit: Boolean(cached),
  };
}
