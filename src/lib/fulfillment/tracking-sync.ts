import { FfmItemStatus, FfmTrackingState } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ensureFulfillmentDefaults, getTenantSheetsContext } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import {
  classifyTrackingCarrier,
  extractOrderNumberInt,
  isReshipOrderCode,
  normalizeLastMileNumber,
  normalizeOrderCode,
  normText,
  parseYanwenPasteDetailed,
  YANWEN_UL_RE,
} from "./normalize";
import { getFfmShopifyClient } from "./shopify";

const SKIP_TRACKING_STATUSES = ["refund", "return", "cancel", "cancelled"];
const YANWEN_BATCH_SIZE = 100;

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
      const values = await client.readRange(cred.ckfSheetId, `'${store.ckfTabName}'!A2:U15000`);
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
        const procDate = parseUsDateSafe(row[0] ?? "");
        const orderCode = (row[3] ?? "").trim();
        const rawTracking = (row[4] ?? "").trim().toUpperCase();
        const status = normText(row[5]);
        const itemName = (row[19] ?? "").trim();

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

      const existingKeys = new Set(
        (
          await prisma.ffmTrackingQueue.findMany({
            where: { tenantId: params.tenantId, storeCode: store.code },
            select: { key: true },
          })
        ).map((r) => r.key),
      );

      for (const [key, entry] of grouped.entries()) {
        if (existingKeys.has(key)) {
          skipped += 1;
          continue;
        }
        const isReship = isReshipOrderCode(entry.orderCode);
        const directClassified = entry.directLastMile
          ? classifyTrackingCarrier(entry.directLastMile)
          : null;
        const initialState = entry.isCancelled
          ? FfmTrackingState.SKIPPED
          : isReship
            ? FfmTrackingState.REVIEW
            : directClassified
              ? FfmTrackingState.READY
              : FfmTrackingState.WAITING;
        const initialNote = entry.isCancelled
          ? "Supplier sheet marked refund/return/cancel"
          : isReship
            ? "Reship order number (suffix) — confirm which Shopify order to update"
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
            itemsSummary: entry.items.join(" ; "),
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
      state: { in: [FfmTrackingState.WAITING, FfmTrackingState.REVIEW] },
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
        await prisma.ffmTrackingQueue.update({
          where: { id: row.id },
          data: {
            trackingStatus: hit.status,
            lastCheckAt: now,
          },
        });
        updatedCount += 1;
      }
      continue;
    }

    const isReship = isReshipOrderCode(row.orderCode);
    const nextState = isReship ? FfmTrackingState.REVIEW : FfmTrackingState.READY;
    const isStaleMissingNote = !row.note || /Thiếu mã last-mile|Yanwen status/i.test(row.note);
    const nextNote = isReship
      ? "Reship order number (suffix) — confirm which Shopify order to update"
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
  const needLookupNums: string[] = [];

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

    if (r.state === FfmTrackingState.REVIEW) {
      needManual.push(r);
      if (!r.lastMileNo && YANWEN_UL_RE.test(r.yanwenNo) && !needLookupNums.includes(r.yanwenNo)) {
        needLookupNums.push(r.yanwenNo);
      }
    }

    if (r.state === FfmTrackingState.WAITING) {
      const days = r.processingDate
        ? Math.floor((nowMs - r.processingDate.getTime()) / (24 * 60 * 60 * 1000))
        : 0;
      const isLate = days >= stuckDays;
      if (isLate) s.lateWaiting += 1;
      waitingNoUs.push({ ...r, daysSinceProcessing: days, isLate });
      if (!r.lastMileNo && YANWEN_UL_RE.test(r.yanwenNo) && !needLookupNums.includes(r.yanwenNo)) {
        needLookupNums.push(r.yanwenNo);
      }
    }

    byStore.set(r.storeCode, s);
  }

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
      displayFulfillmentStatus: string;
      fulfillmentOrders: {
        nodes: Array<{
          id: string;
          status: string;
          lineItems: {
            nodes: Array<{
              id: string;
              remainingQuantity: number;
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
  orders(first: 3, query: $query) {
    nodes {
      id
      name
      displayFulfillmentStatus
      fulfillmentOrders(first: 10) {
        nodes {
          id
          status
          lineItems(first: 50) {
            nodes { id remainingQuantity }
          }
        }
      }
    }
  }
}
`;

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
      take: 100,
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

        const openFos = order.fulfillmentOrders.nodes.filter(
          (fo) =>
            (fo.status === "OPEN" || fo.status === "IN_PROGRESS") &&
            fo.lineItems.nodes.some((li) => li.remainingQuantity > 0),
        );

        if (openFos.length === 0) {
          await prisma.ffmTrackingQueue.update({
            where: { id: row.id },
            data: {
              state: FfmTrackingState.SKIPPED,
              approved: false,
              note: "Không còn fulfillmentOrder nào đang mở.",
            },
          });
          skipped += 1;
          continue;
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
            note: "Fulfilled",
          },
        });

        // Also update FFM Master items for this order to TRACKING_UPDATED
        await prisma.ffmOrderItem.updateMany({
          where: {
            tenantId: params.tenantId,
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
  stillPending: number;
  errors: string[];
}> {
  const storeFilter = params.storeCode?.trim().toUpperCase() || undefined;

  return withFulfillmentLock(
    `${params.tenantId}:tracking_check_shopify:${storeFilter ?? "ALL"}`,
    120_000,
    async () => {
      const pendingRows = await prisma.ffmTrackingQueue.findMany({
        where: {
          tenantId: params.tenantId,
          ...(storeFilter ? { storeCode: storeFilter } : {}),
          state: {
            in: [FfmTrackingState.WAITING, FfmTrackingState.READY, FfmTrackingState.REVIEW],
          },
        },
        orderBy: [{ storeCode: "asc" }, { orderNumberInt: "desc" }],
      });

      if (pendingRows.length === 0) {
        return { checked: 0, markedDone: 0, markedSkipped: 0, stillPending: 0, errors: [] };
      }

      const byStore = new Map<string, typeof pendingRows>();
      for (const row of pendingRows) {
        const list = byStore.get(row.storeCode) ?? [];
        list.push(row);
        byStore.set(row.storeCode, list);
      }

      let checked = 0;
      let markedDone = 0;
      let markedSkipped = 0;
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
            const firstTracking = allTracking.find((t) => Boolean(t.number?.trim()));
            const isFulfilled =
              shOrder.displayFulfillmentStatus === "FULFILLED" || Boolean(firstTracking);

            if (!isFulfilled) {
              continue;
            }

            const trackingNumber = firstTracking?.number?.trim() || null;
            const trackingCompany = firstTracking?.company?.trim() || null;
            const trackingUrl = firstTracking?.url?.trim() || null;

            for (const row of matchedRows) {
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
            }

            // Also update FFM Master items for this order so status/tracking stay in sync
            if (trackingNumber) {
              await prisma.ffmOrderItem.updateMany({
                where: {
                  tenantId: params.tenantId,
                  status: { not: FfmItemStatus.CANCELLED },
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

      const stillPending = Math.max(0, pendingRows.length - markedDone - markedSkipped);

      await prisma.ffmSyncLog.create({
        data: {
          tenantId: params.tenantId,
          userId: params.userId,
          module: "TRACKING_CHECK_SHOPIFY",
          storeCode: storeFilter ?? "ALL",
          level: errors.length > 0 ? "WARN" : "INFO",
          resultCode: "CHECKED_SHOPIFY",
          message: `Đối soát Tracking trên Shopify: kiểm tra ${checked} dòng → ${markedDone} đã điền tracking/Fulfilled (DONE), ${markedSkipped} đã hủy (SKIPPED), còn lại ${stillPending} chưa điền.`,
          metaJson: { checked, markedDone, markedSkipped, stillPending, errors },
        },
      });

      return { checked, markedDone, markedSkipped, stillPending, errors };
    },
  );
}
