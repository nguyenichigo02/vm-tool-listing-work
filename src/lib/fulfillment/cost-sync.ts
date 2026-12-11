import { FfmIssueTag, FfmItemStatus, FfmOrderKind } from "@prisma/client";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { normalizeInkhubOrderCosts } from "@/lib/inkhub/costs";
import { fetchInkhubOrdersPage, fetchInkhubShopStats } from "@/lib/inkhub/orders-client";
import { ensureFulfillmentDefaults, getTenantSheetsContext } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import {
  isColorMatch,
  normalizeOrderCode,
  normalizeSizeKey,
  normText,
  parseInkhubSkus,
  resolveFactory,
} from "./normalize";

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
const NON_INKHUB_FACTORIES = new Set(["CKF", "MERCHIZE", "CJDROPSHIPPING"]);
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
  "sent-to-production",
]);

export function isInkhubOrderFulfilledStatus(statusRaw: string): boolean {
  return INKHUB_DONE_STATUSES.has(normText(statusRaw));
}

/**
 * Extract ALL normalized order codes from an InkHub order payload.
 * Printify/Manual orders (e.g. `26361138.6259`) may store the Printify ID in `orderCode`
 * or `externalId` while `shopOrderLabel` holds `#MCxxxx` (or vice versa).
 */
export interface AllocatedItemCost {
  base: number | null;
  ship: number | null;
  total: number | null;
}

/**
 * Ensures the sum of per-item costs allocated to matched FFM items equals the
 * full InkHub order total (`normalizedCosts.totalCents`).
 * Prevents dropping cost when InkHub has more line items than FFM (e.g. replacement
 * orders like `19831287.38403` with 3 InkHub shirts on 1 FFM line, or bundles)
 * or when order-level shipping/tax wasn't included in per-line costs.
 */
export function reconcileInkhubLineCosts(params: {
  matchedIds: string[];
  inkItemCount: number;
  lineCostByItemId: Map<string, AllocatedItemCost>;
  orderTotalCents: number | null;
  orderFulfillmentCents: number | null;
  orderShippingCents: number | null;
}): void {
  const {
    matchedIds,
    inkItemCount,
    lineCostByItemId,
    orderTotalCents,
    orderFulfillmentCents,
    orderShippingCents,
  } = params;
  if (orderTotalCents === null || orderTotalCents <= 0 || matchedIds.length === 0) return;

  let allocatedCents = 0;
  for (const id of matchedIds) {
    const c = lineCostByItemId.get(id);
    if (c && c.total !== null) {
      allocatedCents += Math.round(c.total * 100);
    }
  }

  const needsFullOrderAllocation =
    lineCostByItemId.size === 0 ||
    inkItemCount > matchedIds.length ||
    Math.abs(allocatedCents - orderTotalCents) >= 2;

  if (!needsFullOrderAllocation) return;

  const totals = splitCentsEvenly(orderTotalCents / 100, matchedIds.length);
  const bases =
    orderFulfillmentCents !== null
      ? splitCentsEvenly(orderFulfillmentCents / 100, matchedIds.length)
      : [];
  const ships =
    orderShippingCents !== null
      ? splitCentsEvenly(orderShippingCents / 100, matchedIds.length)
      : [];

  for (let i = 0; i < matchedIds.length; i++) {
    lineCostByItemId.set(matchedIds[i], {
      base: orderFulfillmentCents !== null ? (bases[i] ?? null) : null,
      ship: orderShippingCents !== null ? (ships[i] ?? null) : null,
      total: totals[i] ?? null,
    });
  }
}

export function extractInkhubOrderCodes(raw: JsonRecord): string[] {
  const meta = asRec(raw.metadata);
  const candidates = [
    raw.shopOrderLabel,
    raw.code,
    raw.orderCode,
    raw.externalId,
    raw.label,
    raw.name,
    raw.printifyOrderId,
    raw.appOrderId,
    meta.label,
    meta.external_id,
    meta.app_order_id,
    meta.order_code,
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const norm = normalizeOrderCode(asStr(c));
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export interface InkhubRecipientInfo {
  customerName: string;
  zip5: string;
  phoneDigits: string;
  address1: string;
}

function digitsOnly(raw: string): string {
  return raw.replace(/\D+/g, "");
}

function normalizeZip5(raw: string): string {
  const cleaned = raw.trim().toUpperCase();
  const us = cleaned.match(/^(\d{5})/);
  return us ? us[1] : cleaned;
}

export function extractInkhubRecipient(raw: JsonRecord): InkhubRecipientInfo {
  const meta = asRec(raw.metadata);
  const addrTo = asRec(meta.address_to);
  const ship = asRec(raw.shippingAddress ?? raw.shippingInfo ?? raw.shipping ?? raw.address);
  const cust = asRec(raw.customer);

  const firstLast = [
    asStr(ship.firstName ?? ship.first_name ?? addrTo.first_name ?? cust.firstName),
    asStr(ship.lastName ?? ship.last_name ?? addrTo.last_name ?? cust.lastName),
  ]
    .filter(Boolean)
    .join(" ")
    .trim();

  const customerName =
    asStr(
      ship.name ??
        ship.fullName ??
        ship.full_name ??
        raw.customerName ??
        raw.fullName ??
        raw.recipientName ??
        cust.name,
    ) || firstLast;

  const zipRaw = asStr(
    ship.zip ??
      ship.zipCode ??
      ship.postalCode ??
      ship.postal_code ??
      addrTo.zip ??
      raw.zip ??
      raw.postalCode,
  );

  const phoneRaw = asStr(
    ship.phone ?? addrTo.phone ?? raw.phone ?? raw.customerPhone ?? cust.phone,
  );

  const address1 = asStr(
    ship.address1 ?? ship.address ?? ship.street ?? addrTo.address1 ?? raw.address1,
  );

  return {
    customerName: normText(customerName),
    zip5: normalizeZip5(zipRaw),
    phoneDigits: digitsOnly(phoneRaw),
    address1: normText(address1),
  };
}

export function isSameRecipientForSplitOrder(
  ink: InkhubRecipientInfo,
  ffm: { customerName: string; zip: string; phone: string | null; address1: string },
): boolean {
  if (!ink.customerName || normText(ffm.customerName) !== ink.customerName) {
    return false;
  }
  const ffmZip5 = normalizeZip5(ffm.zip || "");
  if (ink.zip5 && ffmZip5 && ink.zip5 === ffmZip5) return true;

  const ffmPhone = digitsOnly(ffm.phone ?? "");
  if (
    ink.phoneDigits.length >= 7 &&
    ffmPhone.length >= 7 &&
    ink.phoneDigits.slice(-7) === ffmPhone.slice(-7)
  ) {
    return true;
  }

  const ffmAddr = normText(ffm.address1);
  if (ink.address1 && ffmAddr && (ink.address1 === ffmAddr || ffmAddr.includes(ink.address1))) {
    return true;
  }

  return false;
}

export function doesInkhubSkuMatchFfmItem(
  inkSkuRaw: string,
  ffmItem: { sku: string | null; color: string | null; size: string | null },
): boolean {
  const inkSku = normText(inkSkuRaw);
  if (!inkSku) return false;
  if (ffmItem.sku && normText(ffmItem.sku) === inkSku) return true;

  const parsed = parseInkhubSkus(inkSkuRaw)[0];
  if (!parsed) {
    return Boolean(ffmItem.color && isColorMatch(ffmItem.color, inkSku));
  }

  const ffmSize = normalizeSizeKey(ffmItem.size);
  const inkSize = normalizeSizeKey(parsed.size);
  const sizeMatches = !ffmSize || !inkSize || ffmSize === inkSize;

  if (ffmItem.color && parsed.color) {
    return isColorMatch(ffmItem.color, parsed.color) && sizeMatches;
  }
  if (ffmItem.color && isColorMatch(ffmItem.color, inkSku)) {
    return sizeMatches;
  }
  return Boolean(ffmSize && inkSize && ffmSize === inkSize);
}

function extractInkhubItemMockup(inkIt: JsonRecord): string | null {
  const areas = Array.isArray(inkIt.printAreas) ? inkIt.printAreas : [];
  for (const area of areas) {
    const rec = asRec(area);
    const url = asStr(rec.mockupUrl ?? rec.mockup_url);
    if (/^https?:\/\//i.test(url)) return url;
  }
  const direct = asStr(inkIt.mockupUrl ?? inkIt.imageUrl ?? inkIt.thumbnailUrl);
  return /^https?:\/\//i.test(direct) ? direct : null;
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

      // Preload candidate FFM orders: all orders within window PLUS all unfinished orders
      // (NEW/ROUTED/PENDING/HAS_ISSUE) regardless of orderDate so legacy/manual orders match.
      const ffmSince = new Date(Date.now() - (daysBack + 21) * 24 * 60 * 60 * 1000);
      const ffmOrders = await prisma.ffmOrder.findMany({
        where: {
          tenantId: params.tenantId,
          ...(targetStore ? { storeCode: targetStore } : {}),
          OR: [
            { orderDate: { gte: ffmSince } },
            {
              items: {
                some: {
                  status: {
                    in: [
                      FfmItemStatus.NEW,
                      FfmItemStatus.ROUTED,
                      FfmItemStatus.PENDING,
                      FfmItemStatus.HAS_ISSUE,
                    ],
                  },
                },
              },
            },
          ],
        },
        include: { items: { orderBy: { lineIndex: "asc" } } },
      });

      const ordersByNorm = new Map<string, typeof ffmOrders>();
      const addOrderKey = (
        rawKey: string | null | undefined,
        order: (typeof ffmOrders)[number],
      ) => {
        const key = normalizeOrderCode(rawKey);
        if (!key) return;
        const list = ordersByNorm.get(key) ?? [];
        if (!list.some((existing) => existing.id === order.id)) {
          list.push(order);
          ordersByNorm.set(key, list);
        }
      };
      for (const o of ffmOrders) {
        addOrderKey(o.orderCodeNorm, o);
        addOrderKey(o.manualOrderCode, o);
        addOrderKey(o.originalOrderCode, o);
      }

      let inkhubOrdersRead = 0;
      let matchedOrders = 0;
      let itemsUpdated = 0;
      let costsUpdated = 0;
      let missingItemFlagged = 0;
      const splitCandidates: Array<{
        mappedStore: string | null;
        primaryCode: string;
        statusRaw: string;
        raw: JsonRecord;
      }> = [];

      for (const shop of targetShops) {
        const mappedStore = resolveStoreCode(shop.label);
        let page = 1;
        let totalPages = 1;

        while (page <= totalPages && page <= 20) {
          const res = await fetchInkhubOrdersPage(params.tenantId, shop.id, page, 100, {
            fromDate,
          });
          totalPages = res.totalPages;
          page += 1;

          for (const raw of res.items) {
            inkhubOrdersRead += 1;
            const statusRaw = normText(asStr(raw.status));
            if (INKHUB_CANCELLED.has(statusRaw)) continue;

            const codeNorms = extractInkhubOrderCodes(raw);
            if (codeNorms.length === 0) continue;

            const isManualDotOrder = codeNorms.some((c) => /^\d+\.\d+$/.test(c));

            let ffmOrder: (typeof ffmOrders)[number] | undefined;
            for (const codeNorm of codeNorms) {
              const candidates = ordersByNorm.get(codeNorm) ?? [];
              if (candidates.length === 0) continue;
              ffmOrder =
                (mappedStore
                  ? candidates.find((c) => c.storeCode === mappedStore)
                  : candidates[0]) ?? candidates[0];
              if (ffmOrder) break;
            }

            // Collect manual split orders (e.g. 19831287.38989) or unmatched InkHub orders
            // for Pass 2 split-order reconciliation onto parent Shopify NORMAL orders.
            if (!ffmOrder || ffmOrder.orderKind !== FfmOrderKind.NORMAL || isManualDotOrder) {
              splitCandidates.push({
                mappedStore,
                primaryCode: codeNorms[0],
                statusRaw,
                raw,
              });
            }

            if (!ffmOrder) continue;

            matchedOrders += 1;

            const printerRaw = extractInkhubPrinter(raw);
            const factory = resolveFactory(printerRaw, factories);
            const tracking = extractInkhubTracking(raw);
            const isDone = isInkhubOrderFulfilledStatus(statusRaw) || Boolean(tracking);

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
            const mockupByItemId = new Map<string, string>();

            if (inkItems.length > 0 && ffmOrder.items.length > 0) {
              for (let idx = 0; idx < inkItems.length; idx++) {
                const inkIt = inkItems[idx];
                const inkSku = normText(asStr(inkIt.SKU ?? inkIt.sku));
                const lineCost = normalizedCosts.lines[idx];
                const mockupUrl = extractInkhubItemMockup(inkIt);

                const match =
                  ffmOrder.items.find((fi) => {
                    if (matchedIds.has(fi.id)) return false;
                    if (fi.sku && inkSku && normText(fi.sku) === inkSku) return true;
                    if (fi.color && inkSku && isColorMatch(fi.color, inkSku)) return true;
                    return false;
                  }) ?? ffmOrder.items.find((fi) => !matchedIds.has(fi.id));

                if (match) {
                  matchedIds.add(match.id);
                  if (mockupUrl && !match.imageUrl) {
                    mockupByItemId.set(match.id, mockupUrl);
                  }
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

            // Always reconcile allocated item costs against the full InkHub order total
            // so replacement/bundle orders (e.g. 3 InkHub items on 1 FFM row) never drop cost.
            reconcileInkhubLineCosts({
              matchedIds: [...matchedIds],
              inkItemCount: inkItems.length,
              lineCostByItemId,
              orderTotalCents: normalizedCosts.totalCents,
              orderFulfillmentCents: normalizedCosts.fulfillmentCents,
              orderShippingCents: normalizedCosts.shippingCents,
            });

            for (const item of ffmOrder.items) {
              if (!matchedIds.has(item.id)) continue;
              if (item.status === FfmItemStatus.CANCELLED) continue;

              const hasExistingCost = item.totalCost !== null && Number(item.totalCost) > 0;
              const isPrematureDone =
                !isDone &&
                item.status === FfmItemStatus.FF_DONE &&
                !item.trackingNumber &&
                !hasExistingCost &&
                item.costSource !== "MANUAL";

              const nextStatus =
                tracking && item.status !== FfmItemStatus.TRACKING_UPDATED
                  ? FfmItemStatus.TRACKING_UPDATED
                  : isDone &&
                      (item.status === FfmItemStatus.NEW ||
                        item.status === FfmItemStatus.ROUTED ||
                        item.status === FfmItemStatus.PENDING)
                    ? FfmItemStatus.FF_DONE
                    : isPrematureDone
                      ? item.factoryCode || factory
                        ? FfmItemStatus.ROUTED
                        : FfmItemStatus.NEW
                      : item.status;

              const cost = lineCostByItemId.get(item.id);
              const mockupUrl = mockupByItemId.get(item.id);
              const shouldUpdateFactory = Boolean(factory && !item.factoryCode);
              const shouldUpdateStatus = nextStatus !== item.status;
              const shouldUpdateTracking = Boolean(tracking && !item.trackingNumber);
              const shouldUpdateImage = Boolean(mockupUrl && !item.imageUrl);
              const shouldUpdateCost = Boolean(
                cost && cost.total !== null && cost.total > 0 && item.costSource !== "MANUAL",
              );

              if (
                !shouldUpdateFactory &&
                !shouldUpdateStatus &&
                !shouldUpdateTracking &&
                !shouldUpdateImage &&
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
                  ...(shouldUpdateImage && mockupUrl ? { imageUrl: mockupUrl } : {}),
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
              if (shouldUpdateFactory && factory) {
                item.factoryId = factory.id;
                item.factoryCode = factory.code;
              }
              if (shouldUpdateStatus) item.status = nextStatus;
              if (shouldUpdateTracking) item.trackingNumber = tracking;
              if (item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC) item.issueTag = null;
            }

            // Missing-item audit: exclude items routed to non-InkHub factories (CKF / MERCHIZE / CJ)
            // OR items already reconciled via a separate split Order ID (e.g. `Order ID: 19831287.38991`),
            // so split orders never raise false missing-item alerts on subsequent syncs.
            const isItemOutsideMainInkhubOrder = (it: (typeof ffmOrder.items)[number]) =>
              (it.factoryCode !== null && NON_INKHUB_FACTORIES.has(it.factoryCode)) ||
              Boolean(it.factoryNote && /(?:Order ID|Đơn tách InkHub):/i.test(it.factoryNote));

            const nonInkhubQty = ffmOrder.items
              .filter(
                (it) => it.status !== FfmItemStatus.CANCELLED && isItemOutsideMainInkhubOrder(it),
              )
              .reduce((s, it) => s + (it.quantity || 1), 0);

            // Clear any previously mis-flagged MISSING_ITEM_SYNC on non-InkHub / split-merged lines
            for (const item of ffmOrder.items) {
              if (
                item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC &&
                isItemOutsideMainInkhubOrder(item)
              ) {
                const cleanedNote = item.factoryNote
                  ? item.factoryNote
                      .replace(
                        /Thiếu item trên InkHub \([^)]*\) — kiểm tra SKU\/Printify(\s*\|\s*)?/g,
                        "",
                      )
                      .trim() || null
                  : null;
                await prisma.ffmOrderItem.update({
                  where: { id: item.id },
                  data: {
                    issueTag: null,
                    factoryNote: cleanedNote,
                    updatedBy: params.userId,
                    version: { increment: 1 },
                  },
                });
              }
            }

            const expectedQty =
              ffmOrder.shopifyTotalQty ??
              ffmOrder.items.reduce((s, it) => s + (it.quantity || 1), 0);
            const expectedInkhubQty = Math.max(0, expectedQty - nonInkhubQty);

            if (inkTotalQty > 0 && inkTotalQty < expectedInkhubQty) {
              for (const item of ffmOrder.items) {
                if (matchedIds.has(item.id)) continue;
                if (isItemOutsideMainInkhubOrder(item)) continue;
                if (
                  item.status === FfmItemStatus.FF_DONE ||
                  item.status === FfmItemStatus.TRACKING_UPDATED ||
                  item.status === FfmItemStatus.CANCELLED
                ) {
                  continue;
                }
                if (item.issueTag !== FfmIssueTag.MISSING_ITEM_SYNC) {
                  const notePrefix = `Thiếu item trên InkHub (${inkTotalQty}/${expectedInkhubQty}) — kiểm tra SKU/Printify`;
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

      // Pass 2: Reconcile split/manual InkHub orders (e.g. 19831287.38989 on Mechanize/Printify)
      // onto still-unfinished items of their parent Shopify NORMAL order (e.g. #TM39231)
      // using strict store + recipient name + zip/phone/address + SKU/color/size matching.
      const normalOrdersWithOpenItems = ffmOrders.filter(
        (o) =>
          o.orderKind === FfmOrderKind.NORMAL &&
          o.items.some(
            (it) =>
              it.status === FfmItemStatus.NEW ||
              it.status === FfmItemStatus.ROUTED ||
              it.status === FfmItemStatus.PENDING ||
              it.status === FfmItemStatus.HAS_ISSUE ||
              Boolean(it.factoryNote && /(?:Order ID|Đơn tách InkHub):/i.test(it.factoryNote)),
          ),
      );

      for (const cand of splitCandidates) {
        if (normalOrdersWithOpenItems.length === 0) break;
        const splitNoteTag = `Order ID: ${cand.primaryCode}`;

        // 1. Direct match if a parent item was already merged with this exact split Order ID
        let parentOrder = normalOrdersWithOpenItems.find((o) =>
          o.items.some((it) => Boolean(it.factoryNote?.includes(splitNoteTag))),
        );

        // 2. Otherwise match by store + recipient name + zip/phone/address + date window
        if (!parentOrder) {
          const recipient = extractInkhubRecipient(cand.raw);
          if (!recipient.customerName) continue;

          const inkCreatedRaw = asStr(cand.raw.createdAt ?? cand.raw.updatedAt);
          const inkDateMs = inkCreatedRaw ? new Date(inkCreatedRaw).getTime() : Number.NaN;

          parentOrder = normalOrdersWithOpenItems.find((o) => {
            if (cand.mappedStore && o.storeCode !== cand.mappedStore) return false;
            if (!isSameRecipientForSplitOrder(recipient, o)) return false;
            if (Number.isFinite(inkDateMs)) {
              const diffDays = Math.abs(inkDateMs - o.orderDate.getTime()) / (24 * 60 * 60 * 1000);
              if (diffDays > 14) return false;
            }
            return o.items.some(
              (it) =>
                it.status === FfmItemStatus.NEW ||
                it.status === FfmItemStatus.ROUTED ||
                it.status === FfmItemStatus.PENDING ||
                it.status === FfmItemStatus.HAS_ISSUE,
            );
          });
        }
        if (!parentOrder) continue;

        const printerRaw = extractInkhubPrinter(cand.raw);
        const factory = resolveFactory(printerRaw, factories);
        const tracking = extractInkhubTracking(cand.raw);
        const isDone = isInkhubOrderFulfilledStatus(cand.statusRaw) || Boolean(tracking);
        const normalizedCosts = normalizeInkhubOrderCosts(cand.raw);
        const inkItems = Array.isArray(cand.raw.items) ? (cand.raw.items as JsonRecord[]) : [];
        if (inkItems.length === 0) continue;

        const matchedParentItemIds = new Set<string>();
        const splitCostByItemId = new Map<
          string,
          { base: number | null; ship: number | null; total: number | null }
        >();
        const splitMockupByItemId = new Map<string, string>();

        for (let idx = 0; idx < inkItems.length; idx++) {
          const inkIt = inkItems[idx];
          const inkSkuRaw = asStr(inkIt.SKU ?? inkIt.sku);
          const lineCost = normalizedCosts.lines[idx];
          const mockupUrl = extractInkhubItemMockup(inkIt);

          const openMatch =
            parentOrder.items.find(
              (fi) =>
                !matchedParentItemIds.has(fi.id) &&
                fi.status !== FfmItemStatus.CANCELLED &&
                Boolean(fi.factoryNote?.includes(splitNoteTag)),
            ) ??
            parentOrder.items.find((fi) => {
              if (matchedParentItemIds.has(fi.id)) return false;
              if (
                fi.status === FfmItemStatus.FF_DONE ||
                fi.status === FfmItemStatus.TRACKING_UPDATED ||
                fi.status === FfmItemStatus.CANCELLED
              ) {
                return false;
              }
              return doesInkhubSkuMatchFfmItem(inkSkuRaw, fi);
            });

          if (openMatch) {
            matchedParentItemIds.add(openMatch.id);
            if (mockupUrl && !openMatch.imageUrl) {
              splitMockupByItemId.set(openMatch.id, mockupUrl);
            }
            if (lineCost && lineCost.totalCents !== null) {
              splitCostByItemId.set(openMatch.id, {
                base: centsToDollars(lineCost.fulfillmentCents),
                ship: centsToDollars(lineCost.shippingCents),
                total: centsToDollars(lineCost.totalCents),
              });
            }
          }
        }

        if (matchedParentItemIds.size === 0) continue;

        reconcileInkhubLineCosts({
          matchedIds: [...matchedParentItemIds],
          inkItemCount: inkItems.length,
          lineCostByItemId: splitCostByItemId,
          orderTotalCents: normalizedCosts.totalCents,
          orderFulfillmentCents: normalizedCosts.fulfillmentCents,
          orderShippingCents: normalizedCosts.shippingCents,
        });

        for (const item of parentOrder.items) {
          if (!matchedParentItemIds.has(item.id)) continue;

          const nextStatus =
            tracking && item.status !== FfmItemStatus.TRACKING_UPDATED
              ? FfmItemStatus.TRACKING_UPDATED
              : isDone
                ? FfmItemStatus.FF_DONE
                : factory && item.status === FfmItemStatus.NEW
                  ? FfmItemStatus.ROUTED
                  : item.status;

          const cost = splitCostByItemId.get(item.id);
          const mockupUrl = splitMockupByItemId.get(item.id);
          const cleanedOldNote = (item.factoryNote ?? "")
            .replace(/Thiếu item trên InkHub \([^)]*\) — kiểm tra SKU\/Printify(\s*\|\s*)?/g, "")
            .trim();
          const nextNote = cleanedOldNote.includes(splitNoteTag)
            ? cleanedOldNote
            : cleanedOldNote
              ? `${splitNoteTag} | ${cleanedOldNote}`
              : splitNoteTag;

          await prisma.ffmOrderItem.update({
            where: { id: item.id },
            data: {
              ...(factory ? { factoryId: factory.id, factoryCode: factory.code } : {}),
              status: nextStatus,
              ...(tracking && !item.trackingNumber ? { trackingNumber: tracking } : {}),
              ...(mockupUrl && !item.imageUrl ? { imageUrl: mockupUrl } : {}),
              ...(cost && cost.total !== null && cost.total > 0 && item.costSource !== "MANUAL"
                ? {
                    baseCost: cost.base,
                    shippingCost: cost.ship,
                    totalCost: cost.total,
                    costSource: "INKHUB",
                    costUpdatedAt: new Date(),
                  }
                : {}),
              issueTag: null,
              factoryNote: nextNote,
              updatedBy: params.userId,
              version: { increment: 1 },
            },
          });

          if (factory) {
            item.factoryId = factory.id;
            item.factoryCode = factory.code;
          }
          item.status = nextStatus;
          item.issueTag = null;
          item.factoryNote = nextNote;
          itemsUpdated += 1;
          if (cost && cost.total !== null && cost.total > 0 && item.costSource !== "MANUAL") {
            costsUpdated += 1;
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
 * 2. Sync CKF orders & costs directly from CKF Google Sheet:
 *    - Backfills factory = CKF and status = FF_DONE for orders already pushed on CKF Sheet
 *    - Syncs Column Y ("Total amount") cost into DB
 */
export async function syncCkfCostsFromSheet(params: {
  tenantId: string;
  userId: string;
  storeCode?: string;
}): Promise<{
  storesScanned: number;
  itemsUpdated: number;
  costsUpdated: number;
  rowsRead: number;
}> {
  await ensureFulfillmentDefaults(params.tenantId);
  const targetStore = params.storeCode?.trim().toUpperCase() || undefined;

  return withFulfillmentLock(
    `${params.tenantId}:ckf_cost_sync:${targetStore ?? "ALL"}`,
    60_000,
    async () => {
      const { client, cred } = await getTenantSheetsContext(params.tenantId);
      const [stores, ckfFactory] = await Promise.all([
        prisma.ffmStoreConfig.findMany({
          where: {
            tenantId: params.tenantId,
            isActive: true,
            ckfTabName: { not: null },
            ...(targetStore ? { code: targetStore } : {}),
          },
        }),
        prisma.ffmFactory.findFirst({
          where: { tenantId: params.tenantId, code: "CKF" },
          select: { id: true, code: true },
        }),
      ]);

      let rowsRead = 0;
      let itemsUpdated = 0;
      let costsUpdated = 0;

      for (const store of stores) {
        if (!store.ckfTabName) continue;
        const rows = await client.readRange(cred.ckfSheetId, `'${store.ckfTabName}'!A1:Z5000`);
        if (rows.length < 2) continue;

        // Detect header row (row 0 or row 1)
        const headerIdx = rows[0].some((c) => normText(c).includes("total amount")) ? 0 : 1;
        const headers = (rows[headerIdx] ?? []).map((h) => normText(h));
        const orderCol = (() => {
          const found = headers.findIndex((h) => h.includes("order") && !h.includes("date"));
          return found >= 0 ? found : 3; // Col D fallback (matches ckf-push.ts)
        })();
        const totalCol = (() => {
          const found = headers.findIndex((h) => h.includes("total amount"));
          return found >= 0 ? found : 24; // Col Y (index 24)
        })();

        const seenOrders = new Set<string>();
        const costByOrder = new Map<string, number>();
        for (let r = headerIdx + 1; r < rows.length; r++) {
          const row = rows[r];
          const codeNorm = normalizeOrderCode(row[orderCol]);
          if (!codeNorm) continue;
          seenOrders.add(codeNorm);
          const amount = parseMoney(row[totalCol]);
          if (amount !== null && amount > 0) {
            rowsRead += 1;
            costByOrder.set(codeNorm, (costByOrder.get(codeNorm) ?? 0) + amount);
          }
        }

        if (seenOrders.size === 0) continue;

        const orders = await prisma.ffmOrder.findMany({
          where: {
            tenantId: params.tenantId,
            storeCode: store.code,
            orderCodeNorm: { in: [...seenOrders] },
          },
          include: { items: true },
        });

        for (const order of orders) {
          const totalAmount = costByOrder.get(order.orderCodeNorm) ?? null;

          const ckfItems = order.items.filter(
            (it) =>
              it.status !== FfmItemStatus.CANCELLED &&
              (it.factoryCode === "CKF" || (it.factoryCode === null && order.items.length === 1)),
          );
          if (ckfItems.length === 0) continue;

          const perItem =
            totalAmount && totalAmount > 0
              ? Math.round((totalAmount / ckfItems.length) * 100) / 100
              : null;

          for (const item of ckfItems) {
            const shouldSetFactory = Boolean(ckfFactory && !item.factoryCode);
            const shouldSetDone =
              item.status === FfmItemStatus.NEW ||
              item.status === FfmItemStatus.ROUTED ||
              item.status === FfmItemStatus.PENDING;
            const shouldSetCost = Boolean(
              perItem !== null &&
                item.costSource !== "MANUAL" &&
                !(Number(item.totalCost ?? 0) === perItem && item.costSource === "CKF_SHEET"),
            );

            if (!shouldSetFactory && !shouldSetDone && !shouldSetCost) continue;

            await prisma.ffmOrderItem.update({
              where: { id: item.id },
              data: {
                ...(shouldSetFactory && ckfFactory
                  ? { factoryId: ckfFactory.id, factoryCode: ckfFactory.code }
                  : {}),
                ...(shouldSetDone ? { status: FfmItemStatus.FF_DONE } : {}),
                ...(shouldSetCost && perItem !== null
                  ? {
                      totalCost: perItem,
                      costSource: "CKF_SHEET",
                      costUpdatedAt: new Date(),
                    }
                  : {}),
                updatedBy: params.userId,
                version: { increment: 1 },
              },
            });
            itemsUpdated += 1;
            if (shouldSetCost) costsUpdated += 1;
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
          message: `Sync CKF Sheet (${stores.length} store): cập nhật ${itemsUpdated} item (+${costsUpdated} cost từ ${rowsRead} dòng có Total amount).`,
          metaJson: { storesScanned: stores.length, rowsRead, itemsUpdated, costsUpdated },
        },
      });

      return { storesScanned: stores.length, itemsUpdated, costsUpdated, rowsRead };
    },
  );
}

/**
 * 3. Sync Merchize orders & costs from both Merchize Google Sheet (Whole Order tab)
 *    and Merchize Direct API (if token is configured).
 */
export interface MerchizeOrderIdentifiers {
  merchizeCode: string;
  matchCodes: string[];
}

function normalizeMerchizeRefCode(raw: string): string {
  return normalizeOrderCode(raw.replace(/\*+$/g, "").trim());
}

/**
 * Extracts Merchize's own order code (e.g. "RK-42996-44453") AND all normalized
 * reference/external order codes (e.g. "#TM39329*" -> "TM39329") so direct
 * Merchize orders match their parent Shopify order in FFM Master.
 */
export function extractMerchizeOrderIdentifiers(mo: JsonRecord): MerchizeOrderIdentifiers {
  const meta = asRec(mo.metadata);
  const merchizeCode = asStr(mo.code ?? mo.order_number ?? mo.order_code);
  const rawCandidates = [
    mo.external_number,
    mo.external_id,
    mo.identifier,
    mo.reference_code,
    mo.shopify_order_name,
    meta.external_number,
    meta.order_name,
    meta.label,
    mo.order_number,
    mo.code,
    mo.order_code,
    mo.name,
  ];
  const seen = new Set<string>();
  const matchCodes: string[] = [];
  for (const c of rawCandidates) {
    const raw = asStr(c);
    if (!raw) continue;
    // Handle combined labels like "#RK-42996-44453 | #TM39329*"
    for (const part of raw.split("|")) {
      const norm = normalizeMerchizeRefCode(part);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        matchCodes.push(norm);
      }
    }
  }
  return { merchizeCode, matchCodes };
}

export function extractMerchizeOrderCosts(mo: JsonRecord): {
  base: number | null;
  shipping: number | null;
  total: number | null;
} {
  const billing = asRec(mo.billing_summary ?? mo.cost_summary ?? mo.invoice);
  const fcObj =
    mo.fulfillment_cost && typeof mo.fulfillment_cost === "object"
      ? asRec(mo.fulfillment_cost)
      : {};

  const charges = sumMerchizeAdjustments(mo.fulfillment_charge);
  const refunds = sumMerchizeAdjustments(mo.fulfillment_refund);

  // Official Merchize list-orders-invoice response:
  // { fulfillment_cost: { fulfillment_cost, shipping_cost, amount, status, paid_at }, fulfillment_charge: [...], fulfillment_refund: [...] }
  const fcAmount = parseMoney(fcObj.amount as string | number | null);
  const fcBase = parseMoney(fcObj.fulfillment_cost as string | number | null);
  const fcShip = parseMoney(fcObj.shipping_cost as string | number | null);

  if (fcAmount !== null) {
    const total = Math.round((fcAmount + charges - refunds) * 100) / 100;
    return { base: fcBase, shipping: fcShip, total: Math.max(0, total) };
  }

  const totalRaw =
    mo.total_fulfillment_cost ??
    billing.total_fulfillment_cost ??
    billing.total ??
    fcObj.total ??
    (typeof mo.fulfillment_cost === "number" || typeof mo.fulfillment_cost === "string"
      ? mo.fulfillment_cost
      : null) ??
    mo.total_cost ??
    mo.total_price ??
    mo.total;

  const baseRaw =
    mo.total_base_cost ??
    billing.total_base_cost ??
    billing.base_cost ??
    fcObj.base_cost ??
    mo.base_cost ??
    mo.subtotal;

  const shippingRaw =
    mo.total_shipping_cost ??
    billing.total_shipping_cost ??
    billing.shipping_cost ??
    fcShip ??
    mo.shipping_cost ??
    mo.shipping_fee;

  const taxRaw =
    mo.total_import_tax ??
    billing.total_import_tax ??
    billing.import_tax ??
    mo.import_tax ??
    fcObj.tax;
  const surchargeRaw =
    mo.total_shipping_peak_season_surcharge ??
    billing.total_shipping_peak_season_surcharge ??
    billing.peak_season_surcharge ??
    mo.peak_season_surcharge;

  const base = parseMoney(baseRaw as string | number | null);
  const shipping = parseMoney(shippingRaw as string | number | null);
  const tax = parseMoney(taxRaw as string | number | null) ?? 0;
  const surcharge = parseMoney(surchargeRaw as string | number | null) ?? 0;

  let total = parseMoney(totalRaw as string | number | null);
  if ((total === null || total <= 0) && (base !== null || shipping !== null)) {
    total =
      Math.round(((base ?? 0) + (shipping ?? 0) + tax + surcharge + charges - refunds) * 100) / 100;
  }

  const resolvedBase =
    base ??
    (total !== null && shipping !== null
      ? Math.max(0, Math.round((total - shipping - tax - surcharge) * 100) / 100)
      : null);

  return { base: resolvedBase, shipping, total };
}

export function extractMerchizeTracking(mo: JsonRecord): string {
  const direct = asStr(mo.tracking_number ?? mo.tracking_code ?? mo.tracking);
  if (direct) return direct;

  const lists = [mo.fulfillments, mo.packages, mo.shipments];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const rec = asRec(entry);
      const info = asRec(rec.tracking_info ?? rec.tracking);
      const num = asStr(
        rec.tracking_number ??
          rec.tracking_code ??
          rec.trackingNumber ??
          info.number ??
          info.tracking_number ??
          info.code,
      );
      if (num) return num;
    }
  }
  return "";
}

export function extractMerchizeRecipient(mo: JsonRecord): InkhubRecipientInfo {
  const addr = asRec(mo.shipping_address ?? mo.shipping_info ?? mo.buyer ?? mo.customer);
  const firstName = asStr(addr.first_name ?? addr.firstName ?? mo.first_name);
  const lastName = asStr(addr.last_name ?? addr.lastName ?? mo.last_name);
  const fullName =
    asStr(addr.full_name ?? addr.name ?? mo.shipping_name ?? mo.buyer_name ?? mo.customer_name) ||
    `${firstName} ${lastName}`.trim();
  const zipRaw = asStr(addr.zip ?? addr.postal_code ?? addr.zip_code ?? mo.zip);
  const phoneRaw = asStr(addr.phone ?? addr.phone_number ?? mo.phone);
  const address1Raw = asStr(addr.address1 ?? addr.address_1 ?? addr.address ?? mo.address1);

  return {
    customerName: normText(fullName),
    zip5: normalizeZip5(zipRaw),
    phoneDigits: digitsOnly(phoneRaw),
    address1: normText(address1Raw),
  };
}

export function isMerchizeOrderCancelled(mo: JsonRecord): boolean {
  const s1 = normText(asStr(mo.status));
  const s2 = normText(asStr(mo.fulfillment_status));
  const cancelled = new Set(["cancelled", "canceled", "refunded", "void", "voided"]);
  return cancelled.has(s1) || cancelled.has(s2);
}

export function isMerchizeOrderFulfilled(mo: JsonRecord): boolean {
  if (isMerchizeOrderCancelled(mo)) return false;
  const fcObj =
    mo.fulfillment_cost && typeof mo.fulfillment_cost === "object"
      ? asRec(mo.fulfillment_cost)
      : {};
  const doneSet = new Set([
    "fulfilled",
    "pushed",
    "in_production",
    "in-production",
    "in production",
    "printing",
    "shipped",
    "delivered",
    "complete",
    "completed",
    "partially_fulfilled",
    "partial",
    "paid",
  ]);
  const s1 = normText(asStr(mo.fulfillment_status));
  const s2 = normText(asStr(mo.status));
  const s3 = normText(asStr(mo.financial_status ?? fcObj.status));
  if (doneSet.has(s1) || doneSet.has(s2) || doneSet.has(s3) || Boolean(asStr(fcObj.paid_at))) {
    return true;
  }
  if (extractMerchizeTracking(mo)) return true;
  if (Array.isArray(mo.fulfillments) && mo.fulfillments.length > 0) return true;
  const costs = extractMerchizeOrderCosts(mo);
  return Boolean(costs.total && costs.total > 0);
}

function splitCentsEvenly(totalDollars: number, count: number): number[] {
  if (count <= 1) return [Math.round(totalDollars * 100) / 100];
  const totalCents = Math.round(totalDollars * 100);
  const baseCents = Math.floor(totalCents / count);
  const remainder = totalCents - baseCents * count;
  return Array.from({ length: count }, (_, idx) => (baseCents + (idx < remainder ? 1 : 0)) / 100);
}

export const DEFAULT_MERCHIZE_BASE_URL = "https://bo-group-1-1.merchize.com/jtm8idz/bo-api";

/**
 * Accepts either a Merchize store Base URL (e.g. "https://bo-group-1-1.merchize.com/jtm8idz/bo-api")
 * or a full endpoint URL (".../order/external/orders/list-orders-invoice") and resolves the invoice API URL.
 */
export function resolveMerchizeOrdersListUrl(rawUrl?: string | null): string {
  const cleaned = (rawUrl?.trim() || DEFAULT_MERCHIZE_BASE_URL).replace(/\/+$/, "");
  if (/\/list-orders-invoice$/i.test(cleaned)) {
    return cleaned;
  }
  const baseOnly = cleaned.replace(/\/order\/external\/orders\/list$/i, "");
  return `${baseOnly}/order/external/orders/list-orders-invoice`;
}

export function isMerchizeOrderCode(codeNorm: string): boolean {
  return /^[A-Z]{2}-\d{3,}-\d{3,}$/.test(codeNorm);
}

function sumMerchizeAdjustments(arr: unknown): number {
  if (!Array.isArray(arr)) return 0;
  return arr.reduce<number>((sum, entry) => {
    const rec = asRec(entry);
    const val = parseMoney((rec.amount ?? rec.value) as string | number | null);
    return sum + (val ?? 0);
  }, 0);
}

/**
 * 3. Sync Merchize Direct API orders & costs (for orders fulfilled directly on Merchize,
 *    not via InkHub — e.g. "#RK-42996-44453 | #TM39329*").
 *    Also reconciles orders present on Merchize Whole Order sheet tabs.
 */
export async function syncMerchizeCostsFromApi(params: {
  tenantId: string;
  userId: string;
  orderMonth: string;
  storeCode?: string;
  allowMissingToken?: boolean;
}): Promise<{ queriedOrders: number; itemsUpdated: number; costsUpdated: number }> {
  await ensureFulfillmentDefaults(params.tenantId);
  const targetStore = params.storeCode?.trim().toUpperCase() || undefined;

  return withFulfillmentLock(
    `${params.tenantId}:merchize_cost_sync:${params.orderMonth}:${targetStore ?? "ALL"}`,
    60_000,
    async () => {
      const [cred, merchizeFactory] = await Promise.all([
        prisma.ffmGoogleCredential.findUnique({ where: { tenantId: params.tenantId } }),
        prisma.ffmFactory.findFirst({
          where: { tenantId: params.tenantId, code: "MERCHIZE" },
          select: { id: true, code: true },
        }),
      ]);

      let itemsUpdated = 0;
      let costsUpdated = 0;
      let queriedOrders = 0;

      // Step A: Reconcile orders already present on Merchize Whole Order sheet tabs
      if (cred?.serviceAccountJsonEnc && cred.merchizeSheetId) {
        try {
          const { client } = await getTenantSheetsContext(params.tenantId);
          const stores = await prisma.ffmStoreConfig.findMany({
            where: {
              tenantId: params.tenantId,
              isActive: true,
              merchizeWholeTab: { not: null },
              ...(targetStore ? { code: targetStore } : {}),
            },
          });

          for (const store of stores) {
            if (!store.merchizeWholeTab) continue;
            const rows = await client.readRange(
              cred.merchizeSheetId,
              `'${store.merchizeWholeTab}'!A2:B5000`,
            );
            const wholeCodes = new Set<string>();
            for (const row of rows) {
              const code = normalizeOrderCode(row[0] || row[1]);
              if (code) wholeCodes.add(code);
            }
            if (wholeCodes.size === 0) continue;

            const sheetOrders = await prisma.ffmOrder.findMany({
              where: {
                tenantId: params.tenantId,
                storeCode: store.code,
                orderCodeNorm: { in: [...wholeCodes] },
              },
              include: { items: true },
            });

            for (const order of sheetOrders) {
              for (const item of order.items) {
                if (item.status === FfmItemStatus.CANCELLED) continue;
                const eligible =
                  item.factoryCode === "MERCHIZE" ||
                  (item.factoryCode === null && order.items.length === 1);
                if (!eligible) continue;

                const shouldSetFactory = Boolean(merchizeFactory && !item.factoryCode);
                const shouldSetDone =
                  item.status === FfmItemStatus.NEW ||
                  item.status === FfmItemStatus.ROUTED ||
                  item.status === FfmItemStatus.PENDING;

                if (!shouldSetFactory && !shouldSetDone) continue;

                await prisma.ffmOrderItem.update({
                  where: { id: item.id },
                  data: {
                    ...(shouldSetFactory && merchizeFactory
                      ? { factoryId: merchizeFactory.id, factoryCode: merchizeFactory.code }
                      : {}),
                    ...(shouldSetDone ? { status: FfmItemStatus.FF_DONE } : {}),
                    updatedBy: params.userId,
                    version: { increment: 1 },
                  },
                });
                itemsUpdated += 1;
              }
            }
          }
        } catch {
          // Non-fatal: continue to Merchize Direct API if configured
        }
      }

      if (!cred?.merchizeApiTokenEnc) {
        if (params.allowMissingToken) {
          return { queriedOrders, itemsUpdated, costsUpdated };
        }
        throw new Error(
          "Chưa cấu hình Merchize Access Token. Vui lòng vào tab Cấu hình để nhập token Merchize.",
        );
      }

      const token = decrypt(Buffer.from(cred.merchizeApiTokenEnc)).trim();
      const baseUrl = resolveMerchizeOrdersListUrl(cred.merchizeApiUrl);

      // Find candidate items in target month:
      // - MERCHIZE items missing cost or tracking or not yet TRACKING_UPDATED
      // - Unassigned NEW/ROUTED/PENDING items (direct Merchize orders like #TM39329)
      const candidates = await prisma.ffmOrderItem.findMany({
        where: {
          tenantId: params.tenantId,
          status: { not: FfmItemStatus.CANCELLED },
          OR: [
            { factoryCode: "MERCHIZE", totalCost: null },
            { factoryCode: "MERCHIZE", totalCost: 0 },
            { factoryCode: "MERCHIZE", trackingNumber: null },
            {
              factoryCode: null,
              status: { in: [FfmItemStatus.NEW, FfmItemStatus.ROUTED, FfmItemStatus.PENDING] },
            },
          ],
          order: {
            tenantId: params.tenantId,
            orderMonth: params.orderMonth,
            ...(targetStore ? { storeCode: targetStore } : {}),
          },
        },
        include: { order: true },
        orderBy: [{ lineIndex: "asc" }],
      });

      if (candidates.length === 0) {
        return { queriedOrders, itemsUpdated, costsUpdated };
      }

      const byOrderCode = new Map<string, typeof candidates>();
      const ordersById = new Map<
        string,
        { order: (typeof candidates)[number]["order"]; items: typeof candidates }
      >();
      for (const item of candidates) {
        const key = item.order.orderCodeNorm;
        const list = byOrderCode.get(key) ?? [];
        list.push(item);
        byOrderCode.set(key, list);

        const existing = ordersById.get(item.order.id);
        if (existing) {
          existing.items.push(item);
        } else {
          ordersById.set(item.order.id, { order: item.order, items: [item] });
        }
      }

      const orderCodes = [...byOrderCode.keys()];
      queriedOrders = orderCodes.length;

      const extractOrdersArray = (payload: JsonRecord): JsonRecord[] => {
        const dataRec = asRec(payload.data);
        if (Array.isArray(dataRec.orders)) return dataRec.orders as JsonRecord[];
        if (Array.isArray(dataRec.items)) return dataRec.items as JsonRecord[];
        if (Array.isArray(payload.orders)) return payload.orders as JsonRecord[];
        if (Array.isArray(payload.data)) return payload.data as JsonRecord[];
        return [];
      };

      // Query Merchize official invoice API:
      // POST {base}/order/external/orders/list-orders-invoice
      // payload: { orders: [{ code, external_number, identifier }] } in batches of 25
      const fetchedOrders: JsonRecord[] = [];
      const seenMerchizeKey = new Set<string>();
      const pushUniqueOrders = (list: JsonRecord[]) => {
        for (const mo of list) {
          const idKey =
            asStr(mo.code ?? mo.id ?? mo._id ?? mo.external_number) ||
            JSON.stringify(mo).slice(0, 80);
          if (seenMerchizeKey.has(idKey)) continue;
          seenMerchizeKey.add(idKey);
          fetchedOrders.push(mo);
        }
      };

      for (let i = 0; i < orderCodes.length; i += 25) {
        const chunk = orderCodes.slice(i, i + 25);
        const ordersPayload: Array<{
          code: string;
          external_number: string;
          identifier: string;
        }> = [];
        for (const k of chunk) {
          if (isMerchizeOrderCode(k)) {
            ordersPayload.push({ code: k, external_number: "", identifier: "" });
          } else {
            ordersPayload.push({ code: "", external_number: k, identifier: "" });
            ordersPayload.push({ code: "", external_number: `#${k}`, identifier: "" });
          }
        }

        const resp = await fetch(baseUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ orders: ordersPayload }),
        });

        if (resp.status === 401 || resp.status === 403) {
          throw new Error(
            `Merchize từ chối token (HTTP ${resp.status}) — token có thể đã hết hạn, vui lòng dán Access Token mới trong tab Cấu hình.`,
          );
        }
        if (!resp.ok) {
          const text = await resp.text();
          throw new Error(`Merchize API lỗi (${resp.status}): ${text.slice(0, 200)}`);
        }

        const payload = asRec(await resp.json());
        if (payload.success === false) {
          throw new Error(`Merchize API: ${asStr(payload.message) || "request failed"}`);
        }
        pushUniqueOrders(extractOrdersArray(payload));
      }

      for (const mo of fetchedOrders) {
        if (isMerchizeOrderCancelled(mo)) continue;

        const { merchizeCode, matchCodes } = extractMerchizeOrderIdentifiers(mo);

        // Tier 1: Match by external_number / reference / code (e.g. "#TM39329*" -> "TM39329")
        let matchedItems: typeof candidates | undefined;
        for (const c of matchCodes) {
          const found = byOrderCode.get(c);
          if (found && found.length > 0) {
            matchedItems = found;
            break;
          }
        }

        // Tier 2: Fallback match by recipient name + zip5 / phone / address1
        if (!matchedItems) {
          const recipient = extractMerchizeRecipient(mo);
          if (recipient.customerName) {
            for (const entry of ordersById.values()) {
              if (
                isSameRecipientForSplitOrder(recipient, {
                  customerName: entry.order.customerName,
                  zip: entry.order.zip,
                  phone: entry.order.phone,
                  address1: entry.order.address1,
                })
              ) {
                matchedItems = entry.items;
                break;
              }
            }
          }
        }

        if (!matchedItems || matchedItems.length === 0) continue;

        const costs = extractMerchizeOrderCosts(mo);
        const tracking = extractMerchizeTracking(mo);
        const isDone = isMerchizeOrderFulfilled(mo);
        const parentCodeNorm = matchedItems[0].order.orderCodeNorm;
        const cleanMerchizeId =
          merchizeCode && normalizeMerchizeRefCode(merchizeCode) !== parentCodeNorm
            ? merchizeCode.replace(/^#/, "")
            : "";
        const orderIdTag = cleanMerchizeId ? `Order ID: ${cleanMerchizeId}` : "";

        const hasCost = costs.total !== null && costs.total > 0;
        const perTotals =
          hasCost && costs.total !== null ? splitCentsEvenly(costs.total, matchedItems.length) : [];
        const perBases =
          costs.base !== null ? splitCentsEvenly(costs.base, matchedItems.length) : [];
        const perShips =
          costs.shipping !== null ? splitCentsEvenly(costs.shipping, matchedItems.length) : [];

        for (let idx = 0; idx < matchedItems.length; idx++) {
          const item = matchedItems[idx];
          const perTotal = hasCost ? (perTotals[idx] ?? null) : null;
          const perBase = costs.base !== null ? (perBases[idx] ?? null) : null;
          const perShip = costs.shipping !== null ? (perShips[idx] ?? null) : null;

          const shouldSetFactory = Boolean(merchizeFactory && !item.factoryCode);
          const shouldSetTracking = Boolean(tracking && !item.trackingNumber);
          const nextStatus =
            tracking && item.status !== FfmItemStatus.TRACKING_UPDATED
              ? FfmItemStatus.TRACKING_UPDATED
              : isDone &&
                  (item.status === FfmItemStatus.NEW ||
                    item.status === FfmItemStatus.ROUTED ||
                    item.status === FfmItemStatus.PENDING)
                ? FfmItemStatus.FF_DONE
                : shouldSetFactory && item.status === FfmItemStatus.NEW
                  ? FfmItemStatus.ROUTED
                  : item.status;
          const shouldSetStatus = nextStatus !== item.status;
          const shouldSetCost = Boolean(perTotal !== null && item.costSource !== "MANUAL");

          const existingNote = item.factoryNote ?? "";
          const shouldSetNote = Boolean(orderIdTag && !existingNote.includes(orderIdTag));
          const nextNote = shouldSetNote
            ? existingNote
              ? `${orderIdTag} | ${existingNote}`
              : orderIdTag
            : existingNote;
          const shouldClearIssue =
            item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC ||
            (shouldSetCost && item.issueTag === FfmIssueTag.MISSING_COST);

          if (
            !shouldSetFactory &&
            !shouldSetStatus &&
            !shouldSetTracking &&
            !shouldSetCost &&
            !shouldSetNote &&
            !shouldClearIssue
          ) {
            continue;
          }

          await prisma.ffmOrderItem.update({
            where: { id: item.id },
            data: {
              ...(shouldSetFactory && merchizeFactory
                ? { factoryId: merchizeFactory.id, factoryCode: merchizeFactory.code }
                : {}),
              ...(shouldSetStatus ? { status: nextStatus } : {}),
              ...(shouldSetTracking ? { trackingNumber: tracking } : {}),
              ...(shouldSetCost && perTotal !== null
                ? {
                    baseCost: perBase,
                    shippingCost: perShip,
                    totalCost: perTotal,
                    costSource: "MERCHIZE_API",
                    costUpdatedAt: new Date(),
                  }
                : {}),
              ...(shouldSetNote ? { factoryNote: nextNote } : {}),
              ...(shouldClearIssue ? { issueTag: null } : {}),
              updatedBy: params.userId,
              version: { increment: 1 },
            },
          });
          itemsUpdated += 1;
          if (shouldSetCost) costsUpdated += 1;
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
          message: `Sync Merchize (${params.orderMonth}): kiểm tra ${queriedOrders} đơn, cập nhật ${itemsUpdated} item (+${costsUpdated} cost).`,
          metaJson: { queriedOrders, itemsUpdated, costsUpdated },
        },
      });

      return { queriedOrders, itemsUpdated, costsUpdated };
    },
  );
}

/**
 * 3b. Merge standalone MANUAL dot-code orders (e.g. `19831287.38989`) into matching
 *     open items of their parent Shopify NORMAL order (e.g. `#TM39231`), carrying over
 *     factory, status, tracking, cost, and tagging `Order ID: 19831287.38989` on the item.
 *     Removes the redundant MANUAL order once all of its items are merged to prevent double-costing.
 */
export async function mergeSplitManualOrdersIntoParents(params: {
  tenantId: string;
  userId: string;
  storeCode?: string;
}): Promise<{ mergedOrders: number; mergedItems: number }> {
  const targetStore = params.storeCode?.trim().toUpperCase() || undefined;

  const [manualOrders, normalOrders] = await Promise.all([
    prisma.ffmOrder.findMany({
      where: {
        tenantId: params.tenantId,
        orderKind: FfmOrderKind.MANUAL,
        ...(targetStore ? { storeCode: targetStore } : {}),
      },
      include: { items: { orderBy: { lineIndex: "asc" } } },
    }),
    prisma.ffmOrder.findMany({
      where: {
        tenantId: params.tenantId,
        orderKind: FfmOrderKind.NORMAL,
        ...(targetStore ? { storeCode: targetStore } : {}),
        items: {
          some: {
            status: { not: FfmItemStatus.CANCELLED },
            OR: [
              {
                status: {
                  in: [
                    FfmItemStatus.NEW,
                    FfmItemStatus.ROUTED,
                    FfmItemStatus.PENDING,
                    FfmItemStatus.HAS_ISSUE,
                  ],
                },
              },
              { issueTag: FfmIssueTag.MISSING_ITEM_SYNC },
              { totalCost: null },
              { totalCost: { lte: 0 } },
            ],
          },
        },
      },
      include: { items: { orderBy: { lineIndex: "asc" } } },
    }),
  ]);

  if (manualOrders.length === 0 || normalOrders.length === 0) {
    return { mergedOrders: 0, mergedItems: 0 };
  }

  const normalByStoreAndCode = new Map<string, (typeof normalOrders)[number]>();
  for (const ord of normalOrders) {
    normalByStoreAndCode.set(`${ord.storeCode}::${ord.orderCodeNorm}`, ord);
  }

  const isMergeTargetItem = (pItem: (typeof normalOrders)[number]["items"][number]): boolean => {
    if (pItem.status === FfmItemStatus.CANCELLED) return false;
    if (
      pItem.status === FfmItemStatus.NEW ||
      pItem.status === FfmItemStatus.ROUTED ||
      pItem.status === FfmItemStatus.PENDING ||
      pItem.status === FfmItemStatus.HAS_ISSUE
    ) {
      return true;
    }
    if (pItem.issueTag === FfmIssueTag.MISSING_ITEM_SYNC) return true;
    const hasNoCost = pItem.totalCost === null || Number(pItem.totalCost) <= 0;
    const hasNoSplitTag =
      !pItem.factoryNote || !/(?:Order ID|Đơn tách InkHub):/i.test(pItem.factoryNote);
    return hasNoCost && hasNoSplitTag;
  };

  let mergedOrders = 0;
  let mergedItems = 0;

  for (const manual of manualOrders) {
    const activeManualItems = manual.items.filter((it) => it.status !== FfmItemStatus.CANCELLED);
    if (activeManualItems.length === 0) continue;

    // 1. Direct link via originalOrderCode (e.g. "#TM39231" from legacy Sheet Col D)
    let parent: (typeof normalOrders)[number] | undefined;
    if (manual.originalOrderCode) {
      const origNorm = normalizeOrderCode(manual.originalOrderCode);
      if (origNorm) {
        parent = normalByStoreAndCode.get(`${manual.storeCode}::${origNorm}`);
      }
    }

    // 2. Fallback: same store + same normalized customerName within 30 days + eligible target item
    if (!parent) {
      const manualCust = normText(manual.customerName);
      if (manualCust) {
        parent = normalOrders.find((ord) => {
          if (ord.storeCode !== manual.storeCode) return false;
          if (normText(ord.customerName) !== manualCust) return false;
          const diffDays =
            Math.abs(ord.orderDate.getTime() - manual.orderDate.getTime()) / (24 * 60 * 60 * 1000);
          if (diffDays > 30) return false;
          return ord.items.some(isMergeTargetItem);
        });
      }
    }

    if (!parent) continue;

    const matchedPairs: Array<{
      manualItem: (typeof activeManualItems)[number];
      parentItem: (typeof parent.items)[number];
    }> = [];
    const usedParentItemIds = new Set<string>();

    for (const mItem of activeManualItems) {
      const mTitle = normText(mItem.parsedTitle);
      const mSize = normalizeSizeKey(mItem.size);

      const candidate =
        parent.items.find((pItem) => {
          if (usedParentItemIds.has(pItem.id)) return false;
          if (!isMergeTargetItem(pItem)) return false;
          const titleSame = Boolean(mTitle && normText(pItem.parsedTitle) === mTitle);
          const colorSame = !mItem.color || !pItem.color || isColorMatch(mItem.color, pItem.color);
          const sizeSame = !mSize || !pItem.size || normalizeSizeKey(pItem.size) === mSize;
          return titleSame && colorSame && sizeSame;
        }) ??
        parent.items.find((pItem) => {
          if (usedParentItemIds.has(pItem.id)) return false;
          if (!isMergeTargetItem(pItem)) return false;
          const colorSame = Boolean(
            mItem.color && pItem.color && isColorMatch(mItem.color, pItem.color),
          );
          const sizeSame = Boolean(mSize && pItem.size && normalizeSizeKey(pItem.size) === mSize);
          return colorSame && sizeSame;
        });

      if (candidate) {
        usedParentItemIds.add(candidate.id);
        matchedPairs.push({ manualItem: mItem, parentItem: candidate });
      }
    }

    if (matchedPairs.length === 0) continue;

    const splitOrderTag = `Order ID: ${manual.orderCode}`;
    const allManualItemsMerged = matchedPairs.length === activeManualItems.length;

    await prisma.$transaction(async (tx) => {
      for (const { manualItem, parentItem } of matchedPairs) {
        const cleanedParentNote = (parentItem.factoryNote ?? "")
          .replace(/Thiếu item trên InkHub \([^)]*\) — kiểm tra SKU\/Printify(\s*\|\s*)?/g, "")
          .trim();
        const nextNote = cleanedParentNote.includes(splitOrderTag)
          ? cleanedParentNote
          : cleanedParentNote
            ? `${splitOrderTag} | ${cleanedParentNote}`
            : splitOrderTag;

        const hasManualCost = manualItem.totalCost !== null && Number(manualItem.totalCost) > 0;
        const nextStatus =
          manualItem.status !== FfmItemStatus.NEW ? manualItem.status : parentItem.status;

        await tx.ffmOrderItem.update({
          where: { id: parentItem.id },
          data: {
            ...(manualItem.factoryId && manualItem.factoryCode
              ? { factoryId: manualItem.factoryId, factoryCode: manualItem.factoryCode }
              : {}),
            status: nextStatus,
            ...(manualItem.trackingNumber && !parentItem.trackingNumber
              ? { trackingNumber: manualItem.trackingNumber }
              : {}),
            ...(manualItem.imageUrl && !parentItem.imageUrl
              ? { imageUrl: manualItem.imageUrl }
              : {}),
            ...(hasManualCost && parentItem.costSource !== "MANUAL"
              ? {
                  baseCost: manualItem.baseCost,
                  shippingCost: manualItem.shippingCost,
                  totalCost: manualItem.totalCost,
                  costSource: manualItem.costSource ?? "INKHUB",
                  costUpdatedAt: manualItem.costUpdatedAt ?? new Date(),
                }
              : {}),
            issueTag: null,
            factoryNote: nextNote,
            updatedBy: params.userId,
            version: { increment: 1 },
          },
        });

        parentItem.status = nextStatus;
        parentItem.issueTag = null;
        parentItem.factoryNote = nextNote;
        mergedItems += 1;
      }

      if (allManualItemsMerged) {
        await tx.ffmOrder.delete({ where: { id: manual.id } });
        mergedOrders += 1;
      }
    });
  }

  return { mergedOrders, mergedItems };
}

/**
 * 3c. Unified one-click reconciliation across InkHub Live (Printify/Beeful/Dreamship),
 *     CKF Google Sheet, Merchize (Sheet + Direct API), and split MANUAL order merging.
 */
export async function reconcileAllFulfillmentSources(params: {
  tenantId: string;
  userId: string;
  orderMonth: string;
  storeCode?: string;
  daysBack?: number;
}) {
  const daysBack = Math.min(60, Math.max(1, params.daysBack ?? 30));

  let inkhub: Awaited<ReturnType<typeof syncInkhubLiveToFfm>> | null = null;
  let inkhubError: string | null = null;
  try {
    inkhub = await syncInkhubLiveToFfm({
      tenantId: params.tenantId,
      userId: params.userId,
      daysBack,
      storeCode: params.storeCode,
    });
  } catch (err) {
    inkhubError = err instanceof Error ? err.message : "Lỗi đồng bộ InkHub";
  }

  let ckf: Awaited<ReturnType<typeof syncCkfCostsFromSheet>> | null = null;
  let ckfError: string | null = null;
  try {
    ckf = await syncCkfCostsFromSheet({
      tenantId: params.tenantId,
      userId: params.userId,
      storeCode: params.storeCode,
    });
  } catch (err) {
    ckfError = err instanceof Error ? err.message : "Lỗi đồng bộ CKF Sheet";
  }

  let merchize: Awaited<ReturnType<typeof syncMerchizeCostsFromApi>> | null = null;
  let merchizeError: string | null = null;
  try {
    merchize = await syncMerchizeCostsFromApi({
      tenantId: params.tenantId,
      userId: params.userId,
      orderMonth: params.orderMonth,
      storeCode: params.storeCode,
      allowMissingToken: true,
    });
  } catch (err) {
    merchizeError = err instanceof Error ? err.message : "Lỗi đồng bộ Merchize";
  }

  let merged: { mergedOrders: number; mergedItems: number } = {
    mergedOrders: 0,
    mergedItems: 0,
  };
  try {
    merged = await mergeSplitManualOrdersIntoParents({
      tenantId: params.tenantId,
      userId: params.userId,
      storeCode: params.storeCode,
    });
  } catch {
    // Non-fatal
  }

  const totalItemsUpdated =
    (inkhub?.itemsUpdated ?? 0) +
    (ckf?.itemsUpdated ?? 0) +
    (merchize?.itemsUpdated ?? 0) +
    merged.mergedItems;
  const totalCostsUpdated =
    (inkhub?.costsUpdated ?? 0) + (ckf?.costsUpdated ?? 0) + (merchize?.costsUpdated ?? 0);

  return {
    totalItemsUpdated,
    totalCostsUpdated,
    inkhub,
    inkhubError,
    ckf,
    ckfError,
    merchize,
    merchizeError,
    merged,
  };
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
