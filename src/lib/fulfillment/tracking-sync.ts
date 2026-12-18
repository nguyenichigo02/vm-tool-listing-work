import { FfmItemStatus, FfmTrackingState } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ensureFulfillmentDefaults, getTenantSheetsContext } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import {
  classifyTrackingCarrier,
  extractOrderNumberInt,
  isReshipOrderCode,
  normAlnum,
  normalizeLastMileNumber,
  normalizeOrderCode,
  normText,
  parseYanwenPasteDetailed,
  YANWEN_UL_RE,
} from "./normalize";
import { getFfmShopifyClient } from "./shopify";

const SKIP_TRACKING_STATUSES = ["refund", "return", "cancel", "cancelled"];
const YANWEN_BATCH_SIZE = 50;

function parseUsDateSafe(raw: string): Date | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (us) {
    const m = Number(us[1]);
    const d = Number(us[2]);
    let y = Number(us[3]);
    if (y < 100) y += 2000;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const iso = new Date(s);
  return Number.isNaN(iso.getTime()) ? null : iso;
}

export async function syncTrackingFromSupplier(params: {
  tenantId: string;
  userId: string;
}): Promise<{ added: number; skipped: number; storesProcessed: number }> {
  await ensureFulfillmentDefaults(params.tenantId);

  return withFulfillmentLock(`${params.tenantId}:tracking_sync_supplier`, 45_000, async () => {
    const { client, cred } = await getTenantSheetsContext(params.tenantId);
    const stores = await prisma.ffmStoreConfig.findMany({
      where: {
        tenantId: params.tenantId,
        isActive: true,
        ckfTabName: { not: null },
      },
      orderBy: { code: "asc" },
    });

    let added = 0;
    let skipped = 0;

    for (const store of stores) {
      if (!store.ckfTabName) continue;
      const rawValues = await client.readRange(cred.ckfSheetId, `'${store.ckfTabName}'!A1:Z15000`);
      if (rawValues.length < 2) continue;
      const headers = (rawValues[0] ?? []).map((h) =>
        String(h ?? "")
          .trim()
          .toLowerCase()
          .replace(/\s+/g, " "),
      );
      const colIdx = (name: string, fallback: number): number => {
        const i = headers.indexOf(name);
        return i >= 0 ? i : fallback;
      };
      const iDate = colIdx("processing date", 0);
      const iOrder = colIdx("order number", 3);
      const iTrack = colIdx("tracking number", 4);
      const iStatus = colIdx("status", 5);
      const iItem = colIdx("item name", 19);
      const values = rawValues.slice(1);
      const startDate = store.trackingStartDate ? new Date(store.trackingStartDate) : null;
      const startAfterNum = store.trackingStartAfterOrder
        ? extractOrderNumberInt(store.trackingStartAfterOrder)
        : 0;

      // Group items by key = Store|Order|TrackingNo (Yanwen UL or direct US last-mile)
      const grouped = new Map<
        string,
        {
          orderCode: string;
          orderNumberInt: number;
          processingDate: Date | null;
          yanwenNo: string;
          directLastMile: string;
          items: string[];
          isCancelled: boolean;
        }
      >();

      for (const row of values) {
        const procDate = parseUsDateSafe(row[iDate] ?? "");
        const orderCode = (row[iOrder] ?? "").trim();
        const rawTracking = (row[iTrack] ?? "").trim().toUpperCase();
        const status = normText(row[iStatus]);
        const itemName = (row[iItem] ?? "").trim();

        const isYanwenUl = YANWEN_UL_RE.test(rawTracking);
        const directLastMile = isYanwenUl ? "" : normalizeLastMileNumber(rawTracking);
        if (!orderCode || (!isYanwenUl && !directLastMile)) continue;
        if (startDate && procDate && procDate < startDate) continue;
        const ordNum = extractOrderNumberInt(orderCode);
        if (startAfterNum > 0 && ordNum > 0 && ordNum <= startAfterNum) continue;

        const trackingKeyCode = isYanwenUl ? rawTracking : directLastMile;
        const key = `${store.code}|${orderCode}|${trackingKeyCode}`;
        const cur = grouped.get(key) ?? {
          orderCode,
          orderNumberInt: ordNum,
          processingDate: procDate,
          yanwenNo: trackingKeyCode,
          directLastMile,
          items: [],
          isCancelled: false,
        };
        if (itemName && !cur.items.includes(itemName)) {
          cur.items.push(itemName);
        }
        if (SKIP_TRACKING_STATUSES.some((s) => status.includes(s))) {
          cur.isCancelled = true;
        }
        grouped.set(key, cur);
      }

      // Flag orders carrying >1 active (non-cancelled) tracking number (split shipment, matching Mã.gs ulPerOrder)
      const trackingCountPerOrder = new Map<string, number>();
      for (const entry of grouped.values()) {
        if (entry.isCancelled) continue;
        const ok = `${store.code}|${normalizeOrderCode(entry.orderCode)}`;
        trackingCountPerOrder.set(ok, (trackingCountPerOrder.get(ok) ?? 0) + 1);
      }

      const existingRows = await prisma.ffmTrackingQueue.findMany({
        where: { tenantId: params.tenantId, storeCode: store.code },
        select: { id: true, key: true, state: true, itemsSummary: true },
      });
      const existingByKey = new Map(existingRows.map((r) => [r.key, r]));

      for (const [key, entry] of grouped.entries()) {
        const nextItemsSummary = entry.items.join(" ; ");
        const ex = existingByKey.get(key);
        if (ex) {
          if (
            ex.state !== FfmTrackingState.DONE &&
            ex.state !== FfmTrackingState.SKIPPED &&
            nextItemsSummary &&
            nextItemsSummary !== ex.itemsSummary
          ) {
            await prisma.ffmTrackingQueue.update({
              where: { id: ex.id },
              data: { itemsSummary: nextItemsSummary },
            });
          }
          skipped += 1;
          continue;
        }
        const isReship = isReshipOrderCode(entry.orderCode);
        const isSplitShipment =
          (trackingCountPerOrder.get(`${store.code}|${normalizeOrderCode(entry.orderCode)}`) ?? 0) >
          1;
        const directClassified = entry.directLastMile
          ? classifyTrackingCarrier(entry.directLastMile)
          : null;
        const initialState = entry.isCancelled
          ? FfmTrackingState.SKIPPED
          : isReship || isSplitShipment
            ? FfmTrackingState.REVIEW
            : directClassified
              ? FfmTrackingState.READY
              : FfmTrackingState.WAITING;
        const initialNote = entry.isCancelled
          ? "Supplier sheet marked refund/return/cancel"
          : isReship
            ? "Reship order number (suffix) — confirm which Shopify order to update"
            : isSplitShipment
              ? "Order has more than one Yanwen number (split shipment)"
              : null;
        await prisma.ffmTrackingQueue.create({
          data: {
            tenantId: params.tenantId,
            key,
            storeCode: store.code,
            orderCode: entry.orderCode,
            orderNumberInt: entry.orderNumberInt,
            processingDate: entry.processingDate,
            yanwenNo: entry.yanwenNo,
            itemsSummary: nextItemsSummary,
            ...(directClassified
              ? {
                  lastMileCarrier: directClassified.carrier,
                  lastMileNo: directClassified.lastMileNo,
                  trackingUrl: directClassified.trackingUrl || null,
                  trackingStatus: "In Transit",
                }
              : {}),
            state: initialState,
            note: initialNote,
          },
        });
        added += 1;
      }
    }

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        userId: params.userId,
        module: "TRACKING_SYNC",
        level: "INFO",
        resultCode: "SYNCED_SUPPLIER",
        message: `Đồng bộ Tracking từ CKF: thêm ${added} mã Yanwen mới, bỏ qua ${skipped} mã đã có.`,
      },
    });

    return { added, skipped, storesProcessed: stores.length };
  });
}

export async function applyYanwenPaste(params: {
  tenantId: string;
  userId: string;
  rawText: string;
}): Promise<{
  parsedCount: number;
  updatedCount: number;
  readyCount: number;
  reviewCount: number;
}> {
  const blocks = parseYanwenPasteDetailed(params.rawText);
  if (blocks.length === 0) {
    return { parsedCount: 0, updatedCount: 0, readyCount: 0, reviewCount: 0 };
  }

  const parsedWithLastMile = blocks.filter((b) => Boolean(b.lastMileNo));
  const byYanwen = new Map(blocks.map((p) => [p.yanwenNo, p]));
  const rows = await prisma.ffmTrackingQueue.findMany({
    where: {
      tenantId: params.tenantId,
      yanwenNo: { in: Array.from(byYanwen.keys()) },
      state: { in: [FfmTrackingState.WAITING, FfmTrackingState.REVIEW, FfmTrackingState.READY] },
    },
  });

  const now = new Date();
  let updatedCount = 0;
  let readyCount = 0;
  let reviewCount = 0;

  for (const row of rows) {
    const hit = byYanwen.get(row.yanwenNo);
    if (!hit) continue;

    if (!hit.lastMileNo) {
      if (hit.status) {
        const isException = /exception|returned|undelivered|end[_ ]of[_ ]tracking/i.test(
          hit.status,
        );
        await prisma.ffmTrackingQueue.update({
          where: { id: row.id },
          data: {
            trackingStatus: hit.status,
            ...(isException
              ? {
                  state: FfmTrackingState.REVIEW,
                  note: `Yanwen status ${hit.status} and no last-mile number`,
                }
              : {}),
            lastCheckAt: now,
          },
        });
        updatedCount += 1;
        if (isException) reviewCount += 1;
      }
      continue;
    }

    const isReship = isReshipOrderCode(row.orderCode);
    const keepSplitReview =
      row.state === FfmTrackingState.REVIEW &&
      Boolean(row.note && /split shipment|more than one Yanwen/i.test(row.note));
    const nextState =
      isReship || keepSplitReview ? FfmTrackingState.REVIEW : FfmTrackingState.READY;
    const isStaleMissingNote =
      !row.note || /Thiếu mã last-mile|Yanwen status|Đơn giao 1 phần/i.test(row.note);
    const nextNote = isReship
      ? "Reship order number (suffix) — confirm which Shopify order to update"
      : keepSplitReview
        ? row.note
        : isStaleMissingNote
          ? null
          : row.note;

    await prisma.ffmTrackingQueue.update({
      where: { id: row.id },
      data: {
        trackingStatus: hit.status || "In Transit",
        lastMileCarrier: hit.carrier,
        lastMileNo: hit.lastMileNo,
        trackingUrl: hit.trackingUrl || null,
        state: nextState,
        note: nextNote,
        lastCheckAt: now,
      },
    });

    updatedCount += 1;
    if (nextState === FfmTrackingState.READY) readyCount += 1;
    if (nextState === FfmTrackingState.REVIEW) reviewCount += 1;
  }

  await prisma.ffmSyncLog.create({
    data: {
      tenantId: params.tenantId,
      userId: params.userId,
      module: "TRACKING_SYNC",
      level: "INFO",
      resultCode: "YANWEN_PASTE",
      message: `Đọc kết quả Yanwen: nhận diện ${parsedWithLastMile.length}/${blocks.length} mã có US tracking, cập nhật ${updatedCount} dòng (${readyCount} READY, ${reviewCount} REVIEW).`,
    },
  });

  return { parsedCount: parsedWithLastMile.length, updatedCount, readyCount, reviewCount };
}

export async function getTrackingSummary(tenantId: string) {
  const [cred, rows] = await Promise.all([
    prisma.ffmGoogleCredential.findUnique({
      where: { tenantId },
      select: { stuckDays: true, lookupMode: true },
    }),
    prisma.ffmTrackingQueue.findMany({
      where: { tenantId },
      orderBy: [{ orderNumberInt: "asc" }, { processingDate: "asc" }],
    }),
  ]);

  const stuckDays = cred?.stuckDays ?? 14;
  const nowMs = Date.now();
  const byStore = new Map<
    string,
    {
      storeCode: string;
      done: number;
      ready: number;
      waiting: number;
      review: number;
      skipped: number;
      lateWaiting: number;
      nextOrder: string | null;
    }
  >();

  const needManual: typeof rows = [];
  const waitingNoUs: Array<
    (typeof rows)[number] & { daysSinceProcessing: number; isLate: boolean }
  > = [];
  const needLookupEntries: Array<{ yanwenNo: string; days: number }> = [];
  const needLookupSeen = new Set<string>();

  for (const r of rows) {
    const s = byStore.get(r.storeCode) ?? {
      storeCode: r.storeCode,
      done: 0,
      ready: 0,
      waiting: 0,
      review: 0,
      skipped: 0,
      lateWaiting: 0,
      nextOrder: null,
    };

    if (r.state === FfmTrackingState.DONE) s.done += 1;
    if (r.state === FfmTrackingState.READY) s.ready += 1;
    if (r.state === FfmTrackingState.WAITING) s.waiting += 1;
    if (r.state === FfmTrackingState.REVIEW) s.review += 1;
    if (r.state === FfmTrackingState.SKIPPED) s.skipped += 1;

    if (
      !s.nextOrder &&
      (r.state === FfmTrackingState.WAITING ||
        r.state === FfmTrackingState.READY ||
        r.state === FfmTrackingState.REVIEW)
    ) {
      s.nextOrder = r.orderCode;
    }

    const days = r.processingDate
      ? Math.floor((nowMs - r.processingDate.getTime()) / (24 * 60 * 60 * 1000))
      : 0;

    if (r.state === FfmTrackingState.REVIEW) {
      needManual.push(r);
      if (!r.lastMileNo && YANWEN_UL_RE.test(r.yanwenNo) && !needLookupSeen.has(r.yanwenNo)) {
        needLookupSeen.add(r.yanwenNo);
        needLookupEntries.push({ yanwenNo: r.yanwenNo, days });
      }
    }

    if (r.state === FfmTrackingState.WAITING) {
      const isLate = days >= stuckDays;
      if (isLate) s.lateWaiting += 1;
      waitingNoUs.push({ ...r, daysSinceProcessing: days, isLate });
      if (!r.lastMileNo && YANWEN_UL_RE.test(r.yanwenNo) && !needLookupSeen.has(r.yanwenNo)) {
        needLookupSeen.add(r.yanwenNo);
        needLookupEntries.push({ yanwenNo: r.yanwenNo, days });
      }
    }

    byStore.set(r.storeCode, s);
  }

  // Sort oldest-first (matching Mã.gs rowsNeedingLookup_) so Batch 1 always checks the orders
  // most likely to already have US last-mile tracking.
  const needLookupNums = needLookupEntries
    .sort((a, b) => b.days - a.days)
    .map((e) => e.yanwenNo);

  const yanwenBatches: Array<{ index: number; count: number; rangeLabel: string; url: string }> =
    [];
  for (let i = 0; i < needLookupNums.length; i += YANWEN_BATCH_SIZE) {
    const chunk = needLookupNums.slice(i, i + YANWEN_BATCH_SIZE);
    yanwenBatches.push({
      index: yanwenBatches.length + 1,
      count: chunk.length,
      rangeLabel: `${chunk[0]} … ${chunk[chunk.length - 1]}`,
      url: `https://track.yw56.com.cn/en/querydel?nums=${encodeURIComponent(chunk.join(","))}`,
    });
  }

  return {
    stuckDays,
    lookupMode: cred?.lookupMode ?? "PASTE",
    stores: Array.from(byStore.values()),
    needManual,
    waitingNoUs: waitingNoUs.sort((a, b) => b.daysSinceProcessing - a.daysSinceProcessing),
    yanwenBatches,
  };
}

interface ShopifyOrderLookupResponse {
  orders: {
    nodes: Array<{
      id: string;
      name: string;
      cancelledAt: string | null;
      displayFulfillmentStatus: string;
      fulfillments: Array<{
        status: string;
        trackingInfo: Array<{ number: string | null }>;
      }>;
      fulfillmentOrders: {
        nodes: Array<{
          id: string;
          status: string;
          lineItems: {
            nodes: Array<{
              id: string;
              remainingQuantity: number;
              lineItem: { title: string } | null;
            }>;
          };
        }>;
      };
    }>;
  };
}

interface ShopifyFulfillmentCreateResponse {
  fulfillmentCreate: {
    fulfillment: { id: string; status: string } | null;
    userErrors: Array<{ field: string[] | null; message: string }>;
  };
}

const FIND_ORDER_FOR_FULFILL_QUERY = `
query FindOrderForTracking($query: String!) {
  orders(first: 5, query: $query) {
    nodes {
      id
      name
      cancelledAt
      displayFulfillmentStatus
      fulfillments(first: 20) {
        status
        trackingInfo { number }
      }
      fulfillmentOrders(first: 15) {
        nodes {
          id
          status
          lineItems(first: 50) {
            nodes {
              id
              remainingQuantity
              lineItem { title }
            }
          }
        }
      }
    }
  }
}
`;

function matchSheetItemTitle(sheetNorm: string, shopifyNorm: string): boolean {
  return Boolean(
    sheetNorm &&
      shopifyNorm &&
      (sheetNorm === shopifyNorm ||
        sheetNorm.includes(shopifyNorm) ||
        shopifyNorm.includes(sheetNorm)),
  );
}

const FULFILLMENT_CREATE_MUTATION = `
mutation CreateTrackingFulfillment($fulfillment: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $fulfillment) {
    fulfillment { id status }
    userErrors { field message }
  }
}
`;

export async function pushApprovedTrackingToShopify(params: {
  tenantId: string;
  userId: string;
  storeCode?: string;
}): Promise<{ pushed: number; skipped: number; review: number }> {
  const storeFilter = params.storeCode?.toUpperCase();
  const lockSuffix = storeFilter || "ALL";

  return withFulfillmentLock(`${params.tenantId}:tracking_push:${lockSuffix}`, 60_000, async () => {
    const cred = await prisma.ffmGoogleCredential.findUnique({
      where: { tenantId: params.tenantId },
      select: { notifyCustomer: true, notifyIfDelivered: true },
    });
    const notifyCustomer = cred?.notifyCustomer ?? true;
    const notifyIfDelivered = cred?.notifyIfDelivered ?? false;

    const approvedRows = await prisma.ffmTrackingQueue.findMany({
      where: {
        tenantId: params.tenantId,
        approved: true,
        state: { in: [FfmTrackingState.READY, FfmTrackingState.REVIEW] },
        ...(storeFilter ? { storeCode: storeFilter } : {}),
      },
      orderBy: { orderNumberInt: "asc" },
      take: 250,
    });

    let pushed = 0;
    let skipped = 0;
    let review = 0;

    for (const row of approvedRows) {
      if (!row.lastMileNo) {
        await prisma.ffmTrackingQueue.update({
          where: { id: row.id },
          data: { state: FfmTrackingState.REVIEW, approved: false, note: "Thiếu mã last-mile." },
        });
        review += 1;
        continue;
      }

      try {
        const { client } = await getFfmShopifyClient(params.tenantId, row.storeCode);
        const cleanName = normalizeOrderCode(row.orderCode);
        const lookup = await client.graphql<ShopifyOrderLookupResponse>(
          FIND_ORDER_FOR_FULFILL_QUERY,
          { query: `name:#${cleanName} OR name:${cleanName}` },
        );

        const order = lookup.orders.nodes.find((o) => normalizeOrderCode(o.name) === cleanName);
        if (!order) {
          await prisma.ffmTrackingQueue.update({
            where: { id: row.id },
            data: {
              state: FfmTrackingState.REVIEW,
              approved: false,
              note: `Không tìm thấy đơn ${row.orderCode} trên Shopify.`,
            },
          });
          review += 1;
          continue;
        }

        if (order.cancelledAt) {
          await prisma.ffmTrackingQueue.update({
            where: { id: row.id },
            data: {
              state: FfmTrackingState.SKIPPED,
              approved: false,
              note: "Đơn đã bị hủy (Cancelled) trên Shopify.",
            },
          });
          skipped += 1;
          continue;
        }

        if (order.displayFulfillmentStatus === "FULFILLED") {
          await prisma.ffmTrackingQueue.update({
            where: { id: row.id },
            data: {
              state: FfmTrackingState.SKIPPED,
              approved: false,
              note: "Đã Fulfilled trên Shopify từ trước.",
            },
          });
          skipped += 1;
          continue;
        }

        const existingTrackings = new Set(
          (order.fulfillments ?? [])
            .filter((f) => f.status !== "CANCELLED" && f.status !== "ERROR")
            .flatMap((f) => f.trackingInfo ?? [])
            .map((t) =>
              String(t.number ?? "")
                .trim()
                .toUpperCase(),
            )
            .filter(Boolean),
        );
        if (existingTrackings.has(row.lastMileNo.trim().toUpperCase())) {
          await prisma.ffmTrackingQueue.update({
            where: { id: row.id },
            data: {
              state: FfmTrackingState.SKIPPED,
              approved: false,
              note: `Tracking ${row.lastMileNo} đã có sẵn trên đơn Shopify.`,
            },
          });
          skipped += 1;
          continue;
        }

        const openFos = order.fulfillmentOrders.nodes.filter(
          (fo) =>
            (fo.status === "OPEN" || fo.status === "IN_PROGRESS") &&
            fo.lineItems.nodes.some((li) => li.remainingQuantity > 0),
        );
        const heldFos = order.fulfillmentOrders.nodes.filter(
          (fo) => fo.status === "ON_HOLD" || fo.status === "SCHEDULED",
        );

        if (openFos.length === 0) {
          await prisma.ffmTrackingQueue.update({
            where: { id: row.id },
            data: {
              state: heldFos.length > 0 ? FfmTrackingState.REVIEW : FfmTrackingState.SKIPPED,
              approved: false,
              note:
                heldFos.length > 0
                  ? "Unfulfilled items đang ON HOLD / scheduled trên Shopify."
                  : "Không còn fulfillmentOrder nào đang mở.",
            },
          });
          if (heldFos.length > 0) review += 1;
          else skipped += 1;
          continue;
        }

        // Ported from Mã.gs `pushOne_`: on READY rows (not manually forced from REVIEW),
        // verify every open unfulfilled item on Shopify matches an item listed in CKF sheet
        // so we never accidentally attach CKF's tracking to an unfulfilled Printify/Merchize item.
        const force = row.state === FfmTrackingState.REVIEW;
        const sheetItems = (row.itemsSummary ?? "")
          .split(" ; ")
          .map((s) => normAlnum(s))
          .filter(Boolean);
        const openLines = openFos.flatMap((fo) =>
          fo.lineItems.nodes
            .filter((li) => li.remainingQuantity > 0)
            .map((li) => ({ foId: fo.id, li })),
        );
        if (!force && sheetItems.length > 0) {
          const unmatched = openLines.filter((l) => {
            const titleNorm = normAlnum(l.li.lineItem?.title);
            return titleNorm && !sheetItems.some((s) => matchSheetItemTitle(s, titleNorm));
          });
          if (unmatched.length > 0) {
            const names = unmatched
              .map((u) => u.li.lineItem?.title || u.li.id)
              .slice(0, 3)
              .join(", ");
            await prisma.ffmTrackingQueue.update({
              where: { id: row.id },
              data: {
                state: FfmTrackingState.REVIEW,
                approved: false,
                note: `Unfulfilled item không có trong sheet CKF: ${names} — tick Approve để vẫn đẩy.`,
              },
            });
            review += 1;
            continue;
          }
        }

        const isDelivered = normText(row.trackingStatus).includes("delivered");
        const shouldNotify = isDelivered ? notifyIfDelivered : notifyCustomer;

        const created = await client.graphql<ShopifyFulfillmentCreateResponse>(
          FULFILLMENT_CREATE_MUTATION,
          {
            fulfillment: {
              notifyCustomer: shouldNotify,
              trackingInfo: {
                company: row.lastMileCarrier || "Other",
                number: row.lastMileNo,
                ...(row.trackingUrl ? { url: row.trackingUrl } : {}),
              },
              lineItemsByFulfillmentOrder: openFos.map((fo) => ({
                fulfillmentOrderId: fo.id,
                fulfillmentOrderLineItems: fo.lineItems.nodes
                  .filter((li) => li.remainingQuantity > 0)
                  .map((li) => ({ id: li.id, quantity: li.remainingQuantity })),
              })),
            },
          },
        );

        const errors = created.fulfillmentCreate.userErrors ?? [];
        if (errors.length > 0) {
          await prisma.ffmTrackingQueue.update({
            where: { id: row.id },
            data: {
              state: FfmTrackingState.REVIEW,
              approved: false,
              note: `Shopify lỗi: ${errors.map((e) => e.message).join("; ")}`,
            },
          });
          review += 1;
          continue;
        }

        const now = new Date();
        await prisma.ffmTrackingQueue.update({
          where: { id: row.id },
          data: {
            state: FfmTrackingState.DONE,
            approved: false,
            pushedAt: now,
            pushedById: params.userId,
            note:
              order.displayFulfillmentStatus === "PARTIALLY_FULFILLED"
                ? "Filled Unfulfilled section of partial order"
                : "Fulfilled",
          },
        });

        // Update only CKF / unassigned untracked items on FFM Master (never overwrite
        // another factory's tracking number on mixed orders like #TM38500).
        await prisma.ffmOrderItem.updateMany({
          where: {
            tenantId: params.tenantId,
            status: { not: FfmItemStatus.CANCELLED },
            trackingNumber: null,
            OR: [{ factoryCode: "CKF" }, { factoryCode: null }],
            order: {
              tenantId: params.tenantId,
              storeCode: row.storeCode,
              orderCodeNorm: cleanName,
            },
          },
          data: {
            status: FfmItemStatus.TRACKING_UPDATED,
            trackingNumber: row.lastMileNo,
            updatedBy: params.userId,
            version: { increment: 1 },
          },
        });

        pushed += 1;
      } catch (err) {
        await prisma.ffmTrackingQueue.update({
          where: { id: row.id },
          data: {
            state: FfmTrackingState.REVIEW,
            approved: false,
            note: err instanceof Error ? err.message : "Lỗi đẩy Shopify.",
          },
        });
        review += 1;
      }
    }

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        userId: params.userId,
        module: "TRACKING_SYNC",
        storeCode: storeFilter ?? null,
        level: review > 0 ? "WARN" : "INFO",
        resultCode: "PUSHED_SHOPIFY",
        message: `Đẩy Tracking lên Shopify: thành công ${pushed}, bỏ qua ${skipped}, cần review ${review}.`,
      },
    });

    return { pushed, skipped, review };
  });
}

const CHECK_SHOPIFY_TRACKING_QUERY = `
query FfmCheckOrderTrackings($query: String!) {
  orders(first: 50, query: $query) {
    nodes {
      id
      name
      cancelledAt
      displayFulfillmentStatus
      fulfillments(first: 10) {
        status
        trackingInfo {
          company
          number
          url
        }
      }
    }
  }
}
`;

interface CheckShopifyTrackingResponse {
  orders: {
    nodes: Array<{
      id: string;
      name: string;
      cancelledAt: string | null;
      displayFulfillmentStatus: string;
      fulfillments: Array<{
        status: string;
        trackingInfo: Array<{
          company: string | null;
          number: string | null;
          url: string | null;
        }>;
      }>;
    }>;
  };
}

/**
 * Checks pending tracking queue rows (WAITING / READY / REVIEW) directly against Shopify.
 * Orders that already have tracking info or are FULFILLED on Shopify are marked DONE;
 * cancelled orders are marked SKIPPED. Leaves only genuinely unfulfilled orders waiting.
 */
export async function reconcileTrackingWithShopify(params: {
  tenantId: string;
  userId: string;
  storeCode?: string;
}): Promise<{
  checked: number;
  markedDone: number;
  markedSkipped: number;
  reopened: number;
  stillPending: number;
  errors: string[];
}> {
  const storeFilter = params.storeCode?.trim().toUpperCase() || undefined;

  return withFulfillmentLock(
    `${params.tenantId}:tracking_check_shopify:${storeFilter ?? "ALL"}`,
    120_000,
    async () => {
      // Check pending rows (WAITING / READY / REVIEW) PLUS any DONE/SKIPPED rows from the last
      // 45 days that were NEVER pushed by Tracking Sync (`pushedById: null`) — regardless of note —
      // to self-heal PARTIALLY_FULFILLED orders (e.g. #TM38500 where a Beeful shirt had tracking
      // on Shopify while the CKF Quilted Tote Bag was still Unfulfilled).
      const reopenCutoff = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
      const candidateRows = await prisma.ffmTrackingQueue.findMany({
        where: {
          tenantId: params.tenantId,
          ...(storeFilter ? { storeCode: storeFilter } : {}),
          OR: [
            {
              state: {
                in: [FfmTrackingState.WAITING, FfmTrackingState.READY, FfmTrackingState.REVIEW],
              },
            },
            {
              state: { in: [FfmTrackingState.DONE, FfmTrackingState.SKIPPED] },
              pushedById: null,
              OR: [
                { processingDate: { gte: reopenCutoff } },
                { note: { startsWith: "Đã có tracking trên Shopify" } },
              ],
            },
          ],
        },
        orderBy: [{ storeCode: "asc" }, { orderNumberInt: "desc" }],
      });

      const initialPendingCount = candidateRows.filter(
        (r) => r.state !== FfmTrackingState.DONE && r.state !== FfmTrackingState.SKIPPED,
      ).length;

      if (candidateRows.length === 0) {
        return {
          checked: 0,
          markedDone: 0,
          markedSkipped: 0,
          reopened: 0,
          stillPending: 0,
          errors: [],
        };
      }

      const byStore = new Map<string, typeof candidateRows>();
      for (const row of candidateRows) {
        const list = byStore.get(row.storeCode) ?? [];
        list.push(row);
        byStore.set(row.storeCode, list);
      }

      let checked = 0;
      let markedDone = 0;
      let markedSkipped = 0;
      let reopened = 0;
      const errors: string[] = [];
      const now = new Date();

      for (const [storeCode, rows] of byStore.entries()) {
        let client: Awaited<ReturnType<typeof getFfmShopifyClient>>["client"];
        try {
          const resolved = await getFfmShopifyClient(params.tenantId, storeCode);
          client = resolved.client;
        } catch (err) {
          errors.push(
            `${storeCode}: ${err instanceof Error ? err.message : "Chưa kết nối Shopify"}`,
          );
          continue;
        }

        // Deduplicate order codes per store for batched GraphQL lookup
        const rowsByNorm = new Map<string, typeof rows>();
        for (const r of rows) {
          const norm = normalizeOrderCode(r.orderCode);
          if (!norm) continue;
          const list = rowsByNorm.get(norm) ?? [];
          list.push(r);
          rowsByNorm.set(norm, list);
        }

        const uniqueCodes = Array.from(rowsByNorm.keys());
        for (let i = 0; i < uniqueCodes.length; i += 25) {
          const chunk = uniqueCodes.slice(i, i + 25);
          const queryStr = chunk
            .map((code) => {
              const safe = code.replace(/"/g, "");
              return `name:"#${safe}" OR name:"${safe}"`;
            })
            .join(" OR ");

          let data: CheckShopifyTrackingResponse;
          try {
            data = await client.graphql<CheckShopifyTrackingResponse>(
              CHECK_SHOPIFY_TRACKING_QUERY,
              { query: queryStr },
            );
          } catch (err) {
            errors.push(
              `${storeCode} batch ${Math.floor(i / 25) + 1}: ${err instanceof Error ? err.message : "Lỗi GraphQL"}`,
            );
            continue;
          }

          const foundMap = new Map<
            string,
            CheckShopifyTrackingResponse["orders"]["nodes"][number]
          >();
          for (const node of data.orders.nodes) {
            const norm = normalizeOrderCode(node.name);
            if (norm) foundMap.set(norm, node);
          }

          for (const norm of chunk) {
            const matchedRows = rowsByNorm.get(norm) ?? [];
            checked += matchedRows.length;
            const shOrder = foundMap.get(norm);
            if (!shOrder) continue;

            if (shOrder.cancelledAt) {
              for (const row of matchedRows) {
                if (row.state === FfmTrackingState.DONE) continue;
                await prisma.ffmTrackingQueue.update({
                  where: { id: row.id },
                  data: {
                    state: FfmTrackingState.SKIPPED,
                    approved: false,
                    lastCheckAt: now,
                    note: "Đơn đã bị hủy (Cancelled) trên Shopify",
                  },
                });
                markedSkipped += 1;
              }
              continue;
            }

            const activeFulfillments = (shOrder.fulfillments ?? []).filter(
              (f) => f.status !== "CANCELLED" && f.status !== "ERROR",
            );
            const allTracking = activeFulfillments.flatMap((f) => f.trackingInfo ?? []);
            const allTrackingNums = new Set(
              allTracking
                .map((t) => t.number?.trim().toUpperCase())
                .filter((n): n is string => Boolean(n)),
            );
            const firstTracking = allTracking.find((t) => Boolean(t.number?.trim()));
            const isFullyFulfilled = shOrder.displayFulfillmentStatus === "FULFILLED";

            for (const row of matchedRows) {
              const rowOwnTrackingOnShopify =
                Boolean(row.lastMileNo && allTrackingNums.has(row.lastMileNo.toUpperCase())) ||
                allTrackingNums.has(row.yanwenNo.toUpperCase());

              // Self-heal PARTIALLY_FULFILLED / UNFULFILLED orders (e.g. #TM38500) that were
              // previously marked DONE or SKIPPED without ever being pushed by Tracking Sync
              // (e.g. because another factory's shirt had tracking on Shopify).
              // If the row ALREADY has a valid lastMileNo that is NOT on Shopify yet, keep it
              // and reopen directly into READY so staff don't have to re-paste Yanwen!
              if (row.state === FfmTrackingState.DONE || row.state === FfmTrackingState.SKIPPED) {
                if (
                  !row.pushedById &&
                  !isFullyFulfilled &&
                  !allTrackingNums.has(row.yanwenNo.toUpperCase())
                ) {
                  const hasUnusedLastMile = Boolean(
                    row.lastMileNo && !allTrackingNums.has(row.lastMileNo.toUpperCase()),
                  );
                  await prisma.ffmTrackingQueue.update({
                    where: { id: row.id },
                    data: {
                      state: hasUnusedLastMile
                        ? FfmTrackingState.READY
                        : FfmTrackingState.WAITING,
                      approved: false,
                      ...(hasUnusedLastMile
                        ? {}
                        : {
                            lastMileNo: null,
                            lastMileCarrier: null,
                            trackingUrl: null,
                          }),
                      pushedAt: null,
                      trackingStatus: shOrder.displayFulfillmentStatus,
                      lastCheckAt: now,
                      note: hasUnusedLastMile
                        ? "Đơn giao 1 phần — đã có US tracking sẵn sàng đẩy lên Shopify"
                        : "Đơn giao 1 phần (Partially Fulfilled) — item CKF chưa có tracking trên Shopify",
                    },
                  });
                  reopened += 1;
                }
                continue;
              }

              // Pending row: ONLY mark DONE when the ENTIRE Shopify order is FULFILLED
              // OR this specific row's own tracking number is already present on Shopify.
              if (!isFullyFulfilled && !rowOwnTrackingOnShopify) {
                continue;
              }

              const matchedTracking =
                allTracking.find(
                  (t) =>
                    t.number &&
                    (t.number.trim().toUpperCase() === row.lastMileNo?.toUpperCase() ||
                      t.number.trim().toUpperCase() === row.yanwenNo.toUpperCase()),
                ) ?? firstTracking;
              const trackingNumber = matchedTracking?.number?.trim() || null;
              const trackingCompany = matchedTracking?.company?.trim() || null;
              const trackingUrl = matchedTracking?.url?.trim() || null;

              await prisma.ffmTrackingQueue.update({
                where: { id: row.id },
                data: {
                  state: FfmTrackingState.DONE,
                  approved: false,
                  lastMileNo: row.lastMileNo || trackingNumber,
                  lastMileCarrier: row.lastMileCarrier || trackingCompany,
                  trackingUrl: row.trackingUrl || trackingUrl,
                  trackingStatus: shOrder.displayFulfillmentStatus,
                  pushedAt: row.pushedAt ?? now,
                  lastCheckAt: now,
                  note: trackingNumber
                    ? `Đã có tracking trên Shopify (${trackingNumber})`
                    : "Đã Fulfilled trên Shopify",
                },
              });
              markedDone += 1;

              // Only update FFM Master items when fully fulfilled (never stamp another factory's
              // tracking onto unfulfilled CKF items on a partially fulfilled order).
              if (isFullyFulfilled && trackingNumber) {
                await prisma.ffmOrderItem.updateMany({
                  where: {
                    tenantId: params.tenantId,
                    status: { not: FfmItemStatus.CANCELLED },
                    trackingNumber: null,
                    order: {
                      tenantId: params.tenantId,
                      storeCode,
                      orderCodeNorm: norm,
                    },
                  },
                  data: {
                    status: FfmItemStatus.TRACKING_UPDATED,
                    trackingNumber,
                    updatedBy: params.userId,
                    version: { increment: 1 },
                  },
                });
              }
            }
          }
        }
      }

      const stillPending = Math.max(0, initialPendingCount - markedDone - markedSkipped + reopened);

      await prisma.ffmSyncLog.create({
        data: {
          tenantId: params.tenantId,
          userId: params.userId,
          module: "TRACKING_CHECK_SHOPIFY",
          storeCode: storeFilter ?? "ALL",
          level: errors.length > 0 ? "WARN" : "INFO",
          resultCode: "CHECKED_SHOPIFY",
          message: `Đối soát Tracking trên Shopify: kiểm tra ${checked} dòng → ${markedDone} đã điền (DONE), ${markedSkipped} đã hủy (SKIPPED), mở lại ${reopened} đơn giao 1 phần, còn lại ${stillPending} chưa điền.`,
          metaJson: { checked, markedDone, markedSkipped, reopened, stillPending, errors },
        },
      });

      return { checked, markedDone, markedSkipped, reopened, stillPending, errors };
    },
  );
}
