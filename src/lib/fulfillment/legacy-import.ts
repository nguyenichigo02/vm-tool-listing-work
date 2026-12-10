import { FfmItemStatus, FfmOrderKind } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ensureFulfillmentDefaults, getTenantSheetsContext } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import {
  extractOrderNumberInt,
  type FactoryAliasTarget,
  isReshipOrderCode,
  normalizeOrderCode,
  normText,
  parseItemTitle,
  resolveFactory,
} from "./normalize";

export interface ParsedLegacyItem {
  factoryCode: string | null;
  factoryId: string | null;
  status: FfmItemStatus;
  itemTitle: string;
  parsedTitle: string;
  color: string | null;
  size: string | null;
  quantity: number;
  frontDesignUrl: string | null;
  mockupFrontUrl: string | null;
  personalizeText: string | null;
  factoryNote: string | null;
}

export interface ParsedLegacyOrder {
  orderCode: string;
  orderCodeNorm: string;
  orderNumberInt: number;
  orderKind: FfmOrderKind;
  manualOrderCode: string | null;
  originalOrderCode: string | null;
  orderMonth: string;
  orderDate: Date;
  customerName: string;
  customerEmail: string | null;
  phone: string | null;
  countryCode: string;
  stateCode: string | null;
  address1: string;
  address2: string | null;
  city: string;
  zip: string;
  items: ParsedLegacyItem[];
}

export function mapLegacyStatus(
  rawStatus: string | null | undefined,
  hasFactory: boolean,
): FfmItemStatus {
  const s = normText(rawStatus);
  if (!s) return hasFactory ? FfmItemStatus.ROUTED : FfmItemStatus.NEW;
  if (s.includes("tracking") || s.includes("tracked")) return FfmItemStatus.TRACKING_UPDATED;
  if (s.includes("done") || s.includes("fulfilled") || s === "ff") return FfmItemStatus.FF_DONE;
  if (s.includes("cancel") || s.includes("refund")) return FfmItemStatus.CANCELLED;
  if (s.includes("issue") || s.includes("error") || s.includes("problem") || s.includes("lỗi")) {
    return FfmItemStatus.HAS_ISSUE;
  }
  if (s.includes("pending") || s.includes("hold") || s.includes("wait") || s.includes("chờ")) {
    return FfmItemStatus.PENDING;
  }
  return hasFactory ? FfmItemStatus.ROUTED : FfmItemStatus.NEW;
}

function parseLegacyColDate(
  raw: string | null | undefined,
  year: number,
  month: number,
): Date | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;

  // ISO-like YYYY-MM-DD
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const d = new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), 12, 0, 0));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // Short date like "12/2" or "2/12" or "12/02/2026"
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (slash) {
    const a = Number(slash[1]);
    const b = Number(slash[2]);
    const yRaw = slash[3] ? Number(slash[3]) : year;
    const y = yRaw < 100 ? 2000 + yRaw : yRaw;
    let resolvedMonth = month;
    let resolvedDay = 1;
    if (a === month && b >= 1 && b <= 31) {
      resolvedMonth = a;
      resolvedDay = b;
    } else if (b === month && a >= 1 && a <= 31) {
      resolvedMonth = b;
      resolvedDay = a;
    } else if (a >= 1 && a <= 12 && b >= 1 && b <= 31) {
      resolvedMonth = a;
      resolvedDay = b;
    } else if (b >= 1 && b <= 12 && a >= 1 && a <= 31) {
      resolvedMonth = b;
      resolvedDay = a;
    } else {
      return null;
    }
    const d = new Date(Date.UTC(y, resolvedMonth - 1, resolvedDay, 12, 0, 0));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  return null;
}

function cleanUrl(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  return null;
}

/**
 * Pure parser for VMG SHOPIFY FFM 2026 rows (starting from row 3, columns A..Y).
 * Handles multi-item orders where continuation rows leave Col E (Order Code)
 * and merged Col B/C (Factory/Status) blank.
 */
export function parseLegacyFfmSheetRows(params: {
  rows: string[][];
  year: number;
  month: number;
  factories: FactoryAliasTarget[];
}): ParsedLegacyOrder[] {
  const { rows, year, month, factories } = params;
  const orderMonth = `${year}-${String(month).padStart(2, "0")}`;
  const midMonth = new Date(Date.UTC(year, month - 1, 15, 12, 0, 0));
  const now = new Date();
  const fallbackDate =
    midMonth.getTime() > now.getTime() ? new Date(Date.UTC(year, month - 1, 1, 0, 0, 0)) : midMonth;

  const orders: ParsedLegacyOrder[] = [];
  let current: ParsedLegacyOrder | null = null;
  let lastFactoryCode: string | null = null;
  let lastFactoryId: string | null = null;
  let lastStatusRaw = "";

  for (const row of rows) {
    const colB = String(row[1] ?? "").trim(); // Factory
    const colC = String(row[2] ?? "").trim(); // Status
    const colD = String(row[3] ?? "").trim(); // Date / Reship ref / Note
    const colE = String(row[4] ?? "").trim(); // ORDER CODE
    const colF = String(row[5] ?? "").trim(); // FULL NAME
    const colG = String(row[6] ?? "").trim(); // SKU / Item Title
    const colH = String(row[7] ?? "").trim(); // PHONE
    const colI = String(row[8] ?? "").trim(); // COUNTRY
    const colJ = String(row[9] ?? "").trim(); // REGION / STATE
    const colK = String(row[10] ?? "").trim(); // ADDRESS 1
    const colL = String(row[11] ?? "").trim(); // ADDRESS 2
    const colM = String(row[12] ?? "").trim(); // CITY
    const colN = String(row[13] ?? "").trim(); // ZIP
    const colO = String(row[14] ?? "").trim(); // QUANTITY
    const colQ = String(row[16] ?? "").trim(); // Front design URL
    const colS = String(row[18] ?? "").trim(); // Mockup URL
    const colX = String(row[23] ?? "").trim(); // Personalize
    const colY = String(row[24] ?? "").trim(); // EMAIL

    // Skip empty rows or repeated header rows
    if (!colE && !colG) continue;
    const normE = normText(colE);
    if (normE === "order code" || normText(colF) === "full name") continue;

    // Resolve factory (for continuation rows with blank Col B, inherit from parent row)
    let resolvedFactory = colB ? resolveFactory(colB, factories) : null;
    let factoryCode = resolvedFactory?.code ?? null;
    let factoryId = resolvedFactory?.id ?? null;

    if (colE) {
      // New order starts
      const orderCodeNorm = normalizeOrderCode(colE);
      if (!orderCodeNorm) continue;

      const parsedDate = parseLegacyColDate(colD, year, month);
      const isManualDot = /^\d+\.\d+$/.test(orderCodeNorm);
      const isReship = isReshipOrderCode(colE) || normText(colD).includes("reship");
      const orderKind = isReship
        ? FfmOrderKind.RESHIP
        : isManualDot
          ? FfmOrderKind.MANUAL
          : FfmOrderKind.NORMAL;

      const originalOrderCode =
        !parsedDate && colD && (colD.startsWith("#") || isReship) ? colD : null;

      current = {
        orderCode: colE,
        orderCodeNorm,
        orderNumberInt: isManualDot ? 0 : extractOrderNumberInt(colE),
        orderKind,
        manualOrderCode: isManualDot ? colE : null,
        originalOrderCode,
        orderMonth,
        orderDate: parsedDate ?? fallbackDate,
        customerName: colF || "Unknown",
        customerEmail: colY || null,
        phone: colH || null,
        countryCode: (colI || "US").toUpperCase().slice(0, 8),
        stateCode: colJ || null,
        address1: colK || "",
        address2: colL || null,
        city: colM || "",
        zip: colN || "",
        items: [],
      };
      orders.push(current);

      lastFactoryCode = factoryCode;
      lastFactoryId = factoryId;
      lastStatusRaw = colC;
    } else if (current) {
      // Continuation row: inherit factory & status if blank (merged cells in Sheet)
      if (!colB) {
        factoryCode = lastFactoryCode;
        factoryId = lastFactoryId;
      } else {
        resolvedFactory = resolveFactory(colB, factories);
        factoryCode = resolvedFactory?.code ?? null;
        factoryId = resolvedFactory?.id ?? null;
      }
    } else {
      continue;
    }

    if (!colG) continue;

    const statusRaw = colC || (!colE ? lastStatusRaw : "");
    const status = mapLegacyStatus(statusRaw, Boolean(factoryCode));
    const parsedItem = parseItemTitle(colG);
    const qtyNum = Number.parseInt(colO, 10);
    const quantity = Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 1;

    // Preserve unrecognized Col B factory string in factoryNote so nothing is lost
    const factoryNoteParts: string[] = [];
    if (colB && !factoryCode) {
      factoryNoteParts.push(`Sheet Col B: ${colB}`);
    }
    if (colD && !parseLegacyColDate(colD, year, month) && colD !== current.originalOrderCode) {
      factoryNoteParts.push(`Col D: ${colD}`);
    }

    current.items.push({
      factoryCode,
      factoryId,
      status,
      itemTitle: colG,
      parsedTitle: parsedItem.parsedTitle,
      color: parsedItem.color,
      size: parsedItem.size,
      quantity,
      frontDesignUrl: cleanUrl(colQ),
      mockupFrontUrl: cleanUrl(colS),
      personalizeText: colX || null,
      factoryNote: factoryNoteParts.length > 0 ? factoryNoteParts.join(" | ") : null,
    });
  }

  return orders.filter((o) => o.items.length > 0);
}

export interface LegacyImportStoreResult {
  storeCode: string;
  tabName: string | null;
  ordersParsed: number;
  ordersCreated: number;
  itemsCreated: number;
  skippedDuplicates: number;
  error?: string;
}

export async function importLegacyFfmMonth(params: {
  tenantId: string;
  userId: string;
  month: number;
  year?: number;
  storeCode?: string;
}): Promise<{
  orderMonth: string;
  totalOrdersCreated: number;
  totalItemsCreated: number;
  totalSkipped: number;
  results: LegacyImportStoreResult[];
}> {
  await ensureFulfillmentDefaults(params.tenantId);

  const year = params.year ?? 2026;
  const month = Math.min(12, Math.max(1, Math.trunc(params.month)));
  const orderMonth = `${year}-${String(month).padStart(2, "0")}`;
  const targetStoreCode = params.storeCode?.trim().toUpperCase() || undefined;

  return withFulfillmentLock(
    `${params.tenantId}:legacy_import:${targetStoreCode ?? "ALL"}:${orderMonth}`,
    60_000,
    async () => {
      const { client, cred } = await getTenantSheetsContext(params.tenantId);
      if (!cred.legacyFfmSheetId) {
        throw new Error("Chưa cấu hình Sheet ID cho VMG SHOPIFY FFM 2026.");
      }

      const [stores, factories, meta] = await Promise.all([
        prisma.ffmStoreConfig.findMany({
          where: {
            tenantId: params.tenantId,
            isActive: true,
            ...(targetStoreCode ? { code: targetStoreCode } : {}),
          },
          orderBy: { code: "asc" },
        }),
        prisma.ffmFactory.findMany({
          where: { tenantId: params.tenantId, isActive: true },
        }),
        client.getSpreadsheetMeta(cred.legacyFfmSheetId),
      ]);

      if (stores.length === 0) {
        throw new Error(
          targetStoreCode
            ? `Không tìm thấy cấu hình store ${targetStoreCode}.`
            : "Không có store nào đang hoạt động.",
        );
      }

      const sheetTitles = meta.sheets.map((s) => s.title);
      const findTabForStore = (prefix: string, code: string): string | null => {
        const candidates = [
          `${prefix} - T${month}`,
          `${prefix}-T${month}`,
          `${prefix} T${month}`,
          `${code} - T${month}`,
        ].map((c) => normText(c));
        for (const title of sheetTitles) {
          if (candidates.includes(normText(title))) return title;
        }
        return null;
      };

      const results: LegacyImportStoreResult[] = [];
      let totalOrdersCreated = 0;
      let totalItemsCreated = 0;
      let totalSkipped = 0;

      for (const store of stores) {
        const tabName = findTabForStore(store.ffmTabPrefix, store.code);
        if (!tabName) {
          results.push({
            storeCode: store.code,
            tabName: null,
            ordersParsed: 0,
            ordersCreated: 0,
            itemsCreated: 0,
            skippedDuplicates: 0,
            error: `Không tìm thấy tab "${store.ffmTabPrefix} - T${month}"`,
          });
          continue;
        }

        try {
          const rows = await client.readRange(cred.legacyFfmSheetId, `'${tabName}'!A3:Z`);
          const parsedOrders = parseLegacyFfmSheetRows({
            rows,
            year,
            month,
            factories,
          });

          const existing = await prisma.ffmOrder.findMany({
            where: { tenantId: params.tenantId, storeCode: store.code },
            select: { orderCodeNorm: true, orderKind: true },
          });
          const existingKeys = new Set(existing.map((e) => `${e.orderCodeNorm}::${e.orderKind}`));

          let ordersCreated = 0;
          let itemsCreated = 0;
          let skippedDuplicates = 0;

          for (const order of parsedOrders) {
            const key = `${order.orderCodeNorm}::${order.orderKind}`;
            if (existingKeys.has(key)) {
              skippedDuplicates += 1;
              continue;
            }
            existingKeys.add(key);

            await prisma.ffmOrder.create({
              data: {
                tenantId: params.tenantId,
                storeConfigId: store.id,
                storeCode: store.code,
                orderCode: order.orderCode,
                orderCodeNorm: order.orderCodeNorm,
                orderNumberInt: order.orderNumberInt,
                orderKind: order.orderKind,
                manualOrderCode: order.manualOrderCode,
                originalOrderCode: order.originalOrderCode,
                orderMonth: order.orderMonth,
                orderDate: order.orderDate,
                customerName: order.customerName,
                customerEmail: order.customerEmail,
                phone: order.phone,
                countryCode: order.countryCode,
                stateCode: order.stateCode,
                address1: order.address1,
                address2: order.address2,
                city: order.city,
                zip: order.zip,
                createdBy: params.userId,
                items: {
                  create: order.items.map((item, idx) => ({
                    tenantId: params.tenantId,
                    lineIndex: idx,
                    factoryId: item.factoryId,
                    factoryCode: item.factoryCode,
                    status: item.status,
                    itemTitle: item.itemTitle,
                    parsedTitle: item.parsedTitle,
                    color: item.color,
                    size: item.size,
                    quantity: item.quantity,
                    frontDesignUrl: item.frontDesignUrl,
                    mockupFrontUrl: item.mockupFrontUrl,
                    personalizeText: item.personalizeText,
                    factoryNote: item.factoryNote,
                    updatedBy: params.userId,
                  })),
                },
              },
            });

            ordersCreated += 1;
            itemsCreated += order.items.length;
          }

          totalOrdersCreated += ordersCreated;
          totalItemsCreated += itemsCreated;
          totalSkipped += skippedDuplicates;

          results.push({
            storeCode: store.code,
            tabName,
            ordersParsed: parsedOrders.length,
            ordersCreated,
            itemsCreated,
            skippedDuplicates,
          });
        } catch (err) {
          results.push({
            storeCode: store.code,
            tabName,
            ordersParsed: 0,
            ordersCreated: 0,
            itemsCreated: 0,
            skippedDuplicates: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      await prisma.ffmSyncLog.create({
        data: {
          tenantId: params.tenantId,
          userId: params.userId,
          module: "LEGACY_IMPORT",
          storeCode: targetStoreCode ?? "ALL",
          level: results.some((r) => Boolean(r.error)) ? "WARN" : "INFO",
          resultCode: results.some((r) => Boolean(r.error)) ? "PARTIAL" : "SUCCESS",
          message: `Import ${orderMonth}: +${totalOrdersCreated} đơn (${totalItemsCreated} dòng), bỏ qua ${totalSkipped} đơn trùng.`,
          metaJson: results as unknown as object,
        },
      });

      return {
        orderMonth,
        totalOrdersCreated,
        totalItemsCreated,
        totalSkipped,
        results,
      };
    },
  );
}
