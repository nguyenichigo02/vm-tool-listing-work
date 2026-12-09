import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { ShopifyClient } from "@/lib/shopify/client";

export interface CatalogTemplateRef {
  id: string;
  name: string;
}

export interface ShopifyDesignSummary {
  baseKey: string;
  title: string;
  shopifyProductId: string;
  status: string;
  templateIds: Set<string>;
}

export interface ShopifyCatalogSnapshot {
  ok: boolean;
  shopifyDomain: string | null;
  totalProductsChecked: number;
  checkedAt: string;
  /** Normalized design base key -> set of StoreMockupTemplate IDs detected live on Shopify */
  templatesByDesignBase: Map<string, Set<string>>;
  /** Normalized design base key -> representative Shopify product summary */
  designsByBase: Map<string, ShopifyDesignSummary>;
  error?: string;
}

const CACHE_TTL_MS = 5 * 60_000;
const MAX_PAGES = 12; // Up to 3,000 products per store
const catalogCache = new Map<string, { value: ShopifyCatalogSnapshot; expiresAt: number }>();

const SHOPIFY_PRODUCTS_CATALOG_QUERY = `
  query AutoQueueCatalogCoverage($after: String) {
    products(first: 250, after: $after, sortKey: CREATED_AT, reverse: true, query: "status:active OR status:draft") {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        title
        status
      }
    }
  }
`;

const GARMENT_SUFFIX_PATTERNS = [
  /\bcomfort\s*colors(?:\s*1717)?(?:\s*(?:t[\s-]?shirt|tee|shirt))?\b/gi,
  /\blady\s*v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?\b/gi,
  /\bwomen'?s?\s*v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?\b/gi,
  /\bladies'?\s*v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?\b/gi,
  /\bv[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?\b/gi,
  /\b(?:women'?s?|ladies'?|lady)\s*(?:relaxed\s*|fitted\s*|classic\s*)?(?:t[\s-]?shirt|tee|shirt)\b/gi,
  /\blong\s*sleeve(?:\s*(?:t[\s-]?shirt|tee|shirt))?\b/gi,
  /\bheavy\s*blend\s*(?:hoodie|sweatshirt|crewneck)\b/gi,
  /\bcrewneck\s*sweatshirt\b/gi,
  /\bsweatshirt\b/gi,
  /\bcrewneck\b/gi,
  /\bhoodie\b/gi,
  /\btank\s*top\b/gi,
  /\bunisex\s*(?:jersey\s*)?(?:short\s*sleeve\s*)?(?:graphic\s*)?(?:t[\s-]?shirt|tee|shirt)\b/gi,
  /\bgraphic\s*(?:t[\s-]?shirt|tee)\b/gi,
  /\bt[\s-]?shirt\b/gi,
  /\btee\b/gi,
  /\bshirt\b/gi,
];

/**
 * Strip garment/catalog words from a product title so all catalog variants of the same design
 * ("Order of the Seam Ripper T-shirt", "Order of the Seam Ripper Hoodie") share the same base key.
 */
export function extractCatalogDesignBase(title: string): string {
  let clean = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  for (const re of GARMENT_SUFFIX_PATTERNS) {
    clean = clean.replace(re, " ");
  }
  return clean
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyGarmentKind(text: string): string {
  const lower = text.toLowerCase();
  if (/\bhoodie\b/.test(lower)) return "hoodie";
  if (/\bsweatshirt\b|\bcrewneck\b/.test(lower)) return "sweatshirt";
  if (/\blong\s*sleeve\b/.test(lower)) return "long_sleeve";
  if (/\bv[\s-]*neck\b/.test(lower)) return "vneck";
  if (/\b(?:women'?s?|ladies'?|lady)\b/.test(lower)) return "womens_tshirt";
  if (/\bcomfort\s*colors\b|\b1717\b|\bgarment[\s-]*dyed\b/.test(lower)) return "comfort_colors";
  if (/\btank\b/.test(lower)) return "tank";
  if (/\bt[\s-]?shirt\b|\btee\b|\bshirt\b/.test(lower)) return "tshirt";
  return "other";
}

/**
 * Match a Shopify product title to one or more StoreMockupTemplate IDs configured in the store.
 * Uses exact garment-kind matching when recognized so "T-shirt" never falsely matches "Women's T-shirt".
 */
export function matchShopifyTitleToTemplateIds(
  productTitle: string,
  templates: CatalogTemplateRef[],
): string[] {
  const lowerTitle = productTitle.toLowerCase();
  const titleKind = classifyGarmentKind(lowerTitle);
  const matched: string[] = [];

  for (const tpl of templates) {
    const tplLower = tpl.name.trim().toLowerCase();
    if (!tplLower) continue;

    const tplKind = classifyGarmentKind(tplLower);
    if (tplKind !== "other") {
      if (tplKind === titleKind) {
        matched.push(tpl.id);
      }
      continue;
    }

    // Fallback substring match only for custom/unclassified template names
    if (lowerTitle.includes(tplLower)) {
      matched.push(tpl.id);
    }
  }

  return matched;
}

const TITLE_GARMENT_REPLACE_RE =
  /\b(?:comfort\s*colors(?:\s*1717)?(?:\s*(?:t[\s-]?shirt|tee|shirt))?|(?:women'?s?|ladies'?|lady)\s*v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?|v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?|(?:women'?s?|ladies'?|lady)\s*(?:t[\s-]?shirt|tee|shirt)|long\s*sleeve(?:\s*(?:t[\s-]?shirt|tee|shirt))?|crewneck\s*sweatshirt|sweatshirt|crewneck|hoodie|tank\s*top|(?:unisex\s+)?(?:graphic\s+)?(?:t[\s-]?shirt|tee|shirt))\b/i;

/**
 * Clean up store template display names for product titles & SEO copy
 * (e.g. "Lady V-neck Tee" -> "Lady V-neck").
 */
export function normalizeCatalogDisplayName(templateName: string): string {
  return templateName
    .trim()
    .replace(/\b(lady\s*v[\s-]*neck)\s+(?:t[\s-]?shirt|tee|shirt)\b/gi, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Replace the garment/catalog name in a product title with the target catalog name
 * (e.g. "Desert Wildlife T-shirt" -> "Desert Wildlife Sweatshirt",
 *       "Patchwork Santa Claus T-shirt" + "Lady V-neck Tee" -> "Patchwork Santa Claus Lady V-neck").
 */
export function adaptTitleForCatalog(sourceTitle: string, targetCatalogName: string): string {
  const target = normalizeCatalogDisplayName(targetCatalogName);
  const cleanSource = sourceTitle.trim();
  if (!target) return cleanSource;
  if (TITLE_GARMENT_REPLACE_RE.test(cleanSource)) {
    return cleanSource.replace(TITLE_GARMENT_REPLACE_RE, target).replace(/\s{2,}/g, " ").trim();
  }
  return `${cleanSource} ${target}`.replace(/\s{2,}/g, " ").trim();
}

const DESC_GARMENT_REPLACE_RE =
  /\b(?:comfort\s*colors(?:\s*1717)?(?:\s*(?:t[\s-]?shirt|tee|shirt))?|(?:women'?s?|ladies'?|lady)\s*v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?|v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?|(?:women'?s?|ladies'?|lady)\s*(?:t[\s-]?shirt|tee|shirt)|long\s*sleeve(?:\s*(?:t[\s-]?shirt|tee|shirt))?|crewneck\s*sweatshirt|sweatshirt|crewneck|hoodie|tank\s*top|graphic\s+(?:t[\s-]?shirt|tee)|unisex\s+(?:t[\s-]?shirt|tee|shirt)|t[\s-]?shirt|tee|shirt)\b/gi;

const TEE_FAMILY_KINDS = new Set([
  "tshirt",
  "womens_tshirt",
  "vneck",
  "long_sleeve",
  "comfort_colors",
]);

/**
 * Replace garment/catalog terms inside SEO HTML text nodes (never touching HTML tags/attributes)
 * with the target catalog name.
 * Preserves "Graphic Tee" for tee-family catalogs (e.g. Lady V-neck) while converting
 * "Graphic Tee" -> "Graphic Sweatshirt" / "Graphic Hoodie" for outerwear catalogs.
 */
export function adaptDescriptionHtmlForCatalog(
  descriptionHtml: string,
  targetCatalogName: string,
): string {
  const target = normalizeCatalogDisplayName(targetCatalogName);
  if (!descriptionHtml || !target) return descriptionHtml;
  const targetLower = target.toLowerCase();
  const targetKind = classifyGarmentKind(target);
  const keepGraphicTee = TEE_FAMILY_KINDS.has(targetKind);

  // Split into HTML tags vs text nodes so we never corrupt <p>, <strong>, or attributes
  return descriptionHtml
    .split(/(<[^>]+>)/g)
    .map((segment) => {
      if (segment.startsWith("<") && segment.endsWith(">")) return segment;
      return segment.replace(DESC_GARMENT_REPLACE_RE, (match) => {
        const lower = match.toLowerCase();
        if (/^graphic\s+(?:t[\s-]?shirt|tee)$/.test(lower)) {
          if (keepGraphicTee) return match;
          const isLower = match === lower;
          return isLower ? `graphic ${targetLower}` : `Graphic ${target}`;
        }
        const isLower = match === lower;
        return isLower ? targetLower : target;
      });
    })
    .join("");
}

const SHOPIFY_PRODUCT_SEO_QUERY = `
  query AutoQueueSourceProductSeo($id: ID!) {
    product(id: $id) {
      id
      title
      descriptionHtml
      tags
    }
  }
`;

export async function fetchShopifyProductSeo(
  storeId: string,
  shopifyProductId: string,
): Promise<{ title: string; descriptionHtml: string; tags: string[] } | null> {
  const rawId = shopifyProductId.trim();
  if (!rawId) return null;
  const gid = rawId.startsWith("gid://") ? rawId : `gid://shopify/Product/${rawId}`;

  try {
    const [store, credentials] = await Promise.all([
      prisma.store.findUnique({ where: { id: storeId }, select: { shopifyDomain: true } }),
      prisma.storeCredentials.findUnique({
        where: { storeId },
        select: { shopifyTokenEncrypted: true },
      }),
    ]);
    if (!store?.shopifyDomain || !credentials?.shopifyTokenEncrypted) return null;

    const client = new ShopifyClient(
      store.shopifyDomain,
      decrypt(credentials.shopifyTokenEncrypted),
    );
    const data = await client.graphql<{
      product: {
        id: string;
        title: string;
        descriptionHtml: string;
        tags: string[];
      } | null;
    }>(SHOPIFY_PRODUCT_SEO_QUERY, { id: gid });

    if (!data.product) return null;
    return {
      title: data.product.title || "",
      descriptionHtml: data.product.descriptionHtml || "",
      tags: Array.isArray(data.product.tags) ? data.product.tags : [],
    };
  } catch {
    return null;
  }
}

export async function loadShopifyStoreCatalogSnapshot(
  storeId: string,
  templates: CatalogTemplateRef[],
  options?: { forceRefresh?: boolean },
): Promise<ShopifyCatalogSnapshot> {
  if (!options?.forceRefresh) {
    const hit = catalogCache.get(storeId);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.value;
    }
  }

  try {
    const [store, credentials] = await Promise.all([
      prisma.store.findUnique({ where: { id: storeId }, select: { shopifyDomain: true } }),
      prisma.storeCredentials.findUnique({
        where: { storeId },
        select: { shopifyTokenEncrypted: true },
      }),
    ]);

    if (!store?.shopifyDomain || !credentials?.shopifyTokenEncrypted) {
      return {
        ok: false,
        shopifyDomain: store?.shopifyDomain ?? null,
        totalProductsChecked: 0,
        checkedAt: new Date().toISOString(),
        templatesByDesignBase: new Map(),
        designsByBase: new Map(),
        error: "Store chưa kết nối Shopify Admin token",
      };
    }

    const client = new ShopifyClient(
      store.shopifyDomain,
      decrypt(credentials.shopifyTokenEncrypted),
    );

    const templatesByDesignBase = new Map<string, Set<string>>();
    const designsByBase = new Map<string, ShopifyDesignSummary>();
    let totalProductsChecked = 0;
    let after: string | null = null;

    for (let page = 0; page < MAX_PAGES; page++) {
      const data: {
        products: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: Array<{ id: string; title: string; status: string }>;
        };
      } = await client.graphql(SHOPIFY_PRODUCTS_CATALOG_QUERY, { after });

      for (const node of data.products.nodes) {
        totalProductsChecked++;
        const base = extractCatalogDesignBase(node.title);
        if (!base) continue;
        const tplIds = matchShopifyTitleToTemplateIds(node.title, templates);
        const set = templatesByDesignBase.get(base) ?? new Set<string>();
        for (const tid of tplIds) set.add(tid);
        templatesByDesignBase.set(base, set);

        const existingSummary = designsByBase.get(base);
        if (!existingSummary) {
          designsByBase.set(base, {
            baseKey: base,
            title: node.title,
            shopifyProductId: node.id,
            status: node.status,
            templateIds: set,
          });
        } else {
          existingSummary.templateIds = set;
          // Prefer T-shirt title as the representative title if found
          if (/\bt[\s-]?shirt\b/i.test(node.title) && !/\bt[\s-]?shirt\b/i.test(existingSummary.title)) {
            existingSummary.title = node.title;
            existingSummary.shopifyProductId = node.id;
          }
        }
      }

      if (!data.products.pageInfo.hasNextPage || !data.products.pageInfo.endCursor) break;
      after = data.products.pageInfo.endCursor;
    }

    const snapshot: ShopifyCatalogSnapshot = {
      ok: true,
      shopifyDomain: store.shopifyDomain,
      totalProductsChecked,
      checkedAt: new Date().toISOString(),
      templatesByDesignBase,
      designsByBase,
    };

    catalogCache.set(storeId, { value: snapshot, expiresAt: Date.now() + CACHE_TTL_MS });
    return snapshot;
  } catch (err) {
    return {
      ok: false,
      shopifyDomain: null,
      totalProductsChecked: 0,
      checkedAt: new Date().toISOString(),
      templatesByDesignBase: new Map(),
      designsByBase: new Map(),
      error: err instanceof Error ? err.message : "Không check được Shopify",
    };
  }
}

export interface ShopifyDesignSales30d {
  unitsSold: number;
  ordersCount: number;
}

export interface ShopifySales30dSnapshot {
  ok: boolean;
  source: "shopify" | "db" | "none";
  days: number;
  totalOrdersChecked: number;
  checkedAt: string;
  /** Normalized design base key -> rolling N-day sales */
  salesByDesignBase: Map<string, ShopifyDesignSales30d>;
  error?: string;
}

export interface ShopifyOrderLineItemNode {
  title: string;
  currentQuantity?: number | null;
  quantity: number;
  product?: { title?: string | null } | null;
}

export interface ShopifyOrderNode {
  id: string;
  test?: boolean | null;
  cancelledAt?: string | null;
  displayFinancialStatus?: string | null;
  lineItems: {
    nodes: ShopifyOrderLineItemNode[];
  };
}

const SALES_CACHE_TTL_MS = 15 * 60_000;
const MAX_ORDER_PAGES = 20; // Up to 5,000 orders in rolling window per store
const sales30dCache = new Map<string, { value: ShopifySales30dSnapshot; expiresAt: number }>();

const EXCLUDED_FINANCIAL_STATUSES = new Set([
  "VOIDED",
  "REFUNDED",
  "PENDING",
  "EXPIRED",
]);

const SHOPIFY_ORDERS_WINDOW_QUERY = `
  query AutoQueueSalesWindow($after: String, $query: String!) {
    orders(first: 250, after: $after, sortKey: CREATED_AT, reverse: true, query: $query) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        test
        cancelledAt
        displayFinancialStatus
        lineItems(first: 100) {
          nodes {
            title
            currentQuantity
            quantity
            product {
              title
            }
          }
        }
      }
    }
  }
`;

/**
 * Aggregate valid (non-test, non-cancelled, paid) orders into per-design-base sales totals.
 * Groups all garment catalog variants of the same design ("X T-shirt", "X Hoodie") under one baseKey.
 */
export function aggregateOrdersToSalesByBase(
  orders: ShopifyOrderNode[],
): { salesByDesignBase: Map<string, ShopifyDesignSales30d>; validOrdersCount: number } {
  const unitsByBase = new Map<string, number>();
  const orderIdsByBase = new Map<string, Set<string>>();
  let validOrdersCount = 0;

  for (const order of orders) {
    if (order.test) continue;
    if (order.cancelledAt) continue;
    const fin = (order.displayFinancialStatus || "").toUpperCase();
    if (fin && EXCLUDED_FINANCIAL_STATUSES.has(fin)) continue;

    validOrdersCount++;
    for (const item of order.lineItems?.nodes ?? []) {
      const qty =
        typeof item.currentQuantity === "number" ? item.currentQuantity : item.quantity;
      if (!Number.isFinite(qty) || qty <= 0) continue;

      const rawTitle = item.product?.title || item.title || "";
      const base = extractCatalogDesignBase(rawTitle);
      if (!base) continue;

      unitsByBase.set(base, (unitsByBase.get(base) ?? 0) + qty);
      const orderSet = orderIdsByBase.get(base) ?? new Set<string>();
      orderSet.add(order.id);
      orderIdsByBase.set(base, orderSet);
    }
  }

  const salesByDesignBase = new Map<string, ShopifyDesignSales30d>();
  for (const [base, unitsSold] of unitsByBase.entries()) {
    salesByDesignBase.set(base, {
      unitsSold,
      ordersCount: orderIdsByBase.get(base)?.size ?? 0,
    });
  }

  return { salesByDesignBase, validOrdersCount };
}

async function loadLocalDbSalesWindow(
  storeId: string,
  days: number,
  sinceDate: Date,
  shopifyError?: string,
): Promise<ShopifySales30dSnapshot> {
  try {
    const dbOrders = await prisma.order.findMany({
      where: {
        storeId,
        createdAt: { gte: sinceDate },
      },
      select: {
        id: true,
        lineItems: {
          select: {
            title: true,
            quantity: true,
          },
        },
      },
      take: 5000,
    });

    const normalized: ShopifyOrderNode[] = dbOrders.map((o) => ({
      id: o.id,
      test: false,
      cancelledAt: null,
      displayFinancialStatus: "PAID",
      lineItems: {
        nodes: o.lineItems.map((li) => ({
          title: li.title,
          quantity: li.quantity,
          currentQuantity: li.quantity,
        })),
      },
    }));

    const { salesByDesignBase, validOrdersCount } = aggregateOrdersToSalesByBase(normalized);
    return {
      ok: true,
      source: "db",
      days,
      totalOrdersChecked: validOrdersCount,
      checkedAt: new Date().toISOString(),
      salesByDesignBase,
      error: shopifyError,
    };
  } catch (err) {
    return {
      ok: false,
      source: "none",
      days,
      totalOrdersChecked: 0,
      checkedAt: new Date().toISOString(),
      salesByDesignBase: new Map(),
      error: shopifyError || (err instanceof Error ? err.message : "Không đọc được đơn hàng 30 ngày"),
    };
  }
}

export async function loadShopifyStoreSales30dSnapshot(
  storeId: string,
  options?: { forceRefresh?: boolean; days?: number },
): Promise<ShopifySales30dSnapshot> {
  const days = Math.max(1, Math.min(90, Math.round(options?.days ?? 30)));
  const cacheKey = `${storeId}:${days}`;

  if (!options?.forceRefresh) {
    const hit = sales30dCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.value;
    }
  }

  const sinceDate = new Date(Date.now() - days * 86_400_000);
  const sinceIso = sinceDate.toISOString();

  try {
    const [store, credentials] = await Promise.all([
      prisma.store.findUnique({ where: { id: storeId }, select: { shopifyDomain: true } }),
      prisma.storeCredentials.findUnique({
        where: { storeId },
        select: { shopifyTokenEncrypted: true },
      }),
    ]);

    if (!store?.shopifyDomain || !credentials?.shopifyTokenEncrypted) {
      return await loadLocalDbSalesWindow(
        storeId,
        days,
        sinceDate,
        "Store chưa kết nối Shopify Admin token",
      );
    }

    const client = new ShopifyClient(
      store.shopifyDomain,
      decrypt(credentials.shopifyTokenEncrypted),
    );

    const allOrders: ShopifyOrderNode[] = [];
    let after: string | null = null;
    const orderQuery = `created_at:>=${sinceIso} -status:cancelled`;

    for (let page = 0; page < MAX_ORDER_PAGES; page++) {
      const data: {
        orders: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: ShopifyOrderNode[];
        };
      } = await client.graphql(SHOPIFY_ORDERS_WINDOW_QUERY, { after, query: orderQuery });

      allOrders.push(...data.orders.nodes);
      if (!data.orders.pageInfo.hasNextPage || !data.orders.pageInfo.endCursor) break;
      after = data.orders.pageInfo.endCursor;
    }

    const { salesByDesignBase, validOrdersCount } = aggregateOrdersToSalesByBase(allOrders);
    const snapshot: ShopifySales30dSnapshot = {
      ok: true,
      source: "shopify",
      days,
      totalOrdersChecked: validOrdersCount,
      checkedAt: new Date().toISOString(),
      salesByDesignBase,
    };

    sales30dCache.set(cacheKey, { value: snapshot, expiresAt: Date.now() + SALES_CACHE_TTL_MS });
    return snapshot;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Không check được đơn hàng Shopify";
    const fallback = await loadLocalDbSalesWindow(storeId, days, sinceDate, msg);
    if (fallback.ok) {
      sales30dCache.set(cacheKey, { value: fallback, expiresAt: Date.now() + 5 * 60_000 });
    }
    return fallback;
  }
}
