import { FfmBatchStatus, FfmBatchType, FfmItemStatus, FfmOrderKind } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ensureFulfillmentDefaults } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import {
  extractOrderNumberInt,
  isCkfAutoTitle,
  isReshipOrderCode,
  isSkipShopifyItem,
  normalizeOrderCode,
  normText,
  parseItemTitle,
  toLosAngelesMonth,
} from "./normalize";
import { getFfmShopifyClient } from "./shopify";

export interface ShopifySyncPreviewRow {
  shopifyOrderId: string;
  orderCode: string;
  orderCodeNorm: string;
  orderNumberInt: number;
  orderDateIso: string;
  orderMonth: string;
  customerName: string;
  customerEmail: string;
  phone: string;
  countryCode: string;
  stateCode: string;
  address1: string;
  address2: string;
  city: string;
  zip: string;
  shopifyLineItemId: string;
  itemTitle: string;
  parsedTitle: string;
  color: string | null;
  size: string | null;
  sku: string | null;
  quantity: number;
  imageUrl: string | null;
  personalizeText: string;
  autoFactoryCode: string | null;
}

interface ShopifyOrdersGraphql {
  orders: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<{
      id: string;
      name: string;
      createdAt: string;
      cancelledAt: string | null;
      test: boolean;
      email: string | null;
      phone: string | null;
      shippingAddress: {
        name: string | null;
        phone: string | null;
        address1: string | null;
        address2: string | null;
        city: string | null;
        provinceCode: string | null;
        countryCodeV2: string | null;
        zip: string | null;
      } | null;
      lineItems: {
        nodes: Array<{
          id: string;
          name: string;
          sku: string | null;
          currentQuantity: number;
          image: { url: string } | null;
          customAttributes: Array<{ key: string; value: string | null }>;
        }>;
      };
    }>;
  };
}

const ORDERS_QUERY = `
query FfmPullOrders($query: String!, $cursor: String) {
  orders(first: 50, after: $cursor, sortKey: CREATED_AT, reverse: true, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      createdAt
      cancelledAt
      test
      email
      phone
      shippingAddress {
        name
        phone
        address1
        address2
        city
        provinceCode
        countryCodeV2
        zip
      }
      lineItems(first: 50) {
        nodes {
          id
          name
          sku
          currentQuantity
          image { url }
          customAttributes { key value }
        }
      }
    }
  }
}
`;

/**
 * Compute a safe lower-bound `created_at` timestamp for pulling new Shopify orders.
 * Never returns a future date (guards against legacy Sheet imports that carried a
 * mid-month fallback date ahead of today).
 */
export function computeSafeShopifySinceDate(params: {
  latestShopifyOrderDate?: Date | null;
  fallbackDays?: number;
  now?: Date;
}): Date {
  const nowMs = (params.now ?? new Date()).getTime();
  const fallbackDays = Math.min(30, Math.max(1, params.fallbackDays ?? 14));
  const fallbackSinceMs = nowMs - fallbackDays * 24 * 60 * 60 * 1000;
  const latestMs = params.latestShopifyOrderDate?.getTime();

  if (latestMs && Number.isFinite(latestMs) && latestMs <= nowMs) {
    const candidateMs = Math.min(latestMs - 48 * 60 * 60 * 1000, nowMs - 24 * 60 * 60 * 1000);
    return new Date(Math.max(candidateMs, nowMs - 30 * 24 * 60 * 60 * 1000));
  }
  return new Date(fallbackSinceMs);
}

export async function previewShopifyFfmSync(params: {
  tenantId: string;
  userId: string;
  storeCode: string;
  fallbackDays?: number;
}): Promise<{
  batchId: string;
  storeCode: string;
  lastOrderNumber: number;
  scannedOrders: number;
  latestFetchedOrderCode: string | null;
  orderCount: number;
  itemCount: number;
  rows: ShopifySyncPreviewRow[];
}> {
  await ensureFulfillmentDefaults(params.tenantId);
  const storeCode = params.storeCode.toUpperCase();
  const cfg = await prisma.ffmStoreConfig.findUnique({
    where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
  });
  if (!cfg) throw new Error(`Không tìm thấy store ${storeCode}.`);

  const { client } = await getFfmShopifyClient(params.tenantId, storeCode);

  const latestShopify = await prisma.ffmOrder.findFirst({
    where: {
      tenantId: params.tenantId,
      storeCode,
      orderKind: FfmOrderKind.NORMAL,
      shopifyOrderId: { not: null },
    },
    orderBy: [{ orderDate: "desc" }, { orderNumberInt: "desc" }],
    select: { orderNumberInt: true, orderDate: true },
  });

  const lastOrderNumber = latestShopify?.orderNumberInt ?? 0;
  const sinceDate = computeSafeShopifySinceDate({
    latestShopifyOrderDate: latestShopify?.orderDate ?? null,
    fallbackDays: params.fallbackDays,
  });

  const existingOrders = await prisma.ffmOrder.findMany({
    where: {
      tenantId: params.tenantId,
      storeCode,
      OR: [
        { orderDate: { gte: new Date(sinceDate.getTime() - 14 * 24 * 60 * 60 * 1000) } },
        ...(lastOrderNumber > 0
          ? [{ orderNumberInt: { gte: Math.max(0, lastOrderNumber - 1000) } }]
          : []),
      ],
    },
    select: { orderCodeNorm: true, shopifyOrderId: true },
  });
  const existingSet = new Set(existingOrders.map((o) => o.orderCodeNorm));
  const existingShopifyIds = new Set(
    existingOrders.map((o) => o.shopifyOrderId).filter((id): id is string => Boolean(id)),
  );

  // Avoid `created_at:>='...'` search-index predicates in Shopify GraphQL because
  // Shopify's search index can lag behind on high-volume stores (e.g. TM).
  // Query `status:any` sorted newest-first directly and stop in code once `createdAt < sinceDate`.
  const queryStr = "status:any";
  const rows: ShopifySyncPreviewRow[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let consecutiveOld = 0;
  let scannedOrders = 0;
  let latestFetchedOrderCode: string | null = null;
  let reachedSinceCutoff = false;

  while (pages < 20) {
    pages += 1;
    const data: ShopifyOrdersGraphql = await client.graphql<ShopifyOrdersGraphql>(ORDERS_QUERY, {
      query: queryStr,
      cursor,
    });

    for (const order of data.orders.nodes) {
      scannedOrders += 1;
      if (!latestFetchedOrderCode) {
        latestFetchedOrderCode = order.name;
      }
      const createdAt = new Date(order.createdAt);
      if (Number.isFinite(createdAt.getTime()) && createdAt.getTime() < sinceDate.getTime()) {
        reachedSinceCutoff = true;
        break;
      }
      if (order.cancelledAt || order.test) continue;
      const orderCodeNorm = normalizeOrderCode(order.name);
      const orderNumberInt = extractOrderNumberInt(order.name);
      // Deduplicate strictly by actual DB presence (`orderCodeNorm` or `shopifyOrderId`),
      // NEVER by `orderNumberInt <= lastOrderNumber` — otherwise any non-Shopify order
      // with a larger integer (e.g. RN-98636-48336 = 98636 or 19831287.39307 = 19831287)
      // poisons the watermark and permanently blocks all new Shopify orders!
      const isAlreadyImported = existingSet.has(orderCodeNorm) || existingShopifyIds.has(order.id);

      if (isAlreadyImported) {
        consecutiveOld += 1;
        continue;
      }
      consecutiveOld = 0;

      const orderMonth = toLosAngelesMonth(createdAt);
      const addr = order.shippingAddress;

      for (const li of order.lineItems.nodes) {
        if (li.currentQuantity <= 0) continue;
        if (isSkipShopifyItem(li.name)) continue;

        const parsed = parseItemTitle(li.name);
        const personalizeParts = (li.customAttributes ?? [])
          .filter((a) => a.value && a.value.trim().length > 0 && !a.key.startsWith("_"))
          .map((a) => `${a.key}: ${a.value?.trim()}`);
        const personalizeText = personalizeParts.join(" | ");

        const autoFactoryCode =
          cfg.ckfTabName && isCkfAutoTitle(li.name, { sku: li.sku, color: parsed.color })
            ? "CKF"
            : null;

        rows.push({
          shopifyOrderId: order.id,
          orderCode: order.name,
          orderCodeNorm,
          orderNumberInt,
          orderDateIso: createdAt.toISOString(),
          orderMonth,
          customerName: addr?.name?.trim() || "",
          customerEmail: order.email?.trim() || "",
          phone: addr?.phone?.trim() || order.phone?.trim() || "",
          countryCode: addr?.countryCodeV2?.trim() || "US",
          stateCode: addr?.provinceCode?.trim() || "",
          address1: addr?.address1?.trim() || "",
          address2: addr?.address2?.trim() || "",
          city: addr?.city?.trim() || "",
          zip: addr?.zip?.trim() || "",
          shopifyLineItemId: li.id,
          itemTitle: li.name,
          parsedTitle: parsed.parsedTitle,
          color: parsed.color,
          size: parsed.size,
          sku: li.sku?.trim() || null,
          quantity: li.currentQuantity,
          imageUrl: li.image?.url?.trim() || null,
          personalizeText,
          autoFactoryCode,
        });
      }
    }

    if (reachedSinceCutoff || consecutiveOld >= 50) break;
    if (!data.orders.pageInfo.hasNextPage || !data.orders.pageInfo.endCursor) break;
    cursor = data.orders.pageInfo.endCursor;
  }

  rows.sort((a, b) => {
    const dt = b.orderDateIso.localeCompare(a.orderDateIso);
    if (dt !== 0) return dt;
    return b.orderNumberInt - a.orderNumberInt;
  });

  const uniqueOrderCount = new Set(rows.map((r) => r.orderCodeNorm)).size;

  const batch = await prisma.ffmPreviewBatch.create({
    data: {
      tenantId: params.tenantId,
      userId: params.userId,
      type: FfmBatchType.FFM_SYNC,
      storeCode,
      status: FfmBatchStatus.PREVIEW,
      summaryJson: {
        storeCode,
        lastOrderNumber,
        orderCount: uniqueOrderCount,
        itemCount: rows.length,
      },
      rowsJson: rows as unknown as object,
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    },
  });

  return {
    batchId: batch.id,
    storeCode,
    lastOrderNumber,
    scannedOrders,
    latestFetchedOrderCode,
    orderCount: uniqueOrderCount,
    itemCount: rows.length,
    rows,
  };
}

export async function commitShopifyFfmSync(params: {
  tenantId: string;
  userId: string;
  batchId: string;
}): Promise<{ ordersCreated: number; itemsCreated: number; skippedDuplicates: number }> {
  const batch = await prisma.ffmPreviewBatch.findFirst({
    where: {
      id: params.batchId,
      tenantId: params.tenantId,
      type: FfmBatchType.FFM_SYNC,
    },
  });
  if (!batch) throw new Error("Không tìm thấy phiên preview FFM Sync.");
  if (batch.status !== FfmBatchStatus.PREVIEW) {
    throw new Error(`Phiên preview này đang ở trạng thái ${batch.status}, không thể ghi lại.`);
  }
  const storeCode = batch.storeCode ?? "";

  return withFulfillmentLock(`${params.tenantId}:ffm_sync:${storeCode}`, 30_000, async () => {
    const cfg = await prisma.ffmStoreConfig.findUnique({
      where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
    });
    if (!cfg) throw new Error(`Không tìm thấy cấu hình store ${storeCode}.`);

    const factories = await prisma.ffmFactory.findMany({
      where: { tenantId: params.tenantId, isActive: true },
    });
    const factoryByCode = new Map(factories.map((f) => [f.code, f]));

    const rows = (batch.rowsJson as unknown as ShopifySyncPreviewRow[]) ?? [];
    const grouped = new Map<string, ShopifySyncPreviewRow[]>();
    for (const r of rows) {
      const list = grouped.get(r.orderCodeNorm) ?? [];
      list.push(r);
      grouped.set(r.orderCodeNorm, list);
    }

    let ordersCreated = 0;
    let itemsCreated = 0;
    let skippedDuplicates = 0;

    for (const [orderCodeNorm, orderRows] of grouped.entries()) {
      const first = orderRows[0];
      const orderKind = isReshipOrderCode(first.orderCode)
        ? FfmOrderKind.RESHIP
        : FfmOrderKind.NORMAL;

      const exists = await prisma.ffmOrder.findUnique({
        where: {
          ffm_orders_tenant_store_code_kind_key: {
            tenantId: params.tenantId,
            storeCode,
            orderCodeNorm,
            orderKind,
          },
        },
        select: { id: true },
      });
      if (exists) {
        skippedDuplicates += 1;
        continue;
      }

      const shopifyTotalQty = orderRows.reduce((sum, r) => sum + (r.quantity || 1), 0);

      await prisma.ffmOrder.create({
        data: {
          tenantId: params.tenantId,
          storeConfigId: cfg.id,
          storeCode,
          orderCode: first.orderCode,
          orderCodeNorm,
          orderNumberInt: first.orderNumberInt,
          orderKind,
          shopifyOrderId: first.shopifyOrderId,
          shopifyTotalQty,
          orderMonth: first.orderMonth,
          orderDate: new Date(first.orderDateIso),
          customerName: first.customerName,
          customerEmail: first.customerEmail || null,
          phone: first.phone || null,
          countryCode: first.countryCode || "US",
          stateCode: first.stateCode || null,
          address1: first.address1,
          address2: first.address2 || null,
          city: first.city,
          zip: first.zip,
          createdBy: params.userId,
          items: {
            create: orderRows.map((item, idx) => {
              const autoFac = item.autoFactoryCode
                ? (factoryByCode.get(item.autoFactoryCode) ?? null)
                : null;
              return {
                tenantId: params.tenantId,
                lineIndex: idx,
                shopifyLineItemId: item.shopifyLineItemId,
                factoryId: autoFac?.id ?? null,
                factoryCode: autoFac?.code ?? null,
                status: autoFac ? FfmItemStatus.ROUTED : FfmItemStatus.NEW,
                itemTitle: item.itemTitle,
                parsedTitle: item.parsedTitle,
                color: item.color,
                size: item.size,
                sku: item.sku,
                quantity: item.quantity,
                imageUrl: item.imageUrl ?? null,
                personalizeText: item.personalizeText || null,
                updatedBy: params.userId,
              };
            }),
          },
        },
      });

      ordersCreated += 1;
      itemsCreated += orderRows.length;
    }

    await prisma.ffmPreviewBatch.update({
      where: { id: batch.id },
      data: {
        status: FfmBatchStatus.COMMITTED,
        committedAt: new Date(),
      },
    });

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        batchId: batch.id,
        userId: params.userId,
        module: "FFM_SYNC",
        storeCode,
        level: "INFO",
        resultCode: "COMMITTED",
        message: `Đã kéo ${ordersCreated} đơn (${itemsCreated} dòng item) cho store ${storeCode}, bỏ qua ${skippedDuplicates} đơn trùng.`,
        metaJson: { ordersCreated, itemsCreated, skippedDuplicates },
      },
    });

    return { ordersCreated, itemsCreated, skippedDuplicates };
  });
}

/**
 * Backfill real Shopify `orderDate`, `orderMonth`, `shopifyOrderId`, `shopifyTotalQty`,
 * and line-item thumbnail `imageUrl` for existing orders (e.g., orders imported from the
 * legacy Sheet that carried a placeholder date and had no image URLs).
 */
export async function enrichExistingOrdersFromShopify(params: {
  tenantId: string;
  userId: string;
  storeCode: string;
  daysBack?: number;
}): Promise<{
  storeCode: string;
  scannedOrders: number;
  ordersUpdated: number;
  itemsUpdated: number;
  itemsCreated: number;
}> {
  await ensureFulfillmentDefaults(params.tenantId);
  const storeCode = params.storeCode.toUpperCase();

  return withFulfillmentLock(`${params.tenantId}:ffm_enrich:${storeCode}`, 60_000, async () => {
    const [{ client }, cfg, factories] = await Promise.all([
      getFfmShopifyClient(params.tenantId, storeCode),
      prisma.ffmStoreConfig.findUnique({
        where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
      }),
      prisma.ffmFactory.findMany({
        where: { tenantId: params.tenantId, isActive: true },
      }),
    ]);
    const factoryByCode = new Map(factories.map((f) => [f.code, f]));

    const daysBack = Math.min(60, Math.max(1, params.daysBack ?? 21));
    const sinceIso = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000).toISOString();
    const queryStr = `created_at:>='${sinceIso}' status:any`;
    const cancelledShopifyNorms = new Set<string>();

    const fetched = new Map<
      string,
      {
        shopifyOrderId: string;
        orderDate: Date;
        orderMonth: string;
        shopifyTotalQty: number;
        lineItems: Array<{
          id: string;
          name: string;
          nameNorm: string;
          parsedTitle: string;
          parsedTitleNorm: string;
          color: string | null;
          size: string | null;
          sku: string | null;
          quantity: number;
          imageUrl: string | null;
          personalizeText: string | null;
          autoFactoryCode: string | null;
        }>;
      }
    >();

    let cursor: string | null = null;
    let pages = 0;
    while (pages < 20) {
      pages += 1;
      const data: ShopifyOrdersGraphql = await client.graphql<ShopifyOrdersGraphql>(ORDERS_QUERY, {
        query: queryStr,
        cursor,
      });

      for (const order of data.orders.nodes) {
        if (order.test) continue;
        const orderCodeNorm = normalizeOrderCode(order.name);
        if (!orderCodeNorm) continue;
        if (order.cancelledAt) {
          cancelledShopifyNorms.add(orderCodeNorm);
          continue;
        }
        const createdAt = new Date(order.createdAt);
        const validLines = order.lineItems.nodes.filter(
          (li) => li.currentQuantity > 0 && !isSkipShopifyItem(li.name),
        );
        const shopifyTotalQty = validLines.reduce((sum, li) => sum + (li.currentQuantity || 1), 0);

        fetched.set(orderCodeNorm, {
          shopifyOrderId: order.id,
          orderDate: createdAt,
          orderMonth: toLosAngelesMonth(createdAt),
          shopifyTotalQty,
          lineItems: validLines.map((li) => {
            const parsed = parseItemTitle(li.name);
            const personalizeParts = (li.customAttributes ?? [])
              .filter((a) => a.value && a.value.trim().length > 0 && !a.key.startsWith("_"))
              .map((a) => `${a.key}: ${a.value?.trim()}`);
            return {
              id: li.id,
              name: li.name,
              nameNorm: normText(li.name),
              parsedTitle: parsed.parsedTitle,
              parsedTitleNorm: normText(parsed.parsedTitle),
              color: parsed.color,
              size: parsed.size,
              sku: li.sku?.trim() || null,
              quantity: li.currentQuantity,
              imageUrl: li.image?.url?.trim() || null,
              personalizeText: personalizeParts.join(" | ") || null,
              autoFactoryCode:
                cfg?.ckfTabName && isCkfAutoTitle(li.name, { sku: li.sku, color: parsed.color })
                  ? "CKF"
                  : null,
            };
          }),
        });
      }

      if (!data.orders.pageInfo.hasNextPage || !data.orders.pageInfo.endCursor) break;
      cursor = data.orders.pageInfo.endCursor;
    }

    // Mark any existing NORMAL orders that were subsequently cancelled on Shopify as CANCELLED
    // and clear unshipped non-manual costs so they never inflate monthly FF cost reports.
    let cancelledItemsUpdated = 0;
    if (cancelledShopifyNorms.size > 0) {
      const cancelRes = await prisma.ffmOrderItem.updateMany({
        where: {
          tenantId: params.tenantId,
          status: { not: FfmItemStatus.CANCELLED },
          OR: [{ costSource: null }, { costSource: { not: "MANUAL" } }],
          order: {
            tenantId: params.tenantId,
            storeCode,
            orderKind: FfmOrderKind.NORMAL,
            orderCodeNorm: { in: Array.from(cancelledShopifyNorms) },
          },
        },
        data: {
          status: FfmItemStatus.CANCELLED,
          baseCost: null,
          shippingCost: null,
          totalCost: null,
          costSource: null,
          costUpdatedAt: null,
          updatedBy: params.userId,
          version: { increment: 1 },
        },
      });
      cancelledItemsUpdated = cancelRes.count;
    }

    if (fetched.size === 0) {
      return {
        storeCode,
        scannedOrders: cancelledShopifyNorms.size,
        ordersUpdated: 0,
        itemsUpdated: cancelledItemsUpdated,
        itemsCreated: 0,
      };
    }

    const dbOrders = await prisma.ffmOrder.findMany({
      where: {
        tenantId: params.tenantId,
        storeCode,
        orderCodeNorm: { in: Array.from(fetched.keys()) },
      },
      include: {
        items: {
          orderBy: { lineIndex: "asc" },
          select: {
            id: true,
            lineIndex: true,
            status: true,
            quantity: true,
            sku: true,
            itemTitle: true,
            parsedTitle: true,
            imageUrl: true,
            shopifyLineItemId: true,
          },
        },
      },
    });

    let ordersUpdated = 0;
    let itemsUpdated = 0;
    let itemsCreated = 0;

    for (const dbOrder of dbOrders) {
      const sh = fetched.get(dbOrder.orderCodeNorm);
      if (!sh) continue;

      const dateDiffMs = Math.abs(dbOrder.orderDate.getTime() - sh.orderDate.getTime());
      const needsOrderUpdate =
        !dbOrder.shopifyOrderId ||
        dbOrder.shopifyTotalQty !== sh.shopifyTotalQty ||
        dbOrder.orderMonth !== sh.orderMonth ||
        dateDiffMs > 60_000;

      if (needsOrderUpdate) {
        await prisma.ffmOrder.update({
          where: { id: dbOrder.id },
          data: {
            shopifyOrderId: sh.shopifyOrderId,
            orderDate: sh.orderDate,
            orderMonth: sh.orderMonth,
            shopifyTotalQty: sh.shopifyTotalQty,
          },
        });
        ordersUpdated += 1;
      }

      const usedLineIds = new Set<string>();
      for (const dbItem of dbOrder.items) {
        if (dbItem.shopifyLineItemId) {
          usedLineIds.add(dbItem.shopifyLineItemId);
        }
      }

      for (let i = 0; i < dbOrder.items.length; i += 1) {
        const dbItem = dbOrder.items[i];
        const dbTitleNorm = normText(dbItem.itemTitle);
        const dbParsedNorm = normText(dbItem.parsedTitle);

        const matchedLine = dbItem.shopifyLineItemId
          ? sh.lineItems.find((li) => li.id === dbItem.shopifyLineItemId)
          : (sh.lineItems.find((li) => !usedLineIds.has(li.id) && li.nameNorm === dbTitleNorm) ??
            sh.lineItems.find(
              (li) => !usedLineIds.has(li.id) && li.parsedTitleNorm === dbParsedNorm,
            ) ??
            sh.lineItems.find((li) => !usedLineIds.has(li.id)));

        if (!matchedLine) continue;
        usedLineIds.add(matchedLine.id);

        const nextImage = dbItem.imageUrl ?? matchedLine.imageUrl;
        const nextLineId = dbItem.shopifyLineItemId ?? matchedLine.id;
        const nextSku = dbItem.sku ?? matchedLine.sku;
        if (
          nextImage === dbItem.imageUrl &&
          nextLineId === dbItem.shopifyLineItemId &&
          nextSku === dbItem.sku
        ) {
          continue;
        }

        await prisma.ffmOrderItem.update({
          where: { id: dbItem.id },
          data: {
            imageUrl: nextImage,
            shopifyLineItemId: nextLineId,
            sku: nextSku,
          },
        });
        itemsUpdated += 1;
      }

      // Backfill missing Shopify line items (e.g. legacy Sheet only had 1 of 3 items)
      const dbActiveQty = dbOrder.items
        .filter((it) => it.status !== FfmItemStatus.CANCELLED)
        .reduce((sum, it) => sum + (it.quantity || 1), 0);

      if (dbActiveQty < sh.shopifyTotalQty) {
        let nextLineIndex = dbOrder.items.reduce((max, it) => Math.max(max, it.lineIndex), -1) + 1;

        for (const li of sh.lineItems) {
          if (usedLineIds.has(li.id)) continue;
          const autoFac = li.autoFactoryCode
            ? (factoryByCode.get(li.autoFactoryCode) ?? null)
            : null;
          await prisma.ffmOrderItem.create({
            data: {
              tenantId: params.tenantId,
              orderId: dbOrder.id,
              lineIndex: nextLineIndex,
              shopifyLineItemId: li.id,
              factoryId: autoFac?.id ?? null,
              factoryCode: autoFac?.code ?? null,
              status: autoFac ? FfmItemStatus.ROUTED : FfmItemStatus.NEW,
              itemTitle: li.name,
              parsedTitle: li.parsedTitle,
              color: li.color,
              size: li.size,
              sku: li.sku,
              quantity: li.quantity,
              imageUrl: li.imageUrl,
              personalizeText: li.personalizeText,
              updatedBy: params.userId,
            },
          });
          nextLineIndex += 1;
          itemsCreated += 1;
        }
      }
    }

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        userId: params.userId,
        module: "FFM_ENRICH",
        storeCode,
        level: "INFO",
        resultCode: "SUCCESS",
        message: `Làm giàu từ Shopify (${storeCode}, ${daysBack} ngày): quét ${fetched.size} đơn, cập nhật ${ordersUpdated} đơn, cập nhật ảnh ${itemsUpdated} dòng, bổ sung ${itemsCreated} dòng item còn thiếu.`,
        metaJson: {
          scannedOrders: fetched.size,
          ordersUpdated,
          itemsUpdated,
          itemsCreated,
          daysBack,
        },
      },
    });

    return {
      storeCode,
      scannedOrders: fetched.size,
      ordersUpdated,
      itemsUpdated,
      itemsCreated,
    };
  });
}
