import { mkdir, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import sharp from "sharp";
import type { ColorTone } from "@/lib/auto-queue/preflight";
import { getStoreColorToneMap } from "@/lib/auto-queue/service";
import { classifyGarmentKind } from "@/lib/auto-queue/shopify-catalog";
import { isPublishDryRun } from "@/lib/config/runtime-controls";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { SHARP_OPTIONS } from "@/lib/images/probe";
import {
  type CustomCompositeRegion,
  compositeImageOnCustomMockup,
} from "@/lib/mockup/composite";
import { scaleCompositeRegionToImage } from "@/lib/mockup/custom-library";
import {
  chooseTemplateMockupsForColor,
  resolveLibraryCompositeRegion,
  type TemplateMockupMatchItem,
} from "@/lib/mockup/global-library";
import { isOutOfBounds } from "@/lib/mockup/placement-region";
import { getMockupFrameTopDropRatio } from "@/lib/mockup/top-drop";
import {
  buildMockupAlt,
  reorderPrimaryMedia,
  type ShopifyMockupImage,
  uploadProductImages,
} from "@/lib/publish/shopify";
import { ShopifyClient } from "@/lib/shopify/client";
import { getStorage } from "@/lib/storage/local-disk";

const STANDARD_SIZE_RE = /^(?:xxs|xs|s|m|l|xl|2xl|3xl|4xl|5xl|6xl|xxl|xxxl|one\s*size)$/i;

export interface SwapColorOption {
  id: string;
  name: string;
  hex: string;
  tone: ColorTone;
}

export interface SwapTemplateMockupItem extends TemplateMockupMatchItem {
  mockup: {
    id: string;
    name: string;
    storagePath: string;
    width: number;
    height: number;
    view: string;
    compositeRegionPx: unknown;
  };
}

export interface PlannedColorSwap {
  colorName: string;
  colorId: string;
  tone: ColorTone;
  templateMockupItem: SwapTemplateMockupItem;
}

export interface ShopifyMockupSwapPlan {
  matched: PlannedColorSwap[];
  missingColors: string[];
}

export interface ShopifyProductVariantWithMedia {
  id: string;
  sku: string | null;
  selectedOptions: Array<{ name: string; value: string }>;
  mediaIds: string[];
}

export interface ExecuteShopifyOnlyMockupSwapInput {
  tenantId: string;
  storeId: string;
  shopifyProductId: string;
  templateId: string;
  lightDesignId?: string | null;
  darkDesignId?: string | null;
  primaryColorName?: string | null;
}

export interface ExecuteShopifyOnlyMockupSwapResult {
  shopifyProductId: string;
  productTitle: string;
  templateName: string;
  replacedColors: string[];
  skippedColors: string[];
  uploadedMediaCount: number;
  attachedVariantCount: number;
  preservedVariantCount: number;
  deletedOldMediaCount: number;
  preservedOldMediaCount: number;
  skuPreservedCount: number;
  dryRun: boolean;
}

export function normalizeColorKey(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export function normalizeShopifyProductGid(shopifyProductId: string): string {
  const trimmed = shopifyProductId.trim();
  return trimmed.startsWith("gid://") ? trimmed : `gid://shopify/Product/${trimmed}`;
}

export function extractShopifyNumericId(shopifyProductId: string): string {
  const match = shopifyProductId.match(/(\d+)$/);
  return match ? match[1] : shopifyProductId.trim();
}

export function normalizeBulkSearchToken(value: string): string {
  const trimmed = value.trim();
  const handleMatch = trimmed.match(/\/products\/([^/?#\s]+)/i);
  const raw = handleMatch?.[1] ? handleMatch[1].replace(/-/g, " ") : trimmed;
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseBulkNameQueries(rawInput: string | string[]): string[] {
  const lines = Array.isArray(rawInput) ? rawInput : rawInput.split(/\r?\n|;/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const norm = normalizeBulkSearchToken(trimmed);
    if (!trimmed || !norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

export function matchBulkProductQueries<T extends { id: string; title: string; handle: string }>(
  products: T[],
  rawQueries: string[],
): { matched: T[]; unmatchedQueries: string[] } {
  const prepared = products.map((product) => ({
    product,
    normTitle: normalizeBulkSearchToken(product.title),
    normHandle: normalizeBulkSearchToken(product.handle.replace(/-/g, " ")),
  }));

  const matched: T[] = [];
  const seenProductIds = new Set<string>();
  const unmatchedQueries: string[] = [];

  for (const rawQuery of rawQueries) {
    const normQuery = normalizeBulkSearchToken(rawQuery);
    if (!normQuery) continue;

    let hitCount = 0;
    for (const entry of prepared) {
      if (entry.normTitle.includes(normQuery) || entry.normHandle.includes(normQuery)) {
        hitCount += 1;
        if (!seenProductIds.has(entry.product.id)) {
          seenProductIds.add(entry.product.id);
          matched.push(entry.product);
        }
      }
    }
    if (hitCount === 0) {
      unmatchedQueries.push(rawQuery);
    }
  }

  return { matched, unmatchedQueries };
}

export function extractVariantColorName(
  selectedOptions: Array<{ name: string; value: string }>,
): string | null {
  if (!Array.isArray(selectedOptions) || selectedOptions.length === 0) return null;
  const namedColor = selectedOptions.find((opt) => /color|colour|màu/i.test(opt.name));
  if (namedColor?.value?.trim()) return namedColor.value.trim();

  const nonSize = selectedOptions.find(
    (opt) =>
      !/size|style|title/i.test(opt.name) &&
      opt.value?.trim() &&
      !STANDARD_SIZE_RE.test(opt.value.trim()),
  );
  return nonSize?.value?.trim() ?? null;
}

export function extractProductColorsFromOptions(
  options: Array<{ name: string; values: string[] }>,
): string[] {
  if (!Array.isArray(options) || options.length === 0) return [];
  const colorOpt =
    options.find((opt) => /color|colour|màu/i.test(opt.name)) ??
    options.find(
      (opt) =>
        !/size|style|title/i.test(opt.name) &&
        opt.values.some((v) => v.trim() && !STANDARD_SIZE_RE.test(v.trim())),
    );
  if (!colorOpt) return [];
  const seen = new Set<string>();
  const colors: string[] = [];
  for (const val of colorOpt.values) {
    const trimmed = val.trim();
    const key = normalizeColorKey(trimmed);
    if (!trimmed || !key || seen.has(key)) continue;
    seen.add(key);
    colors.push(trimmed);
  }
  return colors;
}

function preferFrontMockup(items: SwapTemplateMockupItem[]): SwapTemplateMockupItem {
  const front = items.find((item) => item.mockup.view === "front");
  return front ?? items[0];
}

/**
 * Match each Shopify color against the store's colors and the chosen template's mockup items.
 * Colors that have no matching mockup in the template are returned in `missingColors` so their
 * existing Shopify images remain untouched.
 */
export function planShopifyMockupSwapColors(params: {
  shopifyColors: string[];
  storeColors: SwapColorOption[];
  templateMockups: SwapTemplateMockupItem[];
}): ShopifyMockupSwapPlan {
  const colorByKey = new Map<string, SwapColorOption>();
  for (const sc of params.storeColors) {
    const key = normalizeColorKey(sc.name);
    if (key && !colorByKey.has(key)) {
      colorByKey.set(key, sc);
    }
  }

  const matched: PlannedColorSwap[] = [];
  const missingColors: string[] = [];
  const seenColorKeys = new Set<string>();

  for (const rawColor of params.shopifyColors) {
    const colorName = rawColor.trim();
    const key = normalizeColorKey(colorName);
    if (!colorName || !key || seenColorKeys.has(key)) continue;
    seenColorKeys.add(key);

    const storeColor = colorByKey.get(key);
    if (!storeColor) {
      missingColors.push(colorName);
      continue;
    }

    const candidates = chooseTemplateMockupsForColor(params.templateMockups, storeColor.id);
    if (candidates.length === 0) {
      missingColors.push(colorName);
      continue;
    }

    matched.push({
      colorName,
      colorId: storeColor.id,
      tone: storeColor.tone,
      templateMockupItem: preferFrontMockup(candidates),
    });
  }

  return { matched, missingColors };
}

export function selectDesignForTone(params: {
  tone: ColorTone;
  lightDesignPath: string | null;
  darkDesignPath: string | null;
}): string | null {
  if (params.tone === "dark" && params.darkDesignPath) {
    return params.darkDesignPath;
  }
  return params.lightDesignPath ?? params.darkDesignPath ?? null;
}

export function computeMediaIdsToDelete(params: {
  oldMediaIds: string[];
  newMediaIds: string[];
  preservedMediaIds: string[];
}): string[] {
  const keepSet = new Set<string>([...params.newMediaIds, ...params.preservedMediaIds]);
  return params.oldMediaIds.filter((id) => !keepSet.has(id));
}

async function fetchProductDetailsForSwap(
  client: ShopifyClient,
  productGid: string,
): Promise<{
  id: string;
  title: string;
  oldMediaIds: string[];
  variants: ShopifyProductVariantWithMedia[];
}> {
  const productQuery = `
    query ProductForMockupSwap($id: ID!, $first: Int!, $after: String) {
      product(id: $id) {
        id
        title
        media(first: 100) {
          nodes { id }
        }
        variants(first: $first, after: $after) {
          nodes {
            id
            sku
            selectedOptions { name value }
            media(first: 1) {
              nodes { id }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  `;

  let title = "";
  let oldMediaIds: string[] = [];
  const variants: ShopifyProductVariantWithMedia[] = [];
  let after: string | null = null;

  do {
    const data = (await client.graphql(productQuery, {
      id: productGid,
      first: 100,
      after,
    })) as {
      product: {
        id: string;
        title: string;
        media: { nodes: Array<{ id: string }> };
        variants: {
          nodes: Array<{
            id: string;
            sku: string | null;
            selectedOptions: Array<{ name: string; value: string }>;
            media: { nodes: Array<{ id: string }> };
          }>;
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } | null;
    };

    if (!data.product) {
      throw new Error(`Không tìm thấy sản phẩm Shopify ${productGid}`);
    }
    if (!title) {
      title = data.product.title;
      oldMediaIds = data.product.media.nodes.map((n) => n.id);
    }
    for (const node of data.product.variants.nodes) {
      variants.push({
        id: node.id,
        sku: node.sku,
        selectedOptions: node.selectedOptions ?? [],
        mediaIds: (node.media?.nodes ?? []).map((m) => m.id),
      });
    }
    after = data.product.variants.pageInfo.hasNextPage
      ? data.product.variants.pageInfo.endCursor
      : null;
  } while (after);

  return { id: productGid, title, oldMediaIds, variants };
}

export interface CachedShopifySwapProduct {
  id: string;
  numericId: string;
  title: string;
  handle: string;
  productType: string;
  status: string;
  createdAt: string;
  featuredImageUrl: string | null;
  colors: string[];
  garmentKind: string;
}

const SWAP_CACHE_TTL_MS = 2 * 60_000;
const MAX_SWAP_SHOPIFY_PAGES = 12; // Up to 2,400 products per store
const shopifySwapProductsCache = new Map<
  string,
  { items: CachedShopifySwapProduct[]; expiresAt: number }
>();

export function invalidateShopifySwapProductsCache(storeId: string): void {
  shopifySwapProductsCache.delete(storeId);
}

const SHOPIFY_SWAP_PRODUCTS_QUERY = `
  query ShopifyProductsForMockupSwap($after: String) {
    products(first: 200, after: $after, sortKey: CREATED_AT, reverse: true, query: "status:active OR status:draft") {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        title
        handle
        productType
        status
        createdAt
        featuredMedia {
          preview {
            image {
              url
            }
          }
        }
        options(first: 5) {
          name
          values
        }
      }
    }
  }
`;

export async function loadShopifyProductsForMockupSwap(
  storeId: string,
  shopifyDomain: string,
  shopifyTokenEncrypted: Parameters<typeof decrypt>[0],
  forceRefresh: boolean,
): Promise<CachedShopifySwapProduct[]> {
  if (!forceRefresh) {
    const cached = shopifySwapProductsCache.get(storeId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.items;
    }
  }

  const accessToken = decrypt(shopifyTokenEncrypted);
  const client = new ShopifyClient(shopifyDomain, accessToken);
  const items: CachedShopifySwapProduct[] = [];
  let after: string | null = null;

  for (let page = 0; page < MAX_SWAP_SHOPIFY_PAGES; page++) {
    const data = (await client.graphql(SHOPIFY_SWAP_PRODUCTS_QUERY, { after })) as {
      products: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{
          id: string;
          title: string;
          handle: string;
          productType: string;
          status: string;
          createdAt: string;
          featuredMedia: { preview: { image: { url: string } | null } | null } | null;
          options: Array<{ name: string; values: string[] }>;
        }>;
      };
    };

    for (const node of data.products.nodes) {
      const colors = extractProductColorsFromOptions(node.options ?? []);
      const garmentKind = classifyGarmentKind(`${node.title} ${node.productType ?? ""}`);
      items.push({
        id: node.id,
        numericId: extractShopifyNumericId(node.id),
        title: node.title,
        handle: node.handle,
        productType: node.productType || "",
        status: node.status,
        createdAt: node.createdAt,
        featuredImageUrl: node.featuredMedia?.preview?.image?.url ?? null,
        colors,
        garmentKind,
      });
    }

    if (!data.products.pageInfo.hasNextPage || !data.products.pageInfo.endCursor) break;
    after = data.products.pageInfo.endCursor;
  }

  shopifySwapProductsCache.set(storeId, {
    items,
    expiresAt: Date.now() + SWAP_CACHE_TTL_MS,
  });
  return items;
}

/**
 * Replace product mockup images directly on Shopify ONLY — zero Printify API calls.
 * Preserves all existing Shopify variant IDs, SKUs, prices, inventory, and untouched color media.
 */
export async function executeShopifyOnlyMockupSwap(
  input: ExecuteShopifyOnlyMockupSwapInput,
): Promise<ExecuteShopifyOnlyMockupSwapResult> {
  const store = await prisma.store.findFirst({
    where: { id: input.storeId, tenantId: input.tenantId, deletedAt: null },
    include: { credentials: true },
  });
  if (!store) {
    throw new Error("Không tìm thấy store");
  }
  if (!store.credentials?.shopifyTokenEncrypted) {
    throw new Error("Store chưa kết nối Shopify hoặc thiếu token");
  }

  const template = await prisma.storeMockupTemplate.findFirst({
    where: { id: input.templateId, storeId: store.id },
    include: {
      mockupItems: {
        where: { archivedAt: null, mockup: { isActive: true, deletedAt: null } },
        orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
        include: {
          mockup: {
            select: {
              id: true,
              name: true,
              storagePath: true,
              width: true,
              height: true,
              view: true,
              compositeRegionPx: true,
            },
          },
        },
      },
    },
  });
  if (!template) {
    throw new Error("Không tìm thấy template mockup đã chọn");
  }
  if (template.mockupItems.length === 0) {
    throw new Error(`Template "${template.name}" chưa gắn mockup nào trong thư viện`);
  }

  const designIds = [input.lightDesignId, input.darkDesignId].filter(
    (id): id is string => Boolean(id),
  );
  if (designIds.length === 0) {
    throw new Error("Vui lòng chọn hoặc upload ít nhất 1 file design PNG trước khi thay mockup");
  }

  const designs = await prisma.design.findMany({
    where: {
      id: { in: designIds },
      tenantId: input.tenantId,
      status: "ACTIVE",
      deletedAt: null,
    },
    select: { id: true, storagePath: true },
  });
  const designById = new Map(designs.map((d) => [d.id, d]));
  const lightDesignPath = input.lightDesignId
    ? (designById.get(input.lightDesignId)?.storagePath ?? null)
    : null;
  const darkDesignPath = input.darkDesignId
    ? (designById.get(input.darkDesignId)?.storagePath ?? null)
    : null;

  if (!lightDesignPath && !darkDesignPath) {
    throw new Error("Không tìm thấy file design hợp lệ trong thư viện");
  }

  const accessToken = decrypt(store.credentials.shopifyTokenEncrypted);
  const shopifyClient = new ShopifyClient(store.shopifyDomain, accessToken);
  const productGid = normalizeShopifyProductGid(input.shopifyProductId);

  const [productData, colorToneInfo] = await Promise.all([
    fetchProductDetailsForSwap(shopifyClient, productGid),
    getStoreColorToneMap(store.id, input.tenantId, template.id),
  ]);

  const shopifyColors: string[] = [];
  const seenColors = new Set<string>();
  for (const variant of productData.variants) {
    const color = extractVariantColorName(variant.selectedOptions);
    const key = normalizeColorKey(color);
    if (color && key && !seenColors.has(key)) {
      seenColors.add(key);
      shopifyColors.push(color);
    }
  }

  if (shopifyColors.length === 0) {
    throw new Error(
      `Sản phẩm "${productData.title}" không có option màu sắc để khớp với thư viện mockup`,
    );
  }

  const plan = planShopifyMockupSwapColors({
    shopifyColors,
    storeColors: colorToneInfo.allStoreColors,
    templateMockups: template.mockupItems,
  });

  if (plan.matched.length === 0) {
    throw new Error(
      `Template "${template.name}" chưa có mockup nào khớp với các màu của "${productData.title}" (${plan.missingColors.join(", ")})`,
    );
  }

  const replacedColorKeys = new Set(plan.matched.map((m) => normalizeColorKey(m.colorName)));
  const preservedMediaIds: string[] = [];
  let preservedVariantCount = 0;
  for (const variant of productData.variants) {
    const color = extractVariantColorName(variant.selectedOptions);
    const key = normalizeColorKey(color);
    if (!key || !replacedColorKeys.has(key)) {
      preservedVariantCount += 1;
      for (const mediaId of variant.mediaIds) {
        preservedMediaIds.push(mediaId);
      }
    }
  }

  if (isPublishDryRun()) {
    return {
      shopifyProductId: productGid,
      productTitle: productData.title,
      templateName: template.name,
      replacedColors: plan.matched.map((m) => m.colorName),
      skippedColors: plan.missingColors,
      uploadedMediaCount: plan.matched.length,
      attachedVariantCount: productData.variants.length - preservedVariantCount,
      preservedVariantCount,
      deletedOldMediaCount: 0,
      preservedOldMediaCount: new Set(preservedMediaIds).size,
      skuPreservedCount: productData.variants.filter((v) => Boolean(v.sku?.trim())).length,
      dryRun: true,
    };
  }

  const storage = getStorage();
  const designBufferCache = new Map<string, Buffer>();
  const getDesignBuffer = async (storagePath: string): Promise<Buffer> => {
    const cached = designBufferCache.get(storagePath);
    if (cached) return cached;
    const buf = await readFile(storage.resolvePath(storagePath));
    designBufferCache.set(storagePath, buf);
    return buf;
  };

  const timestamp = Date.now();
  const numericProductId = extractShopifyNumericId(productGid);
  const topDropRatio = getMockupFrameTopDropRatio(store);
  const renderedImages: ShopifyMockupImage[] = [];
  const tempOutputPaths: string[] = [];

  try {
    for (let idx = 0; idx < plan.matched.length; idx++) {
      const entry = plan.matched[idx];
      const designPath = selectDesignForTone({
        tone: entry.tone,
        lightDesignPath,
        darkDesignPath,
      });
      if (!designPath) {
        throw new Error(`Thiếu file design cho màu "${entry.colorName}"`);
      }

      const [designBuffer, mockupBuffer] = await Promise.all([
        getDesignBuffer(designPath),
        readFile(storage.resolvePath(entry.templateMockupItem.mockup.storagePath)),
      ]);

      const sourceMeta = await sharp(mockupBuffer, SHARP_OPTIONS).metadata();
      const imgW = sourceMeta.width ?? entry.templateMockupItem.mockup.width ?? 1000;
      const imgH = sourceMeta.height ?? entry.templateMockupItem.mockup.height ?? 1000;

      const effectiveRegion = resolveLibraryCompositeRegion({
        draftOverride: null,
        libraryRegion: entry.templateMockupItem.mockup.compositeRegionPx,
        imageWidth: imgW,
        imageHeight: imgH,
      });
      const runtimeRegion = scaleCompositeRegionToImage(effectiveRegion, imgW, imgH);
      const region: CustomCompositeRegion = {
        x: runtimeRegion.x,
        y: runtimeRegion.y,
        width: runtimeRegion.width,
        height: runtimeRegion.height,
        rotationDeg: runtimeRegion.rotationDeg ?? 0,
      };
      if (isOutOfBounds(region, { x: 0, y: 0, width: imgW, height: imgH })) {
        throw new Error(
          `Vùng in của mockup "${entry.templateMockupItem.mockup.name}" (${entry.colorName}) vượt ngoài khung ảnh`,
        );
      }

      const outputKey = `custom-mockups/renders/swap-${numericProductId}-${timestamp}-${idx}.webp`;
      const outputPath = storage.resolvePath(outputKey);
      await mkdir(dirname(outputPath), { recursive: true });
      await compositeImageOnCustomMockup(
        mockupBuffer,
        designBuffer,
        region,
        outputPath,
        { width: imgW, height: imgH },
        topDropRatio,
      );
      tempOutputPaths.push(outputPath);

      renderedImages.push({
        kind: "local",
        path: outputPath,
        colorName: entry.colorName,
        alt: buildMockupAlt(productData.title, entry.colorName),
      });
    }

    // 1. Upload new composited mockup images to Shopify
    const uploadedMedia = await uploadProductImages(shopifyClient, productGid, renderedImages);
    const mediaIdByColor = new Map<string, string>();
    for (const item of uploadedMedia) {
      const key = normalizeColorKey(item.colorName);
      if (key && !mediaIdByColor.has(key)) {
        mediaIdByColor.set(key, item.mediaId);
      }
    }

    // 2. Attach new mediaId ONLY to variants whose color was replaced (SKUs/prices untouched)
    const variantUpdates: Array<{ id: string; mediaId: string }> = [];
    for (const variant of productData.variants) {
      const color = extractVariantColorName(variant.selectedOptions);
      const key = normalizeColorKey(color);
      const targetMediaId = key ? mediaIdByColor.get(key) : undefined;
      if (targetMediaId) {
        variantUpdates.push({ id: variant.id, mediaId: targetMediaId });
      }
    }

    const bulkUpdateMutation = `
      mutation AttachMockupSwapVariantMedia($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          userErrors { field message }
        }
      }
    `;
    for (let i = 0; i < variantUpdates.length; i += 100) {
      const chunk = variantUpdates.slice(i, i + 100);
      const bulkRes = (await shopifyClient.graphql(bulkUpdateMutation, {
        productId: productGid,
        variants: chunk,
      })) as {
        productVariantsBulkUpdate: {
          userErrors: Array<{ field?: string[] | null; message: string }>;
        };
      };
      if (bulkRes.productVariantsBulkUpdate.userErrors.length > 0) {
        throw new Error(
          bulkRes.productVariantsBulkUpdate.userErrors.map((e) => e.message).join("; "),
        );
      }
    }

    // 3. Reorder primary mockup to position 0
    const primaryKey = normalizeColorKey(input.primaryColorName);
    const primaryMediaId =
      (primaryKey ? mediaIdByColor.get(primaryKey) : undefined) ?? uploadedMedia[0]?.mediaId;
    if (primaryMediaId) {
      await reorderPrimaryMedia(shopifyClient, productGid, primaryMediaId);
    }

    // 4. Delete old media EXCEPT media still attached to skipped colors
    const idsToDelete = computeMediaIdsToDelete({
      oldMediaIds: productData.oldMediaIds,
      newMediaIds: uploadedMedia.map((u) => u.mediaId),
      preservedMediaIds,
    });
    let deletedOldMediaCount = 0;
    if (idsToDelete.length > 0) {
      const deleteMutation = `
        mutation DeleteReplacedProductMedia($productId: ID!, $mediaIds: [ID!]!) {
          productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
            deletedMediaIds
            mediaUserErrors { field message }
          }
        }
      `;
      const delRes = (await shopifyClient.graphql(deleteMutation, {
        productId: productGid,
        mediaIds: idsToDelete,
      })) as {
        productDeleteMedia: {
          deletedMediaIds: string[];
          mediaUserErrors: Array<{ field?: string[] | null; message: string }>;
        };
      };
      if (delRes.productDeleteMedia.mediaUserErrors.length > 0) {
        throw new Error(
          delRes.productDeleteMedia.mediaUserErrors.map((e) => e.message).join("; "),
        );
      }
      deletedOldMediaCount = delRes.productDeleteMedia.deletedMediaIds.length;
    }

    return {
      shopifyProductId: productGid,
      productTitle: productData.title,
      templateName: template.name,
      replacedColors: plan.matched.map((m) => m.colorName),
      skippedColors: plan.missingColors,
      uploadedMediaCount: uploadedMedia.length,
      attachedVariantCount: variantUpdates.length,
      preservedVariantCount,
      deletedOldMediaCount,
      preservedOldMediaCount: new Set(preservedMediaIds).size,
      skuPreservedCount: productData.variants.filter((v) => Boolean(v.sku?.trim())).length,
      dryRun: false,
    };
  } finally {
    await Promise.all(tempOutputPaths.map((p) => unlink(p).catch(() => {})));
  }
}
