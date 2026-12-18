import { FfmBatchStatus, FfmBatchType, FfmItemStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ensureFulfillmentDefaults, getTenantSheetsContext } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import {
  inchToCkfSize,
  isCkfAutoTitle,
  isPrintifyNumericSku,
  normalizeOrderCode,
  normText,
  resolveItemSize,
} from "./normalize";

export interface CkfPreviewRow {
  itemId: string;
  orderId: string;
  orderDateLabel: string;
  orderCode: string;
  customerName: string;
  address1: string;
  address2: string;
  city: string;
  stateCode: string;
  countryCode: string;
  zip: string;
  itemTitle: string;
  parsedTitle: string;
  size: string;
  color: string;
  quantity: number;
  productType: string;
  designLink: string;
  mockupLink: string;
  customerNote: string;
  missingDesign: boolean;
  action: "PUSH" | "SKIP_EXISTS";
}

function formatUsDate(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(d);
  const m = parts.find((p) => p.type === "month")?.value ?? String(d.getMonth() + 1);
  const day = parts.find((p) => p.type === "day")?.value ?? String(d.getDate());
  const y = parts.find((p) => p.type === "year")?.value ?? String(d.getFullYear());
  return `${m}/${day}/${y}`;
}

export function guessCkfProductType(title: string, storeCode?: string): string {
  const t = normText(title);
  if (t.includes("tote bag")) return "A02-2024";
  if (t.includes("long sleeve v-neck") || t.includes("long sleeve v neck")) return "YLU";
  if (t.includes("dress")) return "YCQ";
  if (t.includes("bedding") || t.includes("quilt")) return "A03-13";
  if (t.includes("blouse")) return storeCode?.toUpperCase() === "TLL" ? "561SDF" : "SMF";
  return "";
}

/**
 * Category suffix keys matching CKF_Push.gs `ckfCatKeys_`:
 * e.g. "holly christmas patchwork quilted tote bag" ->
 * ["patchwork quilted tote bag", "quilted tote bag", "tote bag", "bag"]
 */
export function ckfCatKeys(titleNorm: string): string[] {
  const words = titleNorm.split(" ").filter(Boolean);
  const out: string[] = [];
  for (let n = Math.min(4, words.length - 1); n >= 1; n--) {
    out.push(words.slice(-n).join(" "));
  }
  return out;
}

function formatSheetZip(zip: string): string {
  const trimmed = zip.trim();
  if (/^0\d+$/.test(trimmed)) return `'${trimmed}`;
  return trimmed;
}

/**
 * Builds a 28-column CKF row (A..AB) anchored at Column A (index 0).
 */
export function buildCkfSheetRow(
  r: CkfPreviewRow,
  override?: {
    productType?: string;
    designLink?: string;
    mockupLink?: string;
    customerNote?: string;
  },
): Array<string | number> {
  const productType = override?.productType ?? r.productType;
  const designLink = override?.designLink ?? r.designLink;
  const mockupLink = override?.mockupLink ?? r.mockupLink;
  const note = override?.customerNote ?? r.customerNote;

  const row = new Array<string | number>(28).fill("");
  row[2] = r.orderDateLabel; // C: Order date
  row[3] = r.orderCode; // D: Order Number
  row[8] = r.customerName; // I: Full Name
  row[9] = r.address1; // J: Shipping Address 1
  row[10] = r.address2; // K: Shipping Address 2
  row[11] = r.city; // L: City
  row[12] = r.stateCode; // M: State Code
  row[13] = r.countryCode; // N: Country Code
  row[14] = formatSheetZip(r.zip); // O: Postcode
  row[15] = productType; // P: Product type
  row[16] = r.size; // Q: Size
  row[17] = r.color; // R: Color
  row[18] = note; // S: Customer NOTE
  row[19] = r.parsedTitle; // T: Item Name
  row[20] = r.quantity; // U: Quantity
  row[25] = "Yanwen Express"; // Z: Shipping Method
  row[26] = designLink; // AA: Design link
  row[27] = mockupLink; // AB: Mockup link
  return row;
}

export interface CkfHistoryEntry {
  type: string;
  design: string;
  mockup: string;
  size?: string;
}

export interface CkfHistoryIndex {
  existingKeys: Set<string>;
  existingCounts: Map<string, number>;
  byTitleColorSize: Map<string, CkfHistoryEntry>;
  byTitleColor: Map<string, CkfHistoryEntry>;
  byTitleSize: Map<string, CkfHistoryEntry>;
  byTitle: Map<string, CkfHistoryEntry>;
  hasColor: Set<string>;
  byCategory: Map<string, { type: string; size: string }>;
  useHash: boolean;
}

function mergeCkfHistory(
  prev: CkfHistoryEntry | undefined,
  next: CkfHistoryEntry,
): CkfHistoryEntry {
  return {
    type: next.type || prev?.type || "",
    design: next.design || prev?.design || "",
    mockup: next.mockup || prev?.mockup || "",
    size: next.size || prev?.size || "",
  };
}

/**
 * Indexes CKF history rows (`A2:AB`) matching CKF_Push.gs `ckfCollect_`:
 * - Multi-row deduplication counts (`order|title|size` and `order|title|*`)
 * - Col R (`Color / Version`) isolation ONLY when the product actually uses Col R (`hasColor`)
 * - Dimension-size (`38x35`, `43x40`, `203x228`) exact-size design matching
 * - Category suffix auto-learning (`learnCat`) for brand-new products
 * - Auto-detection of `#` order code prefix from the last 30 non-empty rows
 */
export function buildCkfHistoryIndex(ckfValues: string[][]): CkfHistoryIndex {
  const existingKeys = new Set<string>();
  const existingCounts = new Map<string, number>();
  const byTitleColorSize = new Map<string, CkfHistoryEntry>();
  const byTitleColor = new Map<string, CkfHistoryEntry>();
  const byTitleSize = new Map<string, CkfHistoryEntry>();
  const byTitle = new Map<string, CkfHistoryEntry>();
  const hasColor = new Set<string>();
  const byCategory = new Map<string, { type: string; size: string }>();
  const recentOrders: string[] = [];

  for (const row of ckfValues) {
    const rawOrd = (row[3] ?? "").trim(); // D = Order Number
    const ord = normalizeOrderCode(rawOrd);
    if (!ord) continue;

    recentOrders.push(rawOrd);
    const type = (row[15] ?? "").trim(); // P = Product type
    const rawSize = (row[16] ?? "").trim(); // Q = Size
    const size = normText(rawSize);
    const color = normText(row[17]); // R = Color / Version (e.g. Dark Ver, Ver 2)
    const title = normText(row[19]); // T = Item Name
    const design = (row[26] ?? "").trim(); // AA = Design link
    const mockup = (row[27] ?? "").trim(); // AB = Mockup link

    if (title) {
      existingKeys.add(`${ord}|${title}|${size}|${color}`);
      const kExact = `${ord}|${title}|${size}`;
      const kAny = `${ord}|${title}|*`;
      existingCounts.set(kExact, (existingCounts.get(kExact) ?? 0) + 1);
      existingCounts.set(kAny, (existingCounts.get(kAny) ?? 0) + 1);
    }

    if (title && (type || design || mockup)) {
      const entry: CkfHistoryEntry = { type, design, mockup, size: rawSize };
      const tcsKey = `${title}|${color}|${size}`;
      const tcKey = `${title}|${color}`;
      const tsKey = `${title}|${size}`;
      byTitleSize.set(tsKey, mergeCkfHistory(byTitleSize.get(tsKey), entry));
      byTitle.set(title, mergeCkfHistory(byTitle.get(title), entry));
      if (color) {
        byTitleColorSize.set(tcsKey, mergeCkfHistory(byTitleColorSize.get(tcsKey), entry));
        byTitleColor.set(tcKey, mergeCkfHistory(byTitleColor.get(tcKey), entry));
        if (type && design) {
          hasColor.add(title);
        }
      }
    }

    if (title && type) {
      for (const ck of ckfCatKeys(title)) {
        byCategory.set(ck, { type, size: rawSize });
      }
    }
  }

  const tail = recentOrders.slice(-30);
  const hashCount = tail.filter((o) => o.startsWith("#")).length;
  const useHash = tail.length > 0 ? hashCount * 2 >= tail.length : true;

  return {
    existingKeys,
    existingCounts,
    byTitleColorSize,
    byTitleColor,
    byTitleSize,
    byTitle,
    hasColor,
    byCategory,
    useHash,
  };
}

/**
 * Looks up learned CKF `type` / `design` / `mockup` / `size` matching CKF_Push.gs `findMap`:
 * - When `colorNorm` is present: prefers exact `(title, color, size)`, then `(title, color)` (non-dim).
 *   If `hasColor` is true for this title, NEVER steals another version's design/mockup.
 *   If `hasColor` is false (CKF stores this product with blank Col R), falls through to title history!
 * - For dimension sizes (`38x35`, `43x40`, `203x228`), design must match exact size; otherwise
 *   inherits `type` + `mockup` and leaves `design` blank to flag missing size-specific design.
 * - For brand-new titles, infers `type` + default `size` from `byCategory` (`learnCat`).
 */
export function lookupCkfHistory(
  index: CkfHistoryIndex,
  titleNorm: string,
  colorNorm: string,
  sizeNorm: string,
): CkfHistoryEntry {
  const isDimSize = /^\d+x\d+$/.test(sizeNorm);
  const anyTitle = index.byTitle.get(titleNorm);

  if (colorNorm) {
    const exactColor = index.byTitleColorSize.get(`${titleNorm}|${colorNorm}|${sizeNorm}`);
    if (exactColor?.design) return exactColor;

    const byColor = !isDimSize ? index.byTitleColor.get(`${titleNorm}|${colorNorm}`) : undefined;
    if (byColor?.design) return byColor;

    if (index.hasColor.has(titleNorm)) {
      return {
        type: exactColor?.type || byColor?.type || anyTitle?.type || "",
        design: "",
        mockup: "",
        size: "",
      };
    }
  }

  const bySize = index.byTitleSize.get(`${titleNorm}|${sizeNorm}`);
  if (bySize?.design) return bySize;

  if (isDimSize && anyTitle) {
    return {
      type: bySize?.type || anyTitle.type || "",
      design: "",
      mockup: bySize?.mockup || anyTitle.mockup || "",
      size: "",
    };
  }

  if (anyTitle) {
    return anyTitle;
  }

  for (const ck of ckfCatKeys(titleNorm)) {
    const cat = index.byCategory.get(ck);
    if (cat) {
      return { type: cat.type, design: "", mockup: "", size: cat.size };
    }
  }

  return { type: "", design: "", mockup: "", size: "" };
}

export async function previewCkfPush(params: {
  tenantId: string;
  userId: string;
  storeCode: string;
  scanDays?: number;
}): Promise<{
  batchId: string;
  storeCode: string;
  pushCount: number;
  missingDesignCount: number;
  skippedCount: number;
  rows: CkfPreviewRow[];
}> {
  await ensureFulfillmentDefaults(params.tenantId);
  const storeCode = params.storeCode.toUpperCase();
  const cfg = await prisma.ffmStoreConfig.findUnique({
    where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
  });
  if (!cfg?.ckfTabName) {
    throw new Error(`Store ${storeCode} chưa cấu hình tab CKF.`);
  }

  const { client, cred } = await getTenantSheetsContext(params.tenantId);

  // Read CKF history tab to deduplicate & auto-learn Product type / Design / Mockup (including Col R Color/Ver)
  const ckfValues = await client.readRange(cred.ckfSheetId, `'${cfg.ckfTabName}'!A2:AB`);
  const history = buildCkfHistoryIndex(ckfValues);

  const scanDays = params.scanDays ?? 7;
  const since = scanDays > 0 ? new Date(Date.now() - scanDays * 24 * 60 * 60 * 1000) : undefined;

  const candidateItems = await prisma.ffmOrderItem.findMany({
    where: {
      tenantId: params.tenantId,
      OR: [{ factoryCode: "CKF" }, { factoryCode: null }],
      status: { in: [FfmItemStatus.NEW, FfmItemStatus.ROUTED] },
      order: {
        tenantId: params.tenantId,
        storeCode,
        ...(since ? { orderDate: { gte: since } } : {}),
      },
    },
    include: { order: true },
    orderBy: [{ order: { orderDate: "asc" } }, { lineIndex: "asc" }],
  });

  const rows: CkfPreviewRow[] = [];
  const usedCounts = new Map<string, number>();
  for (const item of candidateItems) {
    const titleNorm = normText(item.parsedTitle || item.itemTitle);
    // Include explicitly routed CKF items PLUS unassigned non-Printify items that match
    // CKF product patterns (e.g. Blouse, Long Sleeve V-neck, AOP 3/4 Sleeve T-shirt, Tunic)
    // OR whose product title already exists in CKF Sheet history.
    if (item.factoryCode !== "CKF") {
      if (isPrintifyNumericSku(item.sku)) continue;
      const matchesCkfPattern = isCkfAutoTitle(item.itemTitle, {
        sku: item.sku,
        color: item.color,
      });
      const matchesCkfHistory = history.byTitle.has(titleNorm);
      if (!matchesCkfPattern && !matchesCkfHistory) continue;
    }

    // Skip rows without recipient name or address (e.g. "Pay For Replacement Order" invoice rows),
    // matching CKF_Push.gs (`if (!x.name || !x.addr1) return;`).
    if (!item.order.customerName?.trim() || !item.order.address1?.trim()) {
      continue;
    }

    const ordNorm = normalizeOrderCode(item.order.orderCode);
    const rawCkfSize = inchToCkfSize(resolveItemSize(item));
    const sizeNorm = normText(rawCkfSize);
    const colorNorm = normText(item.color);

    // Exact CKF_Push.gs count-based deduplication: `order|title|(size || "*")`
    const dedupKey = `${ordNorm}|${titleNorm}|${sizeNorm || "*"}`;
    const nextUsed = (usedCounts.get(dedupKey) ?? 0) + 1;
    usedCounts.set(dedupKey, nextUsed);
    const alreadyExists = nextUsed <= (history.existingCounts.get(dedupKey) ?? 0);

    const learned = lookupCkfHistory(history, titleNorm, colorNorm, sizeNorm);
    const effectiveSize = rawCkfSize || learned.size || "";
    const productType =
      item.productType || learned.type || guessCkfProductType(item.parsedTitle, storeCode);
    const designLink = item.frontDesignUrl || learned.design || "";
    const mockupLink = item.mockupFrontUrl || learned.mockup || "";
    const formattedOrderCode = history.useHash
      ? `#${item.order.orderCode.replace(/^#/, "")}`
      : item.order.orderCode.replace(/^#/, "");

    rows.push({
      itemId: item.id,
      orderId: item.orderId,
      orderDateLabel: formatUsDate(item.order.orderDate),
      orderCode: formattedOrderCode,
      customerName: item.order.customerName,
      address1: item.order.address1,
      address2: item.order.address2 ?? "",
      city: item.order.city,
      stateCode: item.order.stateCode ?? "",
      countryCode: item.order.countryCode,
      zip: item.order.zip,
      itemTitle: item.itemTitle,
      parsedTitle: item.parsedTitle,
      size: effectiveSize,
      color: item.color ?? "",
      quantity: item.quantity,
      productType,
      designLink,
      mockupLink,
      customerNote: item.personalizeText?.trim() || "",
      missingDesign: !designLink || !mockupLink,
      action: alreadyExists ? "SKIP_EXISTS" : "PUSH",
    });
  }

  const pushRows = rows.filter((r) => r.action === "PUSH");
  const missingDesignCount = pushRows.filter((r) => r.missingDesign).length;
  const skippedCount = rows.length - pushRows.length;

  const batch = await prisma.ffmPreviewBatch.create({
    data: {
      tenantId: params.tenantId,
      userId: params.userId,
      type: FfmBatchType.CKF_PUSH,
      storeCode,
      status: FfmBatchStatus.PREVIEW,
      summaryJson: {
        storeCode,
        pushCount: pushRows.length,
        missingDesignCount,
        skippedCount,
      },
      rowsJson: rows as unknown as object,
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    },
  });

  return {
    batchId: batch.id,
    storeCode,
    pushCount: pushRows.length,
    missingDesignCount,
    skippedCount,
    rows,
  };
}

export async function commitCkfPush(params: {
  tenantId: string;
  userId: string;
  batchId: string;
  overrides?: Record<
    string,
    { productType?: string; designLink?: string; mockupLink?: string; customerNote?: string }
  >;
}): Promise<{ pushedCount: number; skippedCount: number }> {
  const batch = await prisma.ffmPreviewBatch.findFirst({
    where: { id: params.batchId, tenantId: params.tenantId, type: FfmBatchType.CKF_PUSH },
  });
  if (!batch) throw new Error("Không tìm thấy phiên preview CKF Push.");
  if (batch.status !== FfmBatchStatus.PREVIEW) {
    throw new Error(`Phiên preview này đã ở trạng thái ${batch.status}.`);
  }
  const storeCode = batch.storeCode ?? "";

  return withFulfillmentLock(`${params.tenantId}:ckf_push:${storeCode}`, 45_000, async () => {
    const cfg = await prisma.ffmStoreConfig.findUnique({
      where: { tenantId_code: { tenantId: params.tenantId, code: storeCode } },
    });
    if (!cfg?.ckfTabName) throw new Error(`Store ${storeCode} chưa cấu hình tab CKF.`);

    const { client, cred } = await getTenantSheetsContext(params.tenantId);
    const allRows = (batch.rowsJson as unknown as CkfPreviewRow[]) ?? [];
    const toPush = allRows.filter((r) => r.action === "PUSH");

    // Re-check DB status to guarantee no concurrent user already pushed these items
    const itemIds = toPush.map((r) => r.itemId);
    const freshItems = await prisma.ffmOrderItem.findMany({
      where: { id: { in: itemIds }, tenantId: params.tenantId },
      select: { id: true, status: true },
    });
    const eligibleIds = new Set(
      freshItems
        .filter((i) => i.status === FfmItemStatus.NEW || i.status === FfmItemStatus.ROUTED)
        .map((i) => i.id),
    );

    const finalRows = toPush.filter((r) => eligibleIds.has(r.itemId));
    if (finalRows.length === 0) {
      await prisma.ffmPreviewBatch.update({
        where: { id: batch.id },
        data: { status: FfmBatchStatus.COMMITTED, committedAt: new Date() },
      });
      return { pushedCount: 0, skippedCount: toPush.length };
    }

    // Build 28-column CKF rows (A..AB) matching CKF_Push.gs CKF.COL
    const sheetRows = finalRows.map((r) => buildCkfSheetRow(r, params.overrides?.[r.itemId]));

    await client.appendRows(cred.ckfSheetId, `'${cfg.ckfTabName}'!A:AB`, sheetRows);

    const ckfFactory = await prisma.ffmFactory.findUnique({
      where: { tenantId_code: { tenantId: params.tenantId, code: "CKF" } },
      select: { id: true, code: true },
    });

    const now = new Date();
    for (const r of finalRows) {
      const ov = params.overrides?.[r.itemId];
      await prisma.ffmOrderItem.update({
        where: { id: r.itemId },
        data: {
          ...(ckfFactory ? { factoryId: ckfFactory.id, factoryCode: ckfFactory.code } : {}),
          status: FfmItemStatus.FF_DONE,
          productType: ov?.productType ?? (r.productType || null),
          frontDesignUrl: ov?.designLink ?? (r.designLink || null),
          mockupFrontUrl: ov?.mockupLink ?? (r.mockupLink || null),
          factoryNote: ov?.customerNote ?? (r.customerNote || null),
          pushedFactoryAt: now,
          pushedBy: params.userId,
          updatedBy: params.userId,
          version: { increment: 1 },
        },
      });
    }

    await prisma.ffmPreviewBatch.update({
      where: { id: batch.id },
      data: { status: FfmBatchStatus.COMMITTED, committedAt: now },
    });

    await prisma.ffmSyncLog.create({
      data: {
        tenantId: params.tenantId,
        batchId: batch.id,
        userId: params.userId,
        module: "CKF_PUSH",
        storeCode,
        level: "INFO",
        resultCode: "PUSHED",
        message: `Đã đẩy ${finalRows.length} dòng sang sheet CKF (${cfg.ckfTabName}) và đánh dấu FF_DONE.`,
        metaJson: { pushedCount: finalRows.length, skippedCount: toPush.length - finalRows.length },
      },
    });

    return { pushedCount: finalRows.length, skippedCount: toPush.length - finalRows.length };
  });
}
