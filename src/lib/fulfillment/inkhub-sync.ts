import { FfmBatchStatus, FfmBatchType, FfmItemStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ensureFulfillmentDefaults } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import {
  isColorMatch,
  normalizeOrderCode,
  normText,
  parseInkhubSkus,
  resolveFactory,
} from "./normalize";

export interface InkhubInputRow {
  orderCode: string;
  shopOrderLabel?: string;
  shop: string;
  status: string;
  printer: string;
  trackingId?: string;
  customerName: string;
  skus: string;
}

export interface InkhubMatchPreviewRow {
  result: "MATCHED" | "PARTIAL" | "UNMATCHED_ITEM" | "ORDER_NOT_FOUND" | "UNKNOWN_PRINTER";
  inkhubOrderCode: string;
  shop: string;
  printerRaw: string;
  resolvedFactoryCode: string | null;
  resolvedFactoryId: string | null;
  status: string;
  customerName: string;
  skus: string;
  trackingId: string;
  matchedOrderCode: string | null;
  matchedItemIds: string[];
  note: string;
}

const SKIP_INKHUB_STATUSES = new Set(["canceled", "cancelled"]);

export function parseInkhubTsvOrCsv(rawText: string): InkhubInputRow[] {
  const lines = rawText
    .replace(/\r/g, "")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const delim = lines[0].includes("\t") ? "\t" : ",";
  const headers = lines[0].split(delim).map((h) => normText(h.replace(/^"|"$/g, "")));

  const idx = (names: string[]) => headers.findIndex((h) => names.some((n) => h === n));
  const iOrder = idx(["order code", "ordercode"]);
  const iLabel = idx(["shop order label"]);
  const iShop = idx(["shop"]);
  const iStatus = idx(["status"]);
  const iPrinter = idx(["printer"]);
  const iTracking = idx(["tracking id", "tracking"]);
  const iCustomer = idx(["customer name"]);
  const iSkus = idx(["skus", "sku"]);

  const out: InkhubInputRow[] = [];
  for (let r = 1; r < lines.length; r++) {
    const cols = lines[r].split(delim).map((c) => c.replace(/^"|"$/g, "").trim());
    const orderCode = iOrder >= 0 ? (cols[iOrder] ?? "") : "";
    const shopOrderLabel = iLabel >= 0 ? (cols[iLabel] ?? "") : "";
    if (!orderCode && !shopOrderLabel) continue;
    out.push({
      orderCode,
      shopOrderLabel,
      shop: iShop >= 0 ? (cols[iShop] ?? "") : "",
      status: iStatus >= 0 ? (cols[iStatus] ?? "") : "",
      printer: iPrinter >= 0 ? (cols[iPrinter] ?? "") : "",
      trackingId: iTracking >= 0 ? (cols[iTracking] ?? "") : "",
      customerName: iCustomer >= 0 ? (cols[iCustomer] ?? "") : "",
      skus: iSkus >= 0 ? (cols[iSkus] ?? "") : "",
    });
  }
  return out;
}

export async function previewInkhubSync(params: {
  tenantId: string;
  userId: string;
  rawText?: string;
  daysBack?: number;
}): Promise<{
  batchId: string;
  source: "PASTE" | "DATABASE";
  totalRead: number;
  matchedOrders: number;
  partialOrders: number;
  unmatchedItems: number;
  notFoundOrders: number;
  itemsToMarkDone: number;
  rows: InkhubMatchPreviewRow[];
}> {
  await ensureFulfillmentDefaults(params.tenantId);

  const [factories, storeConfigs] = await Promise.all([
    prisma.ffmFactory.findMany({ where: { tenantId: params.tenantId, isActive: true } }),
    prisma.ffmStoreConfig.findMany({ where: { tenantId: params.tenantId } }),
  ]);

  let source: "PASTE" | "DATABASE" = "DATABASE";
  let inputRows: InkhubInputRow[] = [];

  if (params.rawText && params.rawText.trim().length > 0) {
    source = "PASTE";
    inputRows = parseInkhubTsvOrCsv(params.rawText);
  } else {
    // Read directly from synced InkHub orders in DB (zero copy-paste!)
    const daysBack = Math.min(60, Math.max(1, params.daysBack ?? 14));
    const since = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);
    const dbOrders = await prisma.order.findMany({
      where: {
        tenantId: params.tenantId,
        inkhubOrderId: { not: null },
        createdAt: { gte: since },
      },
      include: { lineItems: true },
      orderBy: { createdAt: "desc" },
      take: 1000,
    });

    const appStores = await prisma.store.findMany({
      where: { tenantId: params.tenantId },
      select: { id: true, name: true, inkhubShopLabel: true },
    });
    const storeNameById = new Map(appStores.map((s) => [s.id, s.inkhubShopLabel || s.name]));

    inputRows = dbOrders.map((o) => ({
      orderCode: o.inkhubCode || o.shopifyOrderNumber || "",
      shopOrderLabel: o.shopifyOrderNumber || "",
      shop: storeNameById.get(o.storeId) || "",
      status: o.inkhubStatus || "",
      printer: o.printifyOrderId ? "Printify" : "Beeful US",
      trackingId: "",
      customerName: "",
      skus: o.lineItems.map((li) => `${li.sku || li.title} x${li.quantity}`).join("; "),
    }));
  }

  // Load recent FFM orders (last 60 days) for matching
  const ffmOrders = await prisma.ffmOrder.findMany({
    where: {
      tenantId: params.tenantId,
      orderDate: { gte: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000) },
    },
    include: { items: true },
  });

  const byOrderNorm = new Map<string, (typeof ffmOrders)[number]>();
  const byManualNorm = new Map<string, (typeof ffmOrders)[number]>();
  const byCustomerNorm = new Map<string, (typeof ffmOrders)[number][]>();

  for (const fo of ffmOrders) {
    byOrderNorm.set(`${fo.storeCode}|${fo.orderCodeNorm}`, fo);
    byOrderNorm.set(fo.orderCodeNorm, fo);
    if (fo.manualOrderCode) {
      byManualNorm.set(normalizeOrderCode(fo.manualOrderCode), fo);
    }
    const cn = normText(fo.customerName);
    if (cn) {
      const list = byCustomerNorm.get(cn) ?? [];
      list.push(fo);
      byCustomerNorm.set(cn, list);
    }
  }

  const resolveStoreCode = (shop: string): string | null => {
    const s = normText(shop).replace(/\s+/g, "");
    for (const sc of storeConfigs) {
      if (sc.code.toLowerCase() === s || sc.label.toLowerCase().replace(/\s+/g, "") === s) {
        return sc.code;
      }
      if (sc.inkhubAliases.some((a) => a.toLowerCase().replace(/\s+/g, "") === s)) {
        return sc.code;
      }
    }
    return null;
  };

  const rows: InkhubMatchPreviewRow[] = [];
  const allMatchedItemIds = new Set<string>();

  for (const row of inputRows) {
    if (SKIP_INKHUB_STATUSES.has(normText(row.status))) continue;

    const factory = resolveFactory(row.printer, factories);
    const storeCode = resolveStoreCode(row.shop);
    const labelNorm = normalizeOrderCode(row.shopOrderLabel);
    const codeNorm = normalizeOrderCode(row.orderCode);

    let ffmOrder =
      (storeCode && labelNorm ? byOrderNorm.get(`${storeCode}|${labelNorm}`) : undefined) ??
      (storeCode && codeNorm ? byOrderNorm.get(`${storeCode}|${codeNorm}`) : undefined) ??
      (labelNorm ? byOrderNorm.get(labelNorm) : undefined) ??
      (codeNorm ? byOrderNorm.get(codeNorm) : undefined) ??
      (codeNorm ? byManualNorm.get(codeNorm) : undefined);

    let matchedByCustomer = false;
    if (!ffmOrder && row.customerName) {
      const candidates = byCustomerNorm.get(normText(row.customerName)) ?? [];
      const filtered = storeCode ? candidates.filter((c) => c.storeCode === storeCode) : candidates;
      if (filtered.length === 1) {
        ffmOrder = filtered[0];
        matchedByCustomer = true;
      }
    }

    if (!factory) {
      rows.push({
        result: "UNKNOWN_PRINTER",
        inkhubOrderCode: row.orderCode || row.shopOrderLabel || "",
        shop: row.shop,
        printerRaw: row.printer,
        resolvedFactoryCode: null,
        resolvedFactoryId: null,
        status: row.status,
        customerName: row.customerName,
        skus: row.skus,
        trackingId: row.trackingId ?? "",
        matchedOrderCode: ffmOrder?.orderCode ?? null,
        matchedItemIds: [],
        note: `Xưởng "${row.printer || "(trống)"}" chưa có trong danh mục chuẩn.`,
      });
      continue;
    }

    if (!ffmOrder) {
      rows.push({
        result: "ORDER_NOT_FOUND",
        inkhubOrderCode: row.orderCode || row.shopOrderLabel || "",
        shop: row.shop,
        printerRaw: row.printer,
        resolvedFactoryCode: factory.code,
        resolvedFactoryId: factory.id,
        status: row.status,
        customerName: row.customerName,
        skus: row.skus,
        trackingId: row.trackingId ?? "",
        matchedOrderCode: null,
        matchedItemIds: [],
        note: "Không tìm thấy đơn trong FFM (60 ngày gần nhất).",
      });
      continue;
    }

    const parsedSkus = parseInkhubSkus(row.skus);
    const matchedIds: string[] = [];
    const usedIds = new Set<string>();

    for (const sku of parsedSkus) {
      const candidate = ffmOrder.items.find((it) => {
        if (usedIds.has(it.id)) return false;
        if (it.status === FfmItemStatus.FF_DONE || it.status === FfmItemStatus.TRACKING_UPDATED) {
          return false;
        }
        if (it.factoryCode && it.factoryCode !== factory.code) return false;
        const sizeOk = !sku.size || normText(it.size) === normText(sku.size);
        const colorOk = !sku.color || isColorMatch(it.color, sku.color);
        return sizeOk && colorOk;
      });
      if (candidate) {
        usedIds.add(candidate.id);
        matchedIds.push(candidate.id);
        allMatchedItemIds.add(candidate.id);
      }
    }

    let result: InkhubMatchPreviewRow["result"] = "MATCHED";
    let note = matchedByCustomer
      ? `Khớp theo tên khách (${ffmOrder.orderCode}) — nên bổ sung mã manual.`
      : `Khớp ${matchedIds.length}/${parsedSkus.length} item → ${factory.label} / FF Done`;

    if (matchedIds.length === 0) {
      result = "UNMATCHED_ITEM";
      note = "Không dòng nào khớp size + màu (hoặc dòng đã chọn xưởng khác / đã FF Done).";
    } else if (matchedIds.length < parsedSkus.length) {
      result = "PARTIAL";
      note = `Khớp 1 phần (${matchedIds.length}/${parsedSkus.length} SKU).`;
    }

    rows.push({
      result,
      inkhubOrderCode: row.orderCode || row.shopOrderLabel || "",
      shop: row.shop,
      printerRaw: row.printer,
      resolvedFactoryCode: factory.code,
      resolvedFactoryId: factory.id,
      status: row.status,
      customerName: row.customerName,
      skus: row.skus,
      trackingId: row.trackingId ?? "",
      matchedOrderCode: ffmOrder.orderCode,
      matchedItemIds: matchedIds,
      note,
    });
  }

  const matchedOrders = rows.filter((r) => r.result === "MATCHED").length;
  const partialOrders = rows.filter((r) => r.result === "PARTIAL").length;
  const unmatchedItems = rows.filter((r) => r.result === "UNMATCHED_ITEM").length;
  const notFoundOrders = rows.filter((r) => r.result === "ORDER_NOT_FOUND").length;

  const batch = await prisma.ffmPreviewBatch.create({
    data: {
      tenantId: params.tenantId,
      userId: params.userId,
      type: FfmBatchType.INKHUB_SYNC,
      storeCode: null,
      status: FfmBatchStatus.PREVIEW,
      summaryJson: {
        source,
        totalRead: rows.length,
        matchedOrders,
        partialOrders,
        unmatchedItems,
        notFoundOrders,
        itemsToMarkDone: allMatchedItemIds.size,
      },
      rowsJson: rows as unknown as object,
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    },
  });

  return {
    batchId: batch.id,
    source,
    totalRead: rows.length,
    matchedOrders,
    partialOrders,
    unmatchedItems,
    notFoundOrders,
    itemsToMarkDone: allMatchedItemIds.size,
    rows,
  };
}

export async function commitInkhubSync(params: {
  tenantId: string;
  userId: string;
  batchId: string;
}): Promise<{ updatedItems: number; loggedIssues: number }> {
  const batch = await prisma.ffmPreviewBatch.findFirst({
    where: { id: params.batchId, tenantId: params.tenantId, type: FfmBatchType.INKHUB_SYNC },
  });
  if (!batch) throw new Error("Không tìm thấy phiên preview InkHub Sync.");
  if (batch.status !== FfmBatchStatus.PREVIEW) {
    throw new Error(`Phiên preview này đã ở trạng thái ${batch.status}.`);
  }

  return withFulfillmentLock(`${params.tenantId}:inkhub_sync`, 45_000, async () => {
    const rows = (batch.rowsJson as unknown as InkhubMatchPreviewRow[]) ?? [];
    const now = new Date();
    let updatedItems = 0;
    const issueLogs: Array<{
      tenantId: string;
      batchId: string;
      userId: string;
      module: string;
      level: string;
      orderCode: string;
      resultCode: string;
      message: string;
      metaJson: object;
    }> = [];

    for (const r of rows) {
      if (r.matchedItemIds.length > 0 && r.resolvedFactoryCode && r.resolvedFactoryId) {
        const res = await prisma.ffmOrderItem.updateMany({
          where: {
            id: { in: r.matchedItemIds },
            tenantId: params.tenantId,
            status: { notIn: [FfmItemStatus.FF_DONE, FfmItemStatus.TRACKING_UPDATED] },
          },
          data: {
            factoryId: r.resolvedFactoryId,
            factoryCode: r.resolvedFactoryCode,
            status: FfmItemStatus.FF_DONE,
            ...(r.trackingId ? { trackingNumber: r.trackingId } : {}),
            pushedFactoryAt: now,
            pushedBy: params.userId,
            updatedBy: params.userId,
            version: { increment: 1 },
          },
        });
        updatedItems += res.count;
      }

      if (r.result !== "MATCHED") {
        issueLogs.push({
          tenantId: params.tenantId,
          batchId: batch.id,
          userId: params.userId,
          module: "INKHUB_SYNC",
          level: r.result === "PARTIAL" ? "WARN" : "ERROR",
          orderCode: r.inkhubOrderCode,
          resultCode: r.result,
          message: r.note,
          metaJson: {
            printer: r.printerRaw,
            shop: r.shop,
            customer: r.customerName,
            skus: r.skus,
          },
        });
      }
    }

    if (issueLogs.length > 0) {
      await prisma.ffmSyncLog.createMany({ data: issueLogs });
    }

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        batchId: batch.id,
        userId: params.userId,
        module: "INKHUB_SYNC",
        level: "INFO",
        resultCode: "COMMITTED",
        message: `Đối soát InkHub hoàn tất: cập nhật ${updatedItems} dòng FF_DONE, ghi nhận ${issueLogs.length} ngoại lệ.`,
      },
    });

    await prisma.ffmPreviewBatch.update({
      where: { id: batch.id },
      data: { status: FfmBatchStatus.COMMITTED, committedAt: now },
    });

    return { updatedItems, loggedIssues: issueLogs.length };
  });
}
