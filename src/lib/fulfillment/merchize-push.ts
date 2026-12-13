import { FfmBatchStatus, FfmBatchType, FfmItemStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ensureFulfillmentDefaults, getTenantSheetsContext } from "./bootstrap";
import { MERCHIZE_HEADERS } from "./constants";
import { GoogleSheetCustomAdapter } from "./custom-adapter";
import { withFulfillmentLock } from "./lock";
import {
  detectMerchizeKind,
  isPersonalizedItem,
  normalizeOrderCode,
  normalizeSizeKey,
  normText,
  resolveItemSize,
} from "./normalize";

export interface CustomPreviewRow {
  itemId: string;
  orderCode: string;
  title: string;
  customText: string;
  size: string;
  action: "PUSH_CUSTOM" | "SKIP_EXISTS" | "SKIP_NON_PERSONALIZED";
  reason: string;
}

export interface MerchizePreviewRow {
  itemId: string;
  orderId: string;
  orderNumber: string;
  title: string;
  productKind: "Ornament" | "Suncatcher";
  personalized: boolean;
  size: string;
  merchizeSku: string;
  merchizeType: string;
  quantity: number;
  designFront: string;
  mockupFront: string;
  customerName: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  country: string;
  phone: string;
  email: string;
  postalCode: string;
  action: "PUSH_BATCH" | "WAIT_DESIGN" | "SKIP_IN_WHOLE" | "MISSING_SKU";
  reason: string;
}

function formatOrderForMerchize(orderCode: string, orderHash: boolean): string {
  const clean = normalizeOrderCode(orderCode);
  return orderHash ? `#${clean}` : clean;
}

function formatSheetZip(zip: string): string {
  const trimmed = zip.trim();
  if (/^0\d+$/.test(trimmed)) return `'${trimmed}`;
  return trimmed;
}

export interface MerchizeHistoryEntry {
  designFront: string;
  mockupFront: string;
}

/**
 * Indexes `mockUpFront` & `designFront` from Whole Order / Batch history rows
 * by `title|sizeKey` (exact) and `title` (fallback) so non-personalized Merchize
 * items automatically inherit their design & mockup links.
 */
export function buildMerchizeHistoryIndex(rows: string[][]): {
  byTitleSize: Map<string, MerchizeHistoryEntry>;
  byTitle: Map<string, MerchizeHistoryEntry>;
} {
  const byTitleSize = new Map<string, MerchizeHistoryEntry>();
  const byTitle = new Map<string, MerchizeHistoryEntry>();
  if (rows.length < 2) return { byTitleSize, byTitle };

  const header = rows[0] ?? [];
  const findCol = (needle: string, fallback: number) => {
    const idx = header.findIndex((h) => normText(h) === needle);
    return idx >= 0 ? idx : fallback;
  };
  const mockupCol = findCol("mockupfront", 0);
  const designCol = findCol("designfront", 2);
  const titleCol = findCol("title", 7);
  const sizeCol = findCol("size", 11);

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const title = normText(r[titleCol]);
    if (!title) continue;
    const designFront = (r[designCol] ?? "").trim();
    const mockupFront = (r[mockupCol] ?? "").trim();
    if (!designFront && !mockupFront) continue;

    const sizeKey = normalizeSizeKey(r[sizeCol]);
    if (sizeKey) {
      const exactKey = `${title}|${sizeKey}`;
      const prev = byTitleSize.get(exactKey);
      byTitleSize.set(exactKey, {
        designFront: designFront || prev?.designFront || "",
        mockupFront: mockupFront || prev?.mockupFront || "",
      });
    }
    const prevTitle = byTitle.get(title);
    byTitle.set(title, {
      designFront: designFront || prevTitle?.designFront || "",
      mockupFront: mockupFront || prevTitle?.mockupFront || "",
    });
  }

  return { byTitleSize, byTitle };
}

const PERSONALIZE_PREFIX_RE =
  /^(?:custom[\s_-]*text(?:[\s_-]*\d+)?|custom[\s_-]*name(?:[\s_-]*\d+)?|personali[sz](?:ed|ation)(?:[\s_-]*(?:name|text))?|your[\s_-]*name(?:[\s_-]*\d+)?|name(?:[\s_-]*\d+)?|text(?:[\s_-]*\d+)?)\s*:\s*/i;

/**
 * Strips Shopify line-item property labels such as `"custom-text: Lisa"` -> `"Lisa"`
 * so Sheet Custom Col F matches Designer entries and deduplication never pushes duplicates.
 */
export function cleanPersonalizeText(raw: string | null | undefined): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  return trimmed
    .split(/\s*[|\n;]+\s*/)
    .map((part) => part.trim().replace(PERSONALIZE_PREFIX_RE, "").trim())
    .filter(Boolean)
    .join(" | ");
}

export async function previewCustomPush(params: {
  tenantId: string;
  userId: string;
  storeCode: string;
  scanDays?: number;
}): Promise<{
  batchId: string;
  storeCode: string;
  pushCount: number;
  skippedCount: number;
  rows: CustomPreviewRow[];
}> {
  await ensureFulfillmentDefaults(params.tenantId);
  const storeCode = params.storeCode.toUpperCase();
  const cfg = await prisma.ffmStoreConfig.findUnique({
    where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
  });
  if (!cfg?.customTabName) {
    throw new Error(`Store ${storeCode} chưa cấu hình tab Custom (Designer).`);
  }

  const { client, cred } = await getTenantSheetsContext(params.tenantId);
  const adapter = new GoogleSheetCustomAdapter(client, cred.customSheetId);
  const existingEntries = await adapter.readEntries(cfg.customTabName);
  const existingKeys = new Set(
    existingEntries.map(
      (e) => `${e.orderCode}|${normText(e.title)}|${normText(cleanPersonalizeText(e.customText))}`,
    ),
  );
  const existingOrderCustomSizeKeys = new Set(
    existingEntries
      .filter((e) => e.customText)
      .map(
        (e) =>
          `${e.orderCode}|${normText(cleanPersonalizeText(e.customText))}|${normalizeSizeKey(e.size)}`,
      ),
  );

  const scanDays = params.scanDays ?? 7;
  const since = new Date(Date.now() - scanDays * 24 * 60 * 60 * 1000);

  const items = await prisma.ffmOrderItem.findMany({
    where: {
      tenantId: params.tenantId,
      status: { in: [FfmItemStatus.NEW, FfmItemStatus.ROUTED, FfmItemStatus.PENDING] },
      order: { tenantId: params.tenantId, storeCode, orderDate: { gte: since } },
    },
    include: { order: true },
    orderBy: [{ order: { orderDate: "asc" } }, { lineIndex: "asc" }],
  });

  const rows: CustomPreviewRow[] = [];
  for (const item of items) {
    const kind = detectMerchizeKind(item.itemTitle);
    if (!kind) continue;

    const personalized = isPersonalizedItem(item.itemTitle, item.personalizeText);
    const ordNorm = normalizeOrderCode(item.order.orderCode);
    const customText = cleanPersonalizeText(item.personalizeText);
    const effectiveSize = resolveItemSize(item);
    const key = `${ordNorm}|${normText(item.parsedTitle)}|${normText(customText)}`;
    const altKey = customText
      ? `${ordNorm}|${normText(customText)}|${normalizeSizeKey(effectiveSize)}`
      : "";

    if (!personalized) {
      rows.push({
        itemId: item.id,
        orderCode: ordNorm,
        title: item.parsedTitle,
        customText,
        size: effectiveSize,
        action: "SKIP_NON_PERSONALIZED",
        reason: "Không personalized (design có sẵn, bước 2 tự đẩy)",
      });
      continue;
    }

    if (existingKeys.has(key) || (altKey && existingOrderCustomSizeKeys.has(altKey))) {
      rows.push({
        itemId: item.id,
        orderCode: ordNorm,
        title: item.parsedTitle,
        customText,
        size: effectiveSize,
        action: "SKIP_EXISTS",
        reason: "Đã có trên Sheet Custom",
      });
      continue;
    }

    rows.push({
      itemId: item.id,
      orderCode: ordNorm,
      title: item.parsedTitle,
      customText,
      size: effectiveSize,
      action: "PUSH_CUSTOM",
      reason: "Sẽ ghi sang Sheet Custom cho Designer",
    });
  }

  const pushCount = rows.filter((r) => r.action === "PUSH_CUSTOM").length;
  const skippedCount = rows.length - pushCount;

  const batch = await prisma.ffmPreviewBatch.create({
    data: {
      tenantId: params.tenantId,
      userId: params.userId,
      type: FfmBatchType.CUSTOM_PUSH,
      storeCode,
      status: FfmBatchStatus.PREVIEW,
      summaryJson: { storeCode, pushCount, skippedCount },
      rowsJson: rows as unknown as object,
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    },
  });

  return { batchId: batch.id, storeCode, pushCount, skippedCount, rows };
}

export async function commitCustomPush(params: {
  tenantId: string;
  userId: string;
  batchId: string;
}): Promise<{ pushedCount: number }> {
  const batch = await prisma.ffmPreviewBatch.findFirst({
    where: { id: params.batchId, tenantId: params.tenantId, type: FfmBatchType.CUSTOM_PUSH },
  });
  if (!batch) throw new Error("Không tìm thấy phiên preview Custom.");
  if (batch.status !== FfmBatchStatus.PREVIEW) {
    throw new Error(`Phiên preview này đã ở trạng thái ${batch.status}.`);
  }
  const storeCode = batch.storeCode ?? "";

  return withFulfillmentLock(`${params.tenantId}:custom_push:${storeCode}`, 30_000, async () => {
    const cfg = await prisma.ffmStoreConfig.findUnique({
      where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
    });
    if (!cfg?.customTabName) throw new Error(`Store ${storeCode} chưa cấu hình tab Custom.`);

    const { client, cred } = await getTenantSheetsContext(params.tenantId);
    const adapter = new GoogleSheetCustomAdapter(client, cred.customSheetId);
    const rows = ((batch.rowsJson as unknown as CustomPreviewRow[]) ?? []).filter(
      (r) => r.action === "PUSH_CUSTOM",
    );

    const today = new Date();
    const dateLabel = `${today.getDate()}/${today.getMonth() + 1}`;

    const pushedCount = await adapter.appendRows(
      cfg.customTabName,
      rows.map((r) => ({
        dateLabel,
        orderCode: r.orderCode,
        title: r.title,
        customText: r.customText,
        size: r.size,
      })),
    );

    await prisma.ffmPreviewBatch.update({
      where: { id: batch.id },
      data: { status: FfmBatchStatus.COMMITTED, committedAt: new Date() },
    });

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        batchId: batch.id,
        userId: params.userId,
        module: "CUSTOM_PUSH",
        storeCode,
        level: "INFO",
        resultCode: "PUSHED",
        message: `Đã ghi ${pushedCount} dòng Personalized sang Sheet Custom (${cfg.customTabName}).`,
      },
    });

    return { pushedCount };
  });
}

export async function previewMerchizePush(params: {
  tenantId: string;
  userId: string;
  storeCode: string;
  scanDays?: number;
}): Promise<{
  batchId: string;
  storeCode: string;
  pushCount: number;
  waitingDesignCount: number;
  missingSkuCount: number;
  inWholeOrderCount: number;
  rows: MerchizePreviewRow[];
}> {
  await ensureFulfillmentDefaults(params.tenantId);
  const storeCode = params.storeCode.toUpperCase();
  const cfg = await prisma.ffmStoreConfig.findUnique({
    where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
  });
  if (!cfg?.merchizeBatchTab || !cfg?.merchizeWholeTab) {
    throw new Error(`Store ${storeCode} chưa cấu hình tab Merchize.`);
  }

  const { client, cred } = await getTenantSheetsContext(params.tenantId);

  // 1) Read Whole Order tab (already fulfilled orders) & Batch tab (already staged)
  const [wholeValues, batchValues, skuRules] = await Promise.all([
    client.readRange(cred.merchizeSheetId, `'${cfg.merchizeWholeTab}'!A1:P`),
    client.readRange(cred.merchizeSheetId, `'${cfg.merchizeBatchTab}'!A1:P`),
    prisma.ffmMerchizeSkuRule.findMany({
      where: { tenantId: params.tenantId, storeCode },
    }),
  ]);

  const findOrderCol = (header: string[]) => {
    const idx = header.findIndex((h) => normText(h) === "ordernumber");
    return idx >= 0 ? idx : 13; // default N (0-based 13)
  };
  const wholeOrdCol = findOrderCol(wholeValues[0] ?? []);
  const batchOrdCol = findOrderCol(batchValues[0] ?? []);

  const wholeOrders = new Set(
    wholeValues
      .slice(1)
      .map((r) => normalizeOrderCode(r[wholeOrdCol]))
      .filter(Boolean),
  );
  const batchOrders = new Set(
    batchValues
      .slice(1)
      .map((r) => normalizeOrderCode(r[batchOrdCol]))
      .filter(Boolean),
  );

  // Auto-learn designFront & mockUpFront from Whole Order history (plus Batch tab as fallback)
  const wholeHistory = buildMerchizeHistoryIndex(wholeValues);
  const batchHistory = buildMerchizeHistoryIndex(batchValues);

  // 2) Read Designer's Sheet Custom via adapter
  const readyDesigns = new Map<string, string>();
  if (cfg.customTabName) {
    const adapter = new GoogleSheetCustomAdapter(client, cred.customSheetId);
    const entries = await adapter.readEntries(cfg.customTabName);
    for (const e of entries) {
      if ((e.status === "to check" || e.status === "done") && e.designLink) {
        readyDesigns.set(`${e.orderCode}|${normText(e.title)}`, e.designLink);
        const cleanedCustom = normText(cleanPersonalizeText(e.customText));
        if (cleanedCustom) {
          readyDesigns.set(`${e.orderCode}|${cleanedCustom}`, e.designLink);
        }
      }
    }
  }

  const scanDays = params.scanDays ?? 7;
  const since = new Date(Date.now() - scanDays * 24 * 60 * 60 * 1000);
  const items = await prisma.ffmOrderItem.findMany({
    where: {
      tenantId: params.tenantId,
      status: { in: [FfmItemStatus.NEW, FfmItemStatus.ROUTED, FfmItemStatus.PENDING] },
      order: { tenantId: params.tenantId, storeCode, orderDate: { gte: since } },
    },
    include: { order: true },
    orderBy: [{ order: { orderDate: "asc" } }, { lineIndex: "asc" }],
  });

  const oneSize = cfg.oneSizeConfigJson as {
    sizes?: string[];
    label?: string;
    sku?: string;
  } | null;

  const rows: MerchizePreviewRow[] = [];
  for (const item of items) {
    const kind = detectMerchizeKind(item.itemTitle);
    if (!kind) continue;

    const ordNorm = normalizeOrderCode(item.order.orderCode);
    const personalized = isPersonalizedItem(item.itemTitle, item.personalizeText);
    const effectiveSize = resolveItemSize(item);
    const sizeKey = normalizeSizeKey(effectiveSize);
    const orderNumber = formatOrderForMerchize(item.order.orderCode, cfg.orderHash);

    let merchizeSku = "";
    let merchizeType =
      kind === "Suncatcher"
        ? "Custom Shape Water Ripple Acrylic Suncatcher"
        : "Printed & Cut-out Acrylic Ornaments";
    let displaySize = effectiveSize;

    // BirderyTees one-size rule (3.5x3.5 -> One size)
    if (oneSize?.sizes?.includes(sizeKey) && oneSize.sku) {
      merchizeSku = oneSize.sku;
      displaySize = oneSize.label || "One size";
    } else {
      const pMode = personalized ? "YES" : "NO";
      const matchedRule =
        skuRules.find(
          (r) => r.productKind === kind && r.personalizedMode === pMode && r.sizeKey === sizeKey,
        ) ??
        skuRules.find(
          (r) => r.productKind === kind && r.personalizedMode === "BOTH" && r.sizeKey === sizeKey,
        );
      if (matchedRule) {
        merchizeSku = matchedRule.merchizeSku;
        merchizeType = matchedRule.merchizeType;
      }
    }

    const titleNorm = normText(item.parsedTitle);
    const exactHistKey = sizeKey ? `${titleNorm}|${sizeKey}` : "";
    const learnedWhole =
      (exactHistKey ? wholeHistory.byTitleSize.get(exactHistKey) : undefined) ??
      wholeHistory.byTitle.get(titleNorm);
    const learnedBatch =
      (exactHistKey ? batchHistory.byTitleSize.get(exactHistKey) : undefined) ??
      batchHistory.byTitle.get(titleNorm);

    const cleanedPersonalize = normText(cleanPersonalizeText(item.personalizeText));
    const designFront = personalized
      ? item.frontDesignUrl ||
        readyDesigns.get(`${ordNorm}|${titleNorm}`) ||
        (cleanedPersonalize ? readyDesigns.get(`${ordNorm}|${cleanedPersonalize}`) : undefined) ||
        ""
      : item.frontDesignUrl ||
        learnedWhole?.designFront ||
        learnedBatch?.designFront ||
        readyDesigns.get(`${ordNorm}|${titleNorm}`) ||
        "";

    const mockupFront =
      item.mockupFrontUrl ||
      learnedWhole?.mockupFront ||
      learnedBatch?.mockupFront ||
      item.imageUrl ||
      "";

    let action: MerchizePreviewRow["action"] = "PUSH_BATCH";
    let reason = designFront
      ? `Ghi sang tab ${cfg.merchizeBatchTab}`
      : `Ghi sang tab ${cfg.merchizeBatchTab} (chưa có sẵn link Design trong Whole Order)`;

    if (wholeOrders.has(ordNorm)) {
      action = "SKIP_IN_WHOLE";
      reason = "Đã có trong Whole Order (sẽ đồng bộ FF_DONE)";
    } else if (batchOrders.has(ordNorm)) {
      action = "SKIP_IN_WHOLE";
      reason = `Đã có trên tab lô ${cfg.merchizeBatchTab}`;
    } else if (personalized && !designFront) {
      action = "WAIT_DESIGN";
      reason = "Chờ Designer đổi 'To check' + điền LINK DES trên Sheet Custom";
    } else if (!merchizeSku) {
      action = "MISSING_SKU";
      reason = `Chưa tìm thấy merchizeSku cho ${storeCode} / ${kind} / ${sizeKey}`;
    }

    rows.push({
      itemId: item.id,
      orderId: item.orderId,
      orderNumber,
      title: item.parsedTitle,
      productKind: kind,
      personalized,
      size: displaySize,
      merchizeSku,
      merchizeType,
      quantity: item.quantity,
      designFront,
      mockupFront,
      customerName: item.order.customerName,
      address1: item.order.address1,
      address2: item.order.address2 ?? "",
      city: item.order.city,
      state: item.order.stateCode ?? "",
      country: item.order.countryCode,
      phone: item.order.phone ?? "",
      email: item.order.customerEmail ?? "",
      postalCode: item.order.zip,
      action,
      reason,
    });
  }

  // Enforce order-level gate: if any personalized item in an order is WAIT_DESIGN, block sibling items in same order
  const blockedOrders = new Set(
    rows.filter((r) => r.action === "WAIT_DESIGN").map((r) => r.orderId),
  );
  for (const r of rows) {
    if (r.action === "PUSH_BATCH" && blockedOrders.has(r.orderId)) {
      r.action = "WAIT_DESIGN";
      r.reason = "Chờ item custom khác trong cùng đơn hoàn thành design";
    }
  }

  const pushCount = rows.filter((r) => r.action === "PUSH_BATCH").length;
  const waitingDesignCount = rows.filter((r) => r.action === "WAIT_DESIGN").length;
  const missingSkuCount = rows.filter((r) => r.action === "MISSING_SKU").length;
  const inWholeOrderCount = rows.filter((r) => r.action === "SKIP_IN_WHOLE").length;

  const batch = await prisma.ffmPreviewBatch.create({
    data: {
      tenantId: params.tenantId,
      userId: params.userId,
      type: FfmBatchType.MERCHIZE_PUSH,
      storeCode,
      status: FfmBatchStatus.PREVIEW,
      summaryJson: {
        storeCode,
        pushCount,
        waitingDesignCount,
        missingSkuCount,
        inWholeOrderCount,
      },
      rowsJson: rows as unknown as object,
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    },
  });

  return {
    batchId: batch.id,
    storeCode,
    pushCount,
    waitingDesignCount,
    missingSkuCount,
    inWholeOrderCount,
    rows,
  };
}

export async function commitMerchizePush(params: {
  tenantId: string;
  userId: string;
  batchId: string;
}): Promise<{ pushedCount: number }> {
  const batch = await prisma.ffmPreviewBatch.findFirst({
    where: { id: params.batchId, tenantId: params.tenantId, type: FfmBatchType.MERCHIZE_PUSH },
  });
  if (!batch) throw new Error("Không tìm thấy phiên preview Merchize.");
  if (batch.status !== FfmBatchStatus.PREVIEW) {
    throw new Error(`Phiên preview này đã ở trạng thái ${batch.status}.`);
  }
  const storeCode = batch.storeCode ?? "";

  return withFulfillmentLock(`${params.tenantId}:merchize_push:${storeCode}`, 45_000, async () => {
    const cfg = await prisma.ffmStoreConfig.findUnique({
      where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
    });
    if (!cfg?.merchizeBatchTab) throw new Error(`Store ${storeCode} chưa cấu hình tab Merchize.`);

    const merchizeFactory = await prisma.ffmFactory.findUnique({
      where: { tenantId_code: { tenantId: params.tenantId, code: "MERCHIZE" } },
    });

    const { client, cred } = await getTenantSheetsContext(params.tenantId);
    const rows = ((batch.rowsJson as unknown as MerchizePreviewRow[]) ?? []).filter(
      (r) => r.action === "PUSH_BATCH",
    );

    if (rows.length > 0) {
      const sheetRows = rows.map((r) => {
        const map: Record<(typeof MERCHIZE_HEADERS)[number], string | number> = {
          mockUpFront: r.mockupFront,
          mockUpBack: "",
          designFront: r.designFront,
          designBack: "",
          designSleeve: "",
          designHood: "",
          type: r.merchizeType,
          title: r.title,
          sku: "",
          merchizeSku: r.merchizeSku,
          PrintingMethod: "",
          size: r.size,
          color: "",
          orderNumber: r.orderNumber,
          quantity: r.quantity,
          tag: "",
          name: r.customerName,
          address1: r.address1,
          address2: r.address2,
          city: r.city,
          state: r.state,
          country: r.country,
          phone: r.phone,
          email: r.email,
          postalCode: formatSheetZip(r.postalCode),
          tax: "",
          thankcard: "",
          brandkitA5clothes: "",
          brandkitA5: "",
          brandkitA6: "",
        };
        return MERCHIZE_HEADERS.map((h) => map[h]);
      });

      await client.appendRows(cred.merchizeSheetId, `'${cfg.merchizeBatchTab}'!A:AD`, sheetRows);

      const now = new Date();
      for (const r of rows) {
        await prisma.ffmOrderItem.update({
          where: { id: r.itemId },
          data: {
            factoryId: merchizeFactory?.id ?? undefined,
            factoryCode: "MERCHIZE",
            status: FfmItemStatus.ROUTED,
            frontDesignUrl: r.designFront || undefined,
            mockupFrontUrl: r.mockupFront || undefined,
            pushedFactoryAt: now,
            pushedBy: params.userId,
            updatedBy: params.userId,
            version: { increment: 1 },
          },
        });
      }
    }

    await prisma.ffmPreviewBatch.update({
      where: { id: batch.id },
      data: { status: FfmBatchStatus.COMMITTED, committedAt: new Date() },
    });

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        batchId: batch.id,
        userId: params.userId,
        module: "MERCHIZE_PUSH",
        storeCode,
        level: "INFO",
        resultCode: "PUSHED",
        message: `Đã đẩy ${rows.length} dòng sang tab lô Merchize (${cfg.merchizeBatchTab}).`,
      },
    });

    return { pushedCount: rows.length };
  });
}

export async function syncMerchizeWholeOrder(params: {
  tenantId: string;
  userId: string;
  storeCode: string;
  scanDays?: number;
}): Promise<{ updatedItems: number }> {
  await ensureFulfillmentDefaults(params.tenantId);
  const storeCode = params.storeCode.toUpperCase();

  return withFulfillmentLock(`${params.tenantId}:merchize_whole:${storeCode}`, 30_000, async () => {
    const cfg = await prisma.ffmStoreConfig.findUnique({
      where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
    });
    if (!cfg?.merchizeWholeTab) {
      throw new Error(`Store ${storeCode} chưa cấu hình tab Whole Order.`);
    }
    const merchizeFactory = await prisma.ffmFactory.findUnique({
      where: { tenantId_code: { tenantId: params.tenantId, code: "MERCHIZE" } },
    });

    const { client, cred } = await getTenantSheetsContext(params.tenantId);
    const wholeValues = await client.readRange(
      cred.merchizeSheetId,
      `'${cfg.merchizeWholeTab}'!A1:P5000`,
    );
    const header = wholeValues[0] ?? [];
    const ordCol = Math.max(
      0,
      header.findIndex((h) => normText(h) === "ordernumber"),
    );
    const wholeOrders = new Set(
      wholeValues
        .slice(1)
        .map((r) => normalizeOrderCode(r[ordCol || 13]))
        .filter(Boolean),
    );

    const scanDays = params.scanDays ?? 14;
    const since = new Date(Date.now() - scanDays * 24 * 60 * 60 * 1000);

    const pendingItems = await prisma.ffmOrderItem.findMany({
      where: {
        tenantId: params.tenantId,
        status: { in: [FfmItemStatus.NEW, FfmItemStatus.ROUTED, FfmItemStatus.PENDING] },
        order: { tenantId: params.tenantId, storeCode, orderDate: { gte: since } },
      },
      include: { order: true },
    });

    const matchedIds = pendingItems
      .filter((i) => detectMerchizeKind(i.itemTitle) && wholeOrders.has(i.order.orderCodeNorm))
      .map((i) => i.id);

    if (matchedIds.length > 0) {
      await prisma.ffmOrderItem.updateMany({
        where: { id: { in: matchedIds } },
        data: {
          factoryId: merchizeFactory?.id ?? undefined,
          factoryCode: "MERCHIZE",
          status: FfmItemStatus.FF_DONE,
          updatedBy: params.userId,
          version: { increment: 1 },
        },
      });
    }

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        userId: params.userId,
        module: "MERCHIZE_PUSH",
        storeCode,
        level: "INFO",
        resultCode: "SYNCED_WHOLE",
        message: `Đồng bộ Whole Order (${cfg.merchizeWholeTab}): cập nhật ${matchedIds.length} dòng sang FF_DONE.`,
      },
    });

    return { updatedItems: matchedIds.length };
  });
}
