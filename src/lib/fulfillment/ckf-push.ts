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
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

export function guessCkfProductType(title: string): string {
  const t = normText(title);
  if (t.includes("tote bag")) return "QUILTED-TOTE";
  if (t.includes("bedding")) return "BEDDING";
  if (t.includes("blouse")) return "SMF";
  if (t.includes("quilt")) return "QUILT";
  if (t.includes("dress")) return "DRESS";
  return "";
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
}

export interface CkfHistoryIndex {
  existingKeys: Set<string>;
  byTitleColorSize: Map<string, CkfHistoryEntry>;
  byTitleColor: Map<string, CkfHistoryEntry>;
  byTitle: Map<string, CkfHistoryEntry>;
}

function mergeCkfHistory(
  prev: CkfHistoryEntry | undefined,
  next: CkfHistoryEntry,
): CkfHistoryEntry {
  return {
    type: next.type || prev?.type || "",
    design: next.design || prev?.design || "",
    mockup: next.mockup || prev?.mockup || "",
  };
}

/**
 * Indexes CKF history rows (`A2:AB`) including Col R (`row[17]` = Color / Version such as
 * `Dark Ver`, `Ver 1`, `Ver 2`, `Pink`) so multi-version products never cross-contaminate
 * design/mockup links across versions.
 */
export function buildCkfHistoryIndex(ckfValues: string[][]): CkfHistoryIndex {
  const existingKeys = new Set<string>();
  const byTitleColorSize = new Map<string, CkfHistoryEntry>();
  const byTitleColor = new Map<string, CkfHistoryEntry>();
  const byTitle = new Map<string, CkfHistoryEntry>();

  for (const row of ckfValues) {
    const ord = normalizeOrderCode(row[3]); // D = Order Number
    const type = (row[15] ?? "").trim(); // P = Product type
    const size = normText(row[16]); // Q = Size
    const color = normText(row[17]); // R = Color / Version (e.g. Dark Ver, Ver 2)
    const title = normText(row[19]); // T = Item Name
    const design = (row[26] ?? "").trim(); // AA = Design link
    const mockup = (row[27] ?? "").trim(); // AB = Mockup link

    if (ord && title) {
      existingKeys.add(`${ord}|${title}|${size}|${color}`);
    }
    if (title && (type || design || mockup)) {
      const entry: CkfHistoryEntry = { type, design, mockup };
      const tcsKey = `${title}|${color}|${size}`;
      const tcKey = `${title}|${color}`;
      byTitleColorSize.set(tcsKey, mergeCkfHistory(byTitleColorSize.get(tcsKey), entry));
      byTitleColor.set(tcKey, mergeCkfHistory(byTitleColor.get(tcKey), entry));
      byTitle.set(title, mergeCkfHistory(byTitle.get(title), entry));
    }
  }

  return { existingKeys, byTitleColorSize, byTitleColor, byTitle };
}

/**
 * Looks up learned CKF `type` / `design` / `mockup` strictly respecting Col R (`color`/version).
 * When an item specifies a color/version (e.g. `Dark Ver`, `Ver 2`), NEVER falls back to another
 * version's design/mockup link — only inherits `productType` so missing new versions are flagged.
 */
export function lookupCkfHistory(
  index: CkfHistoryIndex,
  titleNorm: string,
  colorNorm: string,
  sizeNorm: string,
): CkfHistoryEntry {
  const exact = index.byTitleColorSize.get(`${titleNorm}|${colorNorm}|${sizeNorm}`);
  const byColor = index.byTitleColor.get(`${titleNorm}|${colorNorm}`);
  const anyTitle = index.byTitle.get(titleNorm);

  if (colorNorm) {
    return {
      type: exact?.type || byColor?.type || anyTitle?.type || "",
      design: exact?.design || byColor?.design || "",
      mockup: exact?.mockup || byColor?.mockup || "",
    };
  }

  return {
    type: exact?.type || byColor?.type || anyTitle?.type || "",
    design: exact?.design || byColor?.design || anyTitle?.design || "",
    mockup: exact?.mockup || byColor?.mockup || anyTitle?.mockup || "",
  };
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

    const ordNorm = normalizeOrderCode(item.order.orderCode);
    const ckfSize = inchToCkfSize(resolveItemSize(item));
    const sizeNorm = normText(ckfSize);
    const colorNorm = normText(item.color);
    const dupKey = `${ordNorm}|${titleNorm}|${sizeNorm}|${colorNorm}`;
    const alreadyExists = history.existingKeys.has(dupKey);

    const learned = lookupCkfHistory(history, titleNorm, colorNorm, sizeNorm);
    const productType = item.productType || learned.type || guessCkfProductType(item.parsedTitle);
    const designLink = item.frontDesignUrl || learned.design || "";
    const mockupLink = item.mockupFrontUrl || learned.mockup || "";

    rows.push({
      itemId: item.id,
      orderId: item.orderId,
      orderDateLabel: formatUsDate(item.order.orderDate),
      orderCode: item.order.orderCode,
      customerName: item.order.customerName,
      address1: item.order.address1,
      address2: item.order.address2 ?? "",
      city: item.order.city,
      stateCode: item.order.stateCode ?? "",
      countryCode: item.order.countryCode,
      zip: item.order.zip,
      itemTitle: item.itemTitle,
      parsedTitle: item.parsedTitle,
      size: ckfSize,
      color: item.color ?? "",
      quantity: item.quantity,
      productType,
      designLink,
      mockupLink,
      customerNote: item.factoryNote || item.personalizeText || "",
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
