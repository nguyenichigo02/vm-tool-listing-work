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
  orders(first: 50, after: $cursor, sortKey: CREATED_AT, query: $query) {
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

export async function previewShopifyFfmSync(params: {
  tenantId: string;
  userId: string;
  storeCode: string;
  fallbackDays?: number;
}): Promise<{
  batchId: string;
  storeCode: string;
  lastOrderNumber: number;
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

  const latest = await prisma.ffmOrder.findFirst({
    where: { tenantId: params.tenantId, storeCode, orderKind: FfmOrderKind.NORMAL },
    orderBy: [{ orderNumberInt: "desc" }, { orderDate: "desc" }],
    select: { orderNumberInt: true, orderDate: true },
  });

  const lastOrderNumber = latest?.orderNumberInt ?? 0;
  const fallbackDays = Math.min(30, Math.max(1, params.fallbackDays ?? 10));
  const sinceDate = latest?.orderDate
    ? new Date(latest.orderDate.getTime() - 24 * 60 * 60 * 1000)
    : new Date(Date.now() - fallbackDays * 24 * 60 * 60 * 1000);
  const sinceIso = sinceDate.toISOString();

  const existingOrders = await prisma.ffmOrder.findMany({
    where: {
      tenantId: params.tenantId,
      storeCode,
      orderDate: { gte: new Date(sinceDate.getTime() - 2 * 24 * 60 * 60 * 1000) },
    },
    select: { orderCodeNorm: true },
  });
  const existingSet = new Set(existingOrders.map((o) => o.orderCodeNorm));

  const queryStr = `created_at:>='${sinceIso}' -status:cancelled`;
  const rows: ShopifySyncPreviewRow[] = [];
  let cursor: string | null = null;
  let pages = 0;

  while (pages < 10) {
    pages += 1;
    const data: ShopifyOrdersGraphql = await client.graphql<ShopifyOrdersGraphql>(ORDERS_QUERY, {
      query: queryStr,
      cursor,
    });

    for (const order of data.orders.nodes) {
      if (order.cancelledAt || order.test) continue;
      const orderCodeNorm = normalizeOrderCode(order.name);
      const orderNumberInt = extractOrderNumberInt(order.name);
      if (existingSet.has(orderCodeNorm)) continue;
      if (lastOrderNumber > 0 && orderNumberInt > 0 && orderNumberInt <= lastOrderNumber) {
        continue;
      }

      const createdAt = new Date(order.createdAt);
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

        const autoFactoryCode = cfg.ckfTabName && isCkfAutoTitle(li.name) ? "CKF" : null;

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

    if (!data.orders.pageInfo.hasNextPage || !data.orders.pageInfo.endCursor) break;
    cursor = data.orders.pageInfo.endCursor;
  }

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
