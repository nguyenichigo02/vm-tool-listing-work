import { prisma } from "@/lib/db";
import { type InkhubOrderItem, normalizeInkhubOrderCosts } from "@/lib/inkhub/costs";
import {
  fetchInkhubOrdersPage,
  INKHUB_PAGE_SIZE,
  type InkhubOrderDateRange,
} from "@/lib/inkhub/orders-client";

const RECENT_SYNC_DAYS = 31;

export type InkhubSyncMode = "initial" | "recent" | "backfill";

export type InkhubSyncInput = {
  tenantId: string;
  storeId: string;
  shopId: number;
  mode: InkhubSyncMode;
} & InkhubOrderDateRange;

type JsonRecord = Record<string, unknown>;

type ListingMatch = {
  id: string | null;
  listingId: string | null;
};

type ListingLookup = {
  variantById: Map<string, ListingMatch>;
  variantBySku: Map<string, ListingMatch>;
  listingByProductId: Map<string, ListingMatch>;
};

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function text(value: unknown): string | null {
  return value === undefined || value === null || value === "" ? null : String(value);
}

function integer(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function date(value: unknown): Date | null {
  if (!value) return null;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizedDateParam(value: Date | string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid Inkhub sync ${field}`);
  return parsed.toISOString();
}

function syncDateRange(input: InkhubSyncInput, now: Date): InkhubOrderDateRange {
  const requestedFrom = normalizedDateParam(input.fromDate, "fromDate");
  const requestedTo = normalizedDateParam(input.toDate, "toDate");
  if (requestedFrom && requestedTo && requestedFrom > requestedTo) {
    throw new Error("Inkhub sync fromDate must be before or equal to toDate");
  }

  if (input.mode === "recent") {
    const cutoff = new Date(now.getTime() - RECENT_SYNC_DAYS * 24 * 60 * 60 * 1000);
    const fromDate = requestedFrom ?? cutoff.toISOString();
    const toDate = requestedTo ?? now.toISOString();
    if (fromDate > toDate) {
      throw new Error("Inkhub sync fromDate must be before or equal to toDate");
    }
    return { fromDate, toDate };
  }

  return { fromDate: requestedFrom, toDate: requestedTo };
}

function money(cents: number | null): string | null {
  return cents === null ? null : (cents / 100).toFixed(2);
}

function addressEmail(order: JsonRecord): string | null {
  return text(record(order.addressTo).email) ?? text(order.customerEmail);
}

function statusForFulfillment(status: string | null): "UNFULFILLED" | "FULFILLED" | "PARTIAL" {
  const normalized = String(status ?? "").toLowerCase();
  if (["fulfilled", "shipped", "delivered", "complete", "completed"].includes(normalized)) {
    return "FULFILLED";
  }
  if (
    ["printing", "in-production", "partially-fulfilled", "partial", "ready-to-ship"].includes(
      normalized,
    )
  ) {
    return "PARTIAL";
  }
  return "UNFULFILLED";
}

function printifyProductId(item: InkhubOrderItem): string | null {
  return text(item.productId);
}

function printifyVariantId(item: InkhubOrderItem): string | null {
  return text(item.variantId);
}

async function preloadListingMatches(
  tenantId: string,
  storeId: string,
  orders: JsonRecord[],
): Promise<ListingLookup> {
  const items = orders.flatMap(asOrderItems);
  const productIds = [...new Set(items.map(printifyProductId).filter((value): value is string => Boolean(value)))];
  const variantIds = [...new Set(items.map(printifyVariantId).filter((value): value is string => Boolean(value)))];
  const skus = [...new Set(items.map((item) => text(item.SKU ?? item.sku)).filter((value): value is string => Boolean(value)))];

  const [variantsById, listingsByProductId, variantsBySku] = await Promise.all([
    variantIds.length > 0
      ? prisma.listingVariant.findMany({
          where: {
            printifyVariantId: { in: variantIds },
            listing: { tenantId, storeId },
          },
          select: { id: true, listingId: true, printifyVariantId: true },
        })
      : Promise.resolve([]),
    productIds.length > 0
      ? prisma.listing.findMany({
          where: { tenantId, storeId, printifyProductId: { in: productIds } },
          select: { id: true, printifyProductId: true },
        })
      : Promise.resolve([]),
    skus.length > 0
      ? prisma.listingVariant.findMany({
          where: {
            sku: { in: skus },
            listing: { tenantId, storeId },
          },
          select: { id: true, listingId: true, sku: true },
        })
      : Promise.resolve([]),
  ]);

  const variantById = new Map<string, ListingMatch>();
  for (const variant of variantsById) {
    if (variant.printifyVariantId) {
      variantById.set(variant.printifyVariantId, { id: variant.id, listingId: variant.listingId });
    }
  }

  const variantBySku = new Map<string, ListingMatch>();
  for (const variant of variantsBySku) {
    if (variant.sku) {
      variantBySku.set(variant.sku, { id: variant.id, listingId: variant.listingId });
    }
  }

  const listingByProductId = new Map<string, ListingMatch>();
  for (const listing of listingsByProductId) {
    if (listing.printifyProductId) {
      listingByProductId.set(listing.printifyProductId, { id: null, listingId: listing.id });
    }
  }

  return { variantById, variantBySku, listingByProductId };
}

function resolveListingMatch(item: InkhubOrderItem, lookup: ListingLookup): ListingMatch {
  const variantId = printifyVariantId(item);
  if (variantId) {
    const variant = lookup.variantById.get(variantId);
    if (variant) return variant;
  }

  const productId = printifyProductId(item);
  if (productId) {
    const listing = lookup.listingByProductId.get(productId);
    if (listing) return listing;
  }

  const sku = text(item.SKU ?? item.sku);
  if (sku) {
    const variant = lookup.variantBySku.get(sku);
    if (variant) return variant;
  }

  return { id: null, listingId: null };
}

function itemTitle(item: InkhubOrderItem): string {
  const raw = record(item);
  return text(raw.itemName) ?? text(raw.title) ?? text(item.SKU ?? item.sku) ?? "Inkhub item";
}

function asOrderItems(order: JsonRecord): InkhubOrderItem[] {
  return Array.isArray(order.items) ? (order.items as InkhubOrderItem[]) : [];
}

function withinRecentWindow(order: JsonRecord, cutoff: Date): boolean {
  const createdAt = date(order.createdAt);
  const updatedAt = date(order.updatedAt);
  return Boolean((createdAt && createdAt >= cutoff) || (updatedAt && updatedAt >= cutoff));
}

async function upsertOrder(
  tenantId: string,
  storeId: string,
  shopId: number,
  rawOrder: JsonRecord,
  listingLookup: ListingLookup,
) {
  const inkhubOrderId = integer(rawOrder.id);
  if (inkhubOrderId === null) throw new Error("Inkhub order is missing a numeric id");

  const shopifyOrderId = text(rawOrder.shopifyId);
  const code = text(rawOrder.code) ?? text(rawOrder.shopOrderLabel);
  const inkhubCreatedAt = date(rawOrder.createdAt) ?? date(rawOrder.printifyCreated);
  const inkhubUpdatedAt = date(rawOrder.updatedAt);
  const inkhubStatus = text(rawOrder.status) ?? text(rawOrder.printifyStatus);
  const costs = normalizeInkhubOrderCosts(rawOrder);
  const rawItems = asOrderItems(rawOrder);
  const lineMatches = rawItems.map((item) => resolveListingMatch(item, listingLookup));

  const existingByShopify = shopifyOrderId
    ? await prisma.order.findFirst({ where: { shopifyOrderId } })
    : null;
  const existing =
    existingByShopify ??
    (await prisma.order.findFirst({
      where: { tenantId, storeId, inkhubShopId: shopId, inkhubOrderId },
    }));

  const lineData = rawItems.map((item, index) => {
    const match = lineMatches[index];
    const normalized = costs.lines[index];
    const quantity = Math.max(1, integer(item.quantity) ?? 1);
    const raw = record(item);
    const priceUsd = Number(raw.priceUsd ?? raw.price ?? raw.unitPrice ?? 0);
    return {
      listingId: match.listingId,
      listingVariantId: match.id,
      inkhubItemId: integer(item.id),
      inkhubProductId: printifyProductId(item),
      inkhubVariantId: printifyVariantId(item),
      sku: text(item.SKU ?? item.sku),
      title: itemTitle(item),
      quantity,
      priceUsd: Number.isFinite(priceUsd) ? priceUsd : 0,
      actualFulfillmentCost: money(normalized?.fulfillmentCents ?? null),
      actualShippingCost: money(normalized?.shippingCents ?? null),
      actualTaxCost: money(normalized?.taxCents ?? null),
      actualOtherCost: money(normalized?.otherCents ?? null),
      actualTotalCost: money(normalized?.totalCents ?? null),
      actualCostStatus: normalized?.status ?? "PENDING",
    };
  });

  const baseData = {
    tenantId,
    storeId,
    listingId:
      lineMatches.find((match) => match.listingId)?.listingId ?? existing?.listingId ?? null,
    shopifyOrderId,
    shopifyOrderNumber: existing?.shopifyOrderNumber ?? code,
    customerEmail: addressEmail(rawOrder) ?? existing?.customerEmail ?? null,
    totalUsd: existing?.totalUsd ?? 0,
    currency: existing?.currency ?? "USD",
    fulfillmentStatus: statusForFulfillment(inkhubStatus),
    printifyOrderId: text(rawOrder.printifyId) ?? existing?.printifyOrderId ?? null,
    printifyStatus: text(rawOrder.printifyStatus) ?? existing?.printifyStatus ?? null,
    inkhubOrderId,
    inkhubShopId: shopId,
    inkhubCode: code ?? existing?.inkhubCode ?? null,
    inkhubCreatedAt: inkhubCreatedAt ?? existing?.inkhubCreatedAt ?? null,
    inkhubUpdatedAt: inkhubUpdatedAt ?? existing?.inkhubUpdatedAt ?? null,
    inkhubSyncedAt: new Date(),
    inkhubStatus: inkhubStatus ?? existing?.inkhubStatus ?? null,
    actualFulfillmentCost: money(costs.fulfillmentCents),
    actualShippingCost: money(costs.shippingCents),
    actualTaxCost: money(costs.taxCents),
    actualOtherCost: money(costs.otherCents),
    actualTotalCost: money(costs.totalCents),
    actualCostStatus: costs.status,
  };

  await prisma.$transaction(async (tx) => {
    const order = existing
      ? await tx.order.update({ where: { id: existing.id }, data: baseData })
      : await tx.order.create({
          data: {
            ...baseData,
            createdAt: inkhubCreatedAt ?? new Date(),
          },
        });

    await tx.orderLineItem.deleteMany({ where: { orderId: order.id } });
    if (lineData.length > 0) {
      await tx.orderLineItem.createMany({
        data: lineData.map((line) => ({ ...line, orderId: order.id })),
      });
    }
  });

  return { created: !existing, orderId: inkhubOrderId };
}

export async function syncInkhubStore(input: InkhubSyncInput) {
  const store = await prisma.store.findFirst({
    where: { id: input.storeId, tenantId: input.tenantId, deletedAt: null },
    select: { id: true, inkhubShopId: true },
  });
  if (!store) throw new Error("Store not found");
  if (store.inkhubShopId !== input.shopId) {
    throw new Error("Inkhub shop mapping changed; refusing to sync stale job");
  }

  const now = new Date();
  const range = syncDateRange(input, now);
  const cutoff = range.fromDate
    ? new Date(range.fromDate)
    : new Date(now.getTime() - RECENT_SYNC_DAYS * 24 * 60 * 60 * 1000);
  const recent = input.mode === "recent";
  let page = 1;
  let pagesFetched = 0;
  let ordersSeen = 0;
  let ordersSynced = 0;
  let totalPages = 1;

  while (page <= totalPages) {
    const result = await fetchInkhubOrdersPage(
      input.tenantId,
      input.shopId,
      page,
      INKHUB_PAGE_SIZE,
      range,
    );
    pagesFetched += 1;
    totalPages = Math.max(totalPages, result.totalPages);
    ordersSeen += result.items.length;

    const syncableOrders = result.items.filter((item) => !recent || withinRecentWindow(item, cutoff));
    const listingLookup = await preloadListingMatches(input.tenantId, input.storeId, syncableOrders);
    for (const item of result.items) {
      if (recent && !withinRecentWindow(item, cutoff)) continue;
      await upsertOrder(input.tenantId, input.storeId, input.shopId, item, listingLookup);
      ordersSynced += 1;
    }

    if (result.items.length === 0) break;
    page += 1;
  }

  return { mode: input.mode, shopId: input.shopId, pagesFetched, ordersSeen, ordersSynced };
}

export { RECENT_SYNC_DAYS };
