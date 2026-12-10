import { FfmIssueTag, FfmItemStatus } from "@prisma/client";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { normalizeInkhubOrderCosts } from "@/lib/inkhub/costs";
import { fetchInkhubOrdersPage, fetchInkhubShopStats } from "@/lib/inkhub/orders-client";
import { ensureFulfillmentDefaults, getTenantSheetsContext } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import { isColorMatch, normalizeOrderCode, normText, resolveFactory } from "./normalize";

type JsonRecord = Record<string, unknown>;

function asRec(v: unknown): JsonRecord {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as JsonRecord) : {};
}

function asStr(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

function centsToDollars(cents: number | null | undefined): number | null {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return null;
  return Math.round(cents) / 100;
}

function parseMoney(raw: string | number | null | undefined): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null;
  const cleaned = String(raw ?? "")
    .replace(/[$,\s]/g, "")
    .trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

const INKHUB_CANCELLED = new Set(["canceled", "cancelled", "refunded"]);
const INKHUB_DONE_STATUSES = new Set([
  "fulfilled",
  "shipped",
  "delivered",
  "complete",
  "completed",
  "printing",
  "in-production",
  "in_production",
  "ready-to-ship",
  "ready_to_ship",
  "partially-fulfilled",
  "partial",
  "processing",
  "sent-to-production",
]);

function extractInkhubOrderCode(raw: JsonRecord): string {
  const candidates = [raw.shopOrderLabel, raw.orderCode, raw.externalId, raw.label, raw.name];
  for (const c of candidates) {
    const s = asStr(c);
    if (s) return s;
  }
  return "";
}

function extractInkhubPrinter(raw: JsonRecord): string {
  const printerObj = asRec(raw.printer);
  const candidates = [
    raw.printerName,
    printerObj.name,
    printerObj.label,
    typeof raw.printer === "string" ? raw.printer : "",
    raw.provider,
    raw.fulfillmentProvider,
  ];
  for (const c of candidates) {
    const s = asStr(c);
    if (s) return s;
  }
  return "";
}

function extractInkhubTracking(raw: JsonRecord): string {
  const shipments = Array.isArray(raw.shipments) ? raw.shipments : [];
  for (const sh of shipments) {
    const rec = asRec(sh);
    const num = asStr(rec.trackingNumber ?? rec.trackingCode ?? rec.tracking_number);
    if (num) return num;
  }
  return asStr(raw.trackingNumber ?? raw.trackingId ?? raw.trackingCode);
}

/**
 * 1. Live InkHub API Sync:
 * Fetches recent orders directly from InkHub API, auto-updates FFM Master
 * factory + status (FF_DONE / TRACKING_UPDATED) + tracking + costs, and flags
 * missing items when InkHub received fewer items than Shopify.
 */
export async function syncInkhubLiveToFfm(params: {
  tenantId: string;
  userId: string;
  daysBack?: number;
  storeCode?: string;
}): Promise<{
  shopsScanned: number;
  inkhubOrdersRead: number;
  matchedOrders: number;
  itemsUpdated: number;
  costsUpdated: number;
  missingItemFlagged: number;
}> {
  await ensureFulfillmentDefaults(params.tenantId);
  const daysBack = Math.min(60, Math.max(1, params.daysBack ?? 21));
  const targetStore = params.storeCode?.trim().toUpperCase() || undefined;

  return withFulfillmentLock(
    `${params.tenantId}:inkhub_live_sync:${targetStore ?? "ALL"}`,
    90_000,
    async () => {
      const [factories, storeConfigs, shopStats] = await Promise.all([
        prisma.ffmFactory.findMany({ where: { tenantId: params.tenantId, isActive: true } }),
        prisma.ffmStoreConfig.findMany({ where: { tenantId: params.tenantId } }),
        fetchInkhubShopStats(params.tenantId),
      ]);

      // Map InkHub shopId -> FFM storeCode if aliases match
      const resolveStoreCode = (shopLabel: string): string | null => {
        const nl = normText(shopLabel);
        for (const cfg of storeConfigs) {
          if (normText(cfg.code) === nl || normText(cfg.label) === nl) return cfg.code;
          if (cfg.inkhubAliases.some((a) => nl.includes(normText(a)))) return cfg.code;
        }
        return null;
      };

      const targetShops = shopStats.filter((s) => {
        if (!targetStore) return true;
        return resolveStoreCode(s.label) === targetStore;
      });

      const fromDate = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

      // Preload candidate FFM orders within window (+14 days buffer)
      const ffmSince = new Date(Date.now() - (daysBack + 21) * 24 * 60 * 60 * 1000);
      const ffmOrders = await prisma.ffmOrder.findMany({
        where: {
          tenantId: params.tenantId,
          orderDate: { gte: ffmSince },
          ...(targetStore ? { storeCode: targetStore } : {}),
        },
        include: { items: { orderBy: { lineIndex: "asc" } } },
      });

      const ordersByNorm = new Map<string, typeof ffmOrders>();
      for (const o of ffmOrders) {
        const list = ordersByNorm.get(o.orderCodeNorm) ?? [];
        list.push(o);
        ordersByNorm.set(o.orderCodeNorm, list);
      }

      let inkhubOrdersRead = 0;
      let matchedOrders = 0;
      let itemsUpdated = 0;
      let costsUpdated = 0;
      let missingItemFlagged = 0;

      for (const shop of targetShops) {
        const mappedStore = resolveStoreCode(shop.label);
        let page = 1;
        let totalPages = 1;

        while (page <= totalPages && page <= 15) {
          const res = await fetchInkhubOrdersPage(params.tenantId, shop.id, page, 100, {
            fromDate,
          });
          totalPages = res.totalPages;
          page += 1;

          for (const raw of res.items) {
            inkhubOrdersRead += 1;
            const statusRaw = normText(asStr(raw.status));
            if (INKHUB_CANCELLED.has(statusRaw)) continue;

            const codeRaw = extractInkhubOrderCode(raw);
            const codeNorm = normalizeOrderCode(codeRaw);
            if (!codeNorm) continue;

            const candidates = ordersByNorm.get(codeNorm) ?? [];
            const ffmOrder =
              (mappedStore ? candidates.find((c) => c.storeCode === mappedStore) : candidates[0]) ??
              candidates[0];
            if (!ffmOrder) continue;

            matchedOrders += 1;

            const printerRaw = extractInkhubPrinter(raw);
            const factory = resolveFactory(printerRaw, factories);
            const tracking = extractInkhubTracking(raw);
            const isDone = INKHUB_DONE_STATUSES.has(statusRaw) || Boolean(tracking);

            const normalizedCosts = normalizeInkhubOrderCosts(raw);
            const inkItems = Array.isArray(raw.items) ? (raw.items as JsonRecord[]) : [];
            const inkTotalQty = inkItems.reduce(
              (sum, it) => sum + Math.max(1, Number(it.quantity ?? 1) || 1),
              0,
            );

            // Match InkHub line items to FFM items
            const matchedIds = new Set<string>();
            const lineCostByItemId = new Map<
              string,
              { base: number | null; ship: number | null; total: number | null }
            >();

            if (inkItems.length > 0 && ffmOrder.items.length > 0) {
              for (let idx = 0; idx < inkItems.length; idx++) {
                const inkIt = inkItems[idx];
                const inkSku = normText(asStr(inkIt.SKU ?? inkIt.sku));
                const lineCost = normalizedCosts.lines[idx];

                const match =
                  ffmOrder.items.find((fi) => {
                    if (matchedIds.has(fi.id)) return false;
                    if (fi.sku && inkSku && normText(fi.sku) === inkSku) return true;
                    if (fi.color && inkSku && isColorMatch(fi.color, inkSku)) return true;
                    return false;
                  }) ?? ffmOrder.items.find((fi) => !matchedIds.has(fi.id));

                if (match) {
                  matchedIds.add(match.id);
                  if (lineCost && lineCost.totalCents !== null) {
                    lineCostByItemId.set(match.id, {
                      base: centsToDollars(lineCost.fulfillmentCents),
                      ship: centsToDollars(lineCost.shippingCents),
                      total: centsToDollars(lineCost.totalCents),
                    });
                  }
                }
              }
            } else {
              for (const fi of ffmOrder.items) {
                matchedIds.add(fi.id);
              }
            }

            // If order-level cost exists but per-line cost wasn't populated, distribute evenly across matched items
            if (
              lineCostByItemId.size === 0 &&
              normalizedCosts.totalCents !== null &&
              matchedIds.size > 0
            ) {
              const count = matchedIds.size;
              const perTotal = Math.round(normalizedCosts.totalCents / count) / 100;
              const perBase =
                normalizedCosts.fulfillmentCents !== null
                  ? Math.round(normalizedCosts.fulfillmentCents / count) / 100
                  : null;
              const perShip =
                normalizedCosts.shippingCents !== null
                  ? Math.round(normalizedCosts.shippingCents / count) / 100
                  : null;
              for (const id of matchedIds) {
                lineCostByItemId.set(id, { base: perBase, ship: perShip, total: perTotal });
              }
            }

            for (const item of ffmOrder.items) {
              if (!matchedIds.has(item.id)) continue;
              if (item.status === FfmItemStatus.CANCELLED) continue;

              const nextStatus =
                tracking && item.status !== FfmItemStatus.TRACKING_UPDATED
                  ? FfmItemStatus.TRACKING_UPDATED
                  : isDone &&
                      (item.status === FfmItemStatus.NEW ||
                        item.status === FfmItemStatus.ROUTED ||
                        item.status === FfmItemStatus.PENDING)
                    ? FfmItemStatus.FF_DONE
                    : item.status;

              const cost = lineCostByItemId.get(item.id);
              const shouldUpdateFactory = Boolean(factory && !item.factoryCode);
              const shouldUpdateStatus = nextStatus !== item.status;
              const shouldUpdateTracking = Boolean(tracking && !item.trackingNumber);
              const shouldUpdateCost = Boolean(
                cost && cost.total !== null && cost.total > 0 && item.costSource !== "MANUAL",
              );

              if (
                !shouldUpdateFactory &&
                !shouldUpdateStatus &&
                !shouldUpdateTracking &&
                !shouldUpdateCost
              ) {
                continue;
              }

              await prisma.ffmOrderItem.update({
                where: { id: item.id },
                data: {
                  ...(shouldUpdateFactory && factory
                    ? { factoryId: factory.id, factoryCode: factory.code }
                    : {}),
                  ...(shouldUpdateStatus ? { status: nextStatus } : {}),
                  ...(shouldUpdateTracking ? { trackingNumber: tracking } : {}),
                  ...(shouldUpdateCost && cost
                    ? {
                        baseCost: cost.base,
                        shippingCost: cost.ship,
                        totalCost: cost.total,
                        costSource: "INKHUB",
                        costUpdatedAt: new Date(),
                      }
                    : {}),
                  ...(item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC ? { issueTag: null } : {}),
                  updatedBy: params.userId,
                  version: { increment: 1 },
                },
              });

              itemsUpdated += 1;
              if (shouldUpdateCost) costsUpdated += 1;
            }

            // Missing-item audit: InkHub received fewer items than Shopify order total
            const expectedQty =
              ffmOrder.shopifyTotalQty ??
              ffmOrder.items.reduce((s, it) => s + (it.quantity || 1), 0);

            if (inkTotalQty > 0 && inkTotalQty < expectedQty) {
              for (const item of ffmOrder.items) {
                if (matchedIds.has(item.id)) continue;
                if (
                  item.status === FfmItemStatus.FF_DONE ||
                  item.status === FfmItemStatus.TRACKING_UPDATED ||
                  item.status === FfmItemStatus.CANCELLED
                ) {
                  continue;
                }
                if (item.issueTag !== FfmIssueTag.MISSING_ITEM_SYNC) {
                  const notePrefix = `Thiếu item trên InkHub (${inkTotalQty}/${expectedQty}) — kiểm tra SKU/Printify`;
                  await prisma.ffmOrderItem.update({
                    where: { id: item.id },
                    data: {
                      issueTag: FfmIssueTag.MISSING_ITEM_SYNC,
                      factoryNote: item.factoryNote
                        ? item.factoryNote.includes("Thiếu item trên InkHub")
                          ? item.factoryNote
                          : `${notePrefix} | ${item.factoryNote}`
                        : notePrefix,
                      updatedBy: params.userId,
                      version: { increment: 1 },
                    },
                  });
                  missingItemFlagged += 1;
                }
              }
            }
          }
        }
      }

      await prisma.ffmSyncLog.create({
        data: {
          tenantId: params.tenantId,
          userId: params.userId,
          module: "INKHUB_LIVE_SYNC",
          storeCode: targetStore ?? "ALL",
          level: "INFO",
          resultCode: "SUCCESS",
          message: `Sync InkHub Live (${targetShops.length} shop): đọc ${inkhubOrdersRead} đơn, khớp ${matchedOrders} đơn, cập nhật ${itemsUpdated} dòng (+${costsUpdated} cost, ${missingItemFlagged} cảnh báo thiếu item).`,
          metaJson: {
            shopsScanned: targetShops.length,
            inkhubOrdersRead,
            matchedOrders,
            itemsUpdated,
            costsUpdated,
            missingItemFlagged,
          },
        },
      });

      return {
        shopsScanned: targetShops.length,
        inkhubOrdersRead,
        matchedOrders,
        itemsUpdated,
        costsUpdated,
        missingItemFlagged,
      };
    },
  );
}

/**
 * 2. Sync CKF costs directly from CKF Google Sheet (Column Y: "Total amount").
 */
export async function syncCkfCostsFromSheet(params: {
  tenantId: string;
  userId: string;
  storeCode?: string;
}): Promise<{ storesScanned: number; costsUpdated: number; rowsRead: number }> {
  await ensureFulfillmentDefaults(params.tenantId);
  const targetStore = params.storeCode?.trim().toUpperCase() || undefined;

  return withFulfillmentLock(
    `${params.tenantId}:ckf_cost_sync:${targetStore ?? "ALL"}`,
    60_000,
    async () => {
      const { client, cred } = await getTenantSheetsContext(params.tenantId);
      const stores = await prisma.ffmStoreConfig.findMany({
        where: {
          tenantId: params.tenantId,
          isActive: true,
          ckfTabName: { not: null },
          ...(targetStore ? { code: targetStore } : {}),
        },
      });

      let rowsRead = 0;
      let costsUpdated = 0;

      for (const store of stores) {
        if (!store.ckfTabName) continue;
        const rows = await client.readRange(cred.ckfSheetId, `'${store.ckfTabName}'!A1:Z`);
        if (rows.length < 2) continue;

        // Detect header row (row 0 or row 1)
        const headerIdx = rows[0].some((c) => normText(c).includes("total amount")) ? 0 : 1;
        const headers = (rows[headerIdx] ?? []).map((h) => normText(h));
        const orderCol = (() => {
          const found = headers.findIndex((h) => h.includes("order") && !h.includes("date"));
          return found >= 0 ? found : 1; // Col B fallback
        })();
        const totalCol = (() => {
          const found = headers.findIndex((h) => h.includes("total amount"));
          return found >= 0 ? found : 24; // Col Y (index 24)
        })();

        const costByOrder = new Map<string, number>();
        for (let r = headerIdx + 1; r < rows.length; r++) {
          const row = rows[r];
          const codeNorm = normalizeOrderCode(row[orderCol]);
          const amount = parseMoney(row[totalCol]);
          if (!codeNorm || amount === null || amount <= 0) continue;
          rowsRead += 1;
          costByOrder.set(codeNorm, (costByOrder.get(codeNorm) ?? 0) + amount);
        }

        if (costByOrder.size === 0) continue;

        const orders = await prisma.ffmOrder.findMany({
          where: {
            tenantId: params.tenantId,
            storeCode: store.code,
            orderCodeNorm: { in: [...costByOrder.keys()] },
          },
          include: { items: true },
        });

        for (const order of orders) {
          const totalAmount = costByOrder.get(order.orderCodeNorm);
          if (!totalAmount) continue;

          const ckfItems = order.items.filter(
            (it) =>
              it.status !== FfmItemStatus.CANCELLED &&
              (it.factoryCode === "CKF" || order.items.length === 1),
          );
          if (ckfItems.length === 0) continue;

          const perItem = Math.round((totalAmount / ckfItems.length) * 100) / 100;
          for (const item of ckfItems) {
            if (item.costSource === "MANUAL") continue;
            if (Number(item.totalCost ?? 0) === perItem && item.costSource === "CKF_SHEET") {
              continue;
            }
            await prisma.ffmOrderItem.update({
              where: { id: item.id },
              data: {
                totalCost: perItem,
                costSource: "CKF_SHEET",
                costUpdatedAt: new Date(),
                updatedBy: params.userId,
                version: { increment: 1 },
              },
            });
            costsUpdated += 1;
          }
        }
      }

      await prisma.ffmSyncLog.create({
        data: {
          tenantId: params.tenantId,
          userId: params.userId,
          module: "CKF_COST_SYNC",
          storeCode: targetStore ?? "ALL",
          level: "INFO",
          resultCode: "SUCCESS",
          message: `Sync Cost CKF (${stores.length} store): đọc ${rowsRead} dòng có Total amount, cập nhật ${costsUpdated} item.`,
          metaJson: { storesScanned: stores.length, rowsRead, costsUpdated },
        },
      });

      return { storesScanned: stores.length, costsUpdated, rowsRead };
    },
  );
}

/**
 * 3. Sync Merchize Direct API costs for Merchize items not fulfilled via InkHub.
 */
export async function syncMerchizeCostsFromApi(params: {
  tenantId: string;
  userId: string;
  orderMonth: string;
  storeCode?: string;
}): Promise<{ queriedOrders: number; costsUpdated: number }> {
  await ensureFulfillmentDefaults(params.tenantId);
  const targetStore = params.storeCode?.trim().toUpperCase() || undefined;

  return withFulfillmentLock(
    `${params.tenantId}:merchize_cost_sync:${params.orderMonth}:${targetStore ?? "ALL"}`,
    60_000,
    async () => {
      const cred = await prisma.ffmGoogleCredential.findUnique({
        where: { tenantId: params.tenantId },
      });
      if (!cred?.merchizeApiTokenEnc) {
        throw new Error(
          "Chưa cấu hình Merchize Access Token. Vui lòng vào tab Cấu hình để nhập token Merchize.",
        );
      }

      const token = decrypt(Buffer.from(cred.merchizeApiTokenEnc)).trim();
      const baseUrl = (
        cred.merchizeApiUrl?.trim() ||
        "https://bo-group-1-2.merchize.com/bo-api/order/external/orders/list"
      ).replace(/\/$/, "");

      // Find MERCHIZE items missing cost (not from InkHub)
      const candidates = await prisma.ffmOrderItem.findMany({
        where: {
          tenantId: params.tenantId,
          factoryCode: "MERCHIZE",
          status: { not: FfmItemStatus.CANCELLED },
          OR: [{ totalCost: null }, { totalCost: 0 }],
          order: {
            tenantId: params.tenantId,
            orderMonth: params.orderMonth,
            ...(targetStore ? { storeCode: targetStore } : {}),
          },
        },
        include: { order: true },
      });

      if (candidates.length === 0) {
        return { queriedOrders: 0, costsUpdated: 0 };
      }

      const byOrderCode = new Map<string, typeof candidates>();
      for (const item of candidates) {
        const key = item.order.orderCodeNorm;
        const list = byOrderCode.get(key) ?? [];
        list.push(item);
        byOrderCode.set(key, list);
      }

      const orderCodes = [...byOrderCode.keys()];
      let costsUpdated = 0;

      // Query in chunks of 50
      for (let i = 0; i < orderCodes.length; i += 50) {
        const chunk = orderCodes.slice(i, i + 50);
        const resp = await fetch(baseUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            codes: chunk,
            limit: 100,
          }),
        });

        if (!resp.ok) {
          const text = await resp.text();
          throw new Error(`Merchize API lỗi (${resp.status}): ${text.slice(0, 200)}`);
        }

        const payload = asRec(await resp.json());
        const dataRec = asRec(payload.data);
        const ordersList = (
          Array.isArray(dataRec.orders)
            ? dataRec.orders
            : Array.isArray(payload.orders)
              ? payload.orders
              : Array.isArray(payload.data)
                ? payload.data
                : []
        ) as JsonRecord[];

        for (const mo of ordersList) {
          const codeNorm = normalizeOrderCode(
            asStr(mo.code ?? mo.external_number ?? mo.order_code ?? mo.name),
          );
          const items = byOrderCode.get(codeNorm);
          if (!items || items.length === 0) continue;

          const total = parseMoney(
            (mo.fulfillment_cost ?? mo.total_cost ?? mo.total_price ?? mo.total) as
              | string
              | number
              | null,
          );
          const shipping = parseMoney(
            (mo.shipping_cost ?? mo.shipping_fee) as string | number | null,
          );
          const base =
            parseMoney((mo.base_cost ?? mo.subtotal) as string | number | null) ??
            (total !== null && shipping !== null
              ? Math.max(0, Math.round((total - shipping) * 100) / 100)
              : null);

          if (total === null || total <= 0) continue;

          const perTotal = Math.round((total / items.length) * 100) / 100;
          const perBase = base !== null ? Math.round((base / items.length) * 100) / 100 : null;
          const perShip =
            shipping !== null ? Math.round((shipping / items.length) * 100) / 100 : null;

          for (const item of items) {
            await prisma.ffmOrderItem.update({
              where: { id: item.id },
              data: {
                baseCost: perBase,
                shippingCost: perShip,
                totalCost: perTotal,
                costSource: "MERCHIZE_API",
                costUpdatedAt: new Date(),
                updatedBy: params.userId,
                version: { increment: 1 },
              },
            });
            costsUpdated += 1;
          }
        }
      }

      await prisma.ffmSyncLog.create({
        data: {
          tenantId: params.tenantId,
          userId: params.userId,
          module: "MERCHIZE_COST_SYNC",
          storeCode: targetStore ?? "ALL",
          level: "INFO",
          resultCode: "SUCCESS",
          message: `Sync Cost Merchize API (${params.orderMonth}): kiểm tra ${orderCodes.length} đơn, cập nhật ${costsUpdated} item.`,
          metaJson: { queriedOrders: orderCodes.length, costsUpdated },
        },
      });

      return { queriedOrders: orderCodes.length, costsUpdated };
    },
  );
}

/**
 * 4. Monthly Cost Summary Report (by Store, by Factory, and Missing Cost audit list).
 */
export async function getMonthlyCostReport(params: {
  tenantId: string;
  orderMonth: string;
  storeCode?: string;
}) {
  await ensureFulfillmentDefaults(params.tenantId);
  const targetStore = params.storeCode?.trim().toUpperCase() || undefined;

  const items = await prisma.ffmOrderItem.findMany({
    where: {
      tenantId: params.tenantId,
      status: { not: FfmItemStatus.CANCELLED },
      order: {
        tenantId: params.tenantId,
        orderMonth: params.orderMonth,
        ...(targetStore ? { storeCode: targetStore } : {}),
      },
    },
    include: {
      order: {
        select: {
          id: true,
          storeCode: true,
          orderCode: true,
          orderDate: true,
          customerName: true,
          shopifyTotalQty: true,
        },
      },
      factory: { select: { code: true, label: true, colorHex: true } },
    },
    orderBy: [{ order: { orderDate: "desc" } }, { order: { orderNumberInt: "desc" } }],
  });

  let totalCost = 0;
  let totalBaseCost = 0;
  let totalShippingCost = 0;
  let costedItems = 0;
  let missingCostItems = 0;

  const byStoreMap = new Map<
    string,
    {
      storeCode: string;
      orderIds: Set<string>;
      items: number;
      totalCost: number;
      missingCost: number;
    }
  >();
  const byFactoryMap = new Map<
    string,
    {
      factoryCode: string;
      factoryLabel: string;
      colorHex: string;
      items: number;
      totalCost: number;
      missingCost: number;
    }
  >();

  const missingCostRows: Array<{
    id: string;
    version: number;
    storeCode: string;
    orderCode: string;
    orderDate: string;
    customerName: string;
    factoryCode: string | null;
    factoryLabel: string;
    status: string;
    parsedTitle: string;
    quantity: number;
    trackingNumber: string | null;
  }> = [];

  for (const item of items) {
    const cost = item.totalCost !== null ? Number(item.totalCost) : 0;
    const base = item.baseCost !== null ? Number(item.baseCost) : 0;
    const ship = item.shippingCost !== null ? Number(item.shippingCost) : 0;
    const hasCost = cost > 0;
    const needsCostCheck =
      !hasCost &&
      (item.status === FfmItemStatus.FF_DONE ||
        item.status === FfmItemStatus.TRACKING_UPDATED ||
        item.status === FfmItemStatus.ROUTED);

    if (hasCost) {
      costedItems += 1;
      totalCost += cost;
      totalBaseCost += base;
      totalShippingCost += ship;
    } else if (needsCostCheck) {
      missingCostItems += 1;
      if (missingCostRows.length < 200) {
        missingCostRows.push({
          id: item.id,
          version: item.version,
          storeCode: item.order.storeCode,
          orderCode: item.order.orderCode,
          orderDate: item.order.orderDate.toISOString(),
          customerName: item.order.customerName,
          factoryCode: item.factoryCode,
          factoryLabel: item.factory?.label ?? (item.factoryCode || "Chưa phân xưởng"),
          status: item.status,
          parsedTitle: item.parsedTitle,
          quantity: item.quantity,
          trackingNumber: item.trackingNumber,
        });
      }
    }

    const st = byStoreMap.get(item.order.storeCode) ?? {
      storeCode: item.order.storeCode,
      orderIds: new Set<string>(),
      items: 0,
      totalCost: 0,
      missingCost: 0,
    };
    st.orderIds.add(item.order.id);
    st.items += 1;
    st.totalCost += cost;
    if (needsCostCheck) st.missingCost += 1;
    byStoreMap.set(item.order.storeCode, st);

    const fCode = item.factoryCode ?? "UNASSIGNED";
    const fac = byFactoryMap.get(fCode) ?? {
      factoryCode: fCode,
      factoryLabel: item.factory?.label ?? "Chưa phân xưởng",
      colorHex: item.factory?.colorHex ?? "#64748b",
      items: 0,
      totalCost: 0,
      missingCost: 0,
    };
    fac.items += 1;
    fac.totalCost += cost;
    if (needsCostCheck) fac.missingCost += 1;
    byFactoryMap.set(fCode, fac);
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;

  return {
    orderMonth: params.orderMonth,
    summary: {
      totalItems: items.length,
      costedItems,
      missingCostItems,
      totalCost: round2(totalCost),
      totalBaseCost: round2(totalBaseCost),
      totalShippingCost: round2(totalShippingCost),
    },
    byStore: [...byStoreMap.values()]
      .map((s) => ({
        storeCode: s.storeCode,
        orders: s.orderIds.size,
        items: s.items,
        totalCost: round2(s.totalCost),
        missingCost: s.missingCost,
      }))
      .sort((a, b) => b.totalCost - a.totalCost),
    byFactory: [...byFactoryMap.values()]
      .map((f) => ({
        ...f,
        totalCost: round2(f.totalCost),
      }))
      .sort((a, b) => b.totalCost - a.totalCost),
    missingCostRows,
  };
}
