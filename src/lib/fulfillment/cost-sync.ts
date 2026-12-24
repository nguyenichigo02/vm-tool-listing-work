import { FfmIssueTag, FfmItemStatus, FfmOrderKind } from "@prisma/client";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { normalizeInkhubOrderCosts } from "@/lib/inkhub/costs";
import { fetchInkhubOrdersPage, fetchInkhubShopStats } from "@/lib/inkhub/orders-client";
import { ensureFulfillmentDefaults, getTenantSheetsContext } from "./bootstrap";
import { withFulfillmentLock } from "./lock";
import {
  extractOrderNumberInt,
  isColorMatch,
  normalizeOrderCode,
  normalizeSizeKey,
  normText,
  parseInkhubSkus,
  resolveFactory,
  toLosAngelesMonth,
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

const INKHUB_CANCELLED = new Set(["canceled", "cancelled", "refunded", "void", "rejected"]);
const NON_INKHUB_FACTORIES = new Set(["CKF", "MERCHIZE", "CJDROPSHIPPING"]);

/**
 * Returns true if an item is locked to a non-InkHub factory and must NOT be claimed
 * by a different InkHub printer.
 * - CKF and CJDROPSHIPPING are always locked.
 * - MERCHIZE is locked when the item is a Merchize specialty item (Ornament/Suncatcher/Mug),
 *   has a MANUAL cost, has tracking, or already has a positive cost.
 * - Uncosted, untracked MERCHIZE apparel items (e.g. `#TLL4766` Row 5 Sweatshirt routed to
 *   Mechanize/Merchize with `$ Thiếu!` while split order `28326160.4099` fulfills it via Printify)
 *   are NOT locked so InkHub split reconciliation can claim them cleanly.
 */
function isLockedNonInkhubFactoryItem(
  fi: {
    factoryCode: string | null;
    parsedTitle: string;
    totalCost?: unknown;
    costSource?: string | null;
    trackingNumber?: string | null;
  },
  inkFactoryCode: string | null | undefined,
): boolean {
  if (!fi.factoryCode) return false;
  if (inkFactoryCode && fi.factoryCode === inkFactoryCode) return false;
  if (!NON_INKHUB_FACTORIES.has(fi.factoryCode)) return false;
  if (fi.factoryCode !== "MERCHIZE") return true;
  if (isMerchizeSpecialtyItem(fi)) return true;
  if (fi.costSource === "MANUAL") return true;
  if (fi.trackingNumber) return true;
  const hasCost = fi.totalCost !== null && fi.totalCost !== undefined && Number(fi.totalCost) > 0;
  if (hasCost) return true;
  return false;
}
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
  let itemsWithPositiveCost = 0;
  for (const id of matchedIds) {
    const c = lineCostByItemId.get(id);
    if (c && c.total !== null && c.total > 0) {
      allocatedCents += Math.round(c.total * 100);
      itemsWithPositiveCost += 1;
    }
  }

  const needsFullOrderAllocation =
    lineCostByItemId.size === 0 ||
    itemsWithPositiveCost < matchedIds.length ||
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

const MERCHIZE_SPECIALTY_RE =
  /\b(mug|ornament|suncatcher|sun\s*catcher|blind\s*box|tumbler|blanket|pillow|coaster|keychain|ceramic|acrylic|glass\s*can|tote\s*bag|flag|doormat|plaque|magnet)\b/i;
const STANDARD_APPAREL_RE =
  /\b(hoodie|sweatshirt|t-?shirt|tee|long\s*sleeve|tank\s*top|crewneck|pullover|zip\s*hoodie|v-?neck|raglan)\b/i;
const MERCHIZE_BUNDLE_RE =
  /\b(christmas\s*duo|cozy\s*christmas\s*box|pilates\s*(?:box|pack|crew\s*pack)|crew\s*pack|mystery\s*box|duo\s*set|gift\s*(?:box|pack)|bundle\s*(?:box|pack))\b/i;

export function isMerchizeSpecialtyItem(item: { parsedTitle: string }): boolean {
  const title = item.parsedTitle || "";
  if (MERCHIZE_BUNDLE_RE.test(title)) return true;
  return MERCHIZE_SPECIALTY_RE.test(title) && !STANDARD_APPAREL_RE.test(title);
}

export function isStandardApparelItem(item: { parsedTitle: string }): boolean {
  const title = item.parsedTitle || "";
  if (MERCHIZE_BUNDLE_RE.test(title)) return false;
  return STANDARD_APPAREL_RE.test(title) && !MERCHIZE_SPECIALTY_RE.test(title);
}

/**
 * A manual/split order can ONLY fulfill a Shopify parent order that was placed
 * ON OR BEFORE the split order was created (allowing -1.5 days for timezone skew).
 * Prevents an older repeat-customer split order (e.g. Nov 25 `19831287.37774`) from
 * ever attaching to a future Shopify order (e.g. Dec 13 `#TM39588`).
 */
export function isSplitOrderDateCompatible(
  splitOrderDateMs: number,
  parentOrderDateMs: number,
  maxAfterDays = 21,
): boolean {
  if (!Number.isFinite(splitOrderDateMs) || !Number.isFinite(parentOrderDateMs)) return true;
  const deltaDays = (splitOrderDateMs - parentOrderDateMs) / (24 * 60 * 60 * 1000);
  return deltaDays >= -1.5 && deltaDays <= maxAfterDays;
}

export function buildMergedIntoTag(orderCode: string): string {
  const clean = orderCode.trim().replace(/^#/, "");
  return `Gộp vào: #${clean}`;
}

export function extractMergedIntoOrderNorm(note: string | null | undefined): string | null {
  if (!note) return null;
  const m = note.match(/Gộp vào:\s*#?([A-Za-z0-9._-]+)/i);
  return m ? normalizeOrderCode(m[1]) : null;
}

export function stripMergedIntoTag(note: string | null | undefined): string | null {
  if (!note) return null;
  const cleaned = note
    .replace(/(?:^|\s*\|\s*)Gộp vào:\s*#?[A-Za-z0-9._-]+(?=\s*\||$)/gi, "")
    .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
    .replace(/\s*\|\s*\|\s*/g, " | ")
    .trim();
  return cleaned || null;
}

export interface SiblingMergeOrderLike {
  id: string;
  storeCode: string;
  orderCode: string;
  orderCodeNorm: string;
  orderKind: FfmOrderKind;
  orderDate: Date;
  customerName: string;
  zip: string;
  phone: string | null;
  address1: string;
  items: Array<
    InkhubMatchableFfmItem & {
      factoryNote: string | null;
      trackingNumber: string | null;
    }
  >;
}

/**
 * When a NORMAL InkHub order (e.g. #TM39572) contains MORE items than its FFM order
 * because staff cancelled a sibling same-address order (#TM39575) on Printify and added
 * its item into #TM39572, match those leftover InkHub items onto the sibling order so
 * BOTH orders receive accurate factory, status, tracking, and combined cost (no double-counting).
 */
export function matchLeftoverInkhubItemsToSiblingOrders<O extends SiblingMergeOrderLike>(params: {
  mainOrder: O;
  inkRecipient: InkhubRecipientInfo;
  inkItems: JsonRecord[];
  usedInkIndices: Set<number>;
  siblingOrders: O[];
  inkFactoryCode: string | null;
}): Array<{ siblingOrder: O; item: O["items"][number]; inkIdx: number }> {
  const { mainOrder, inkRecipient, inkItems, usedInkIndices, siblingOrders, inkFactoryCode } =
    params;

  const leftoverIndices: number[] = [];
  for (let i = 0; i < inkItems.length; i++) {
    if (!usedInkIndices.has(i)) leftoverIndices.push(i);
  }
  if (leftoverIndices.length === 0) return [];

  const mainRecipient: InkhubRecipientInfo = {
    customerName: normText(mainOrder.customerName),
    zip5: normalizeZip5(mainOrder.zip || ""),
    phoneDigits: digitsOnly(mainOrder.phone ?? ""),
    address1: normText(mainOrder.address1),
  };

  const explicitSiblings: O[] = [];
  const autoSiblings: O[] = [];

  for (const sib of siblingOrders) {
    if (sib.id === mainOrder.id) continue;
    if (sib.storeCode !== mainOrder.storeCode) continue;
    if (sib.orderKind !== FfmOrderKind.NORMAL) continue;

    const isExplicitlyMerged = sib.items.some(
      (it) =>
        it.status !== FfmItemStatus.CANCELLED &&
        extractMergedIntoOrderNorm(it.factoryNote) === mainOrder.orderCodeNorm,
    );
    if (isExplicitlyMerged) {
      explicitSiblings.push(sib);
      continue;
    }

    const diffDays =
      Math.abs(sib.orderDate.getTime() - mainOrder.orderDate.getTime()) / (24 * 60 * 60 * 1000);
    if (diffDays > 7) continue;

    const sameRecipient =
      (inkRecipient.customerName && isSameRecipientForSplitOrder(inkRecipient, sib)) ||
      (mainRecipient.customerName && isSameRecipientForSplitOrder(mainRecipient, sib));
    if (sameRecipient) {
      autoSiblings.push(sib);
    }
  }

  if (explicitSiblings.length === 0 && autoSiblings.length === 0) return [];

  const matchedSiblingItemIds = new Set<string>();
  const matches: Array<{ siblingOrder: O; item: O["items"][number]; inkIdx: number }> = [];

  const isEligibleAutoItem = (fi: O["items"][number]): boolean => {
    if (matchedSiblingItemIds.has(fi.id)) return false;
    if (fi.status === FfmItemStatus.CANCELLED) return false;
    if (fi.costSource === "MANUAL") return false;
    if (
      fi.factoryCode &&
      inkFactoryCode &&
      fi.factoryCode !== inkFactoryCode &&
      NON_INKHUB_FACTORIES.has(fi.factoryCode)
    ) {
      return false;
    }
    const existingMerge = extractMergedIntoOrderNorm(fi.factoryNote);
    if (existingMerge && existingMerge !== mainOrder.orderCodeNorm) return false;
    if (
      fi.status === FfmItemStatus.NEW ||
      fi.status === FfmItemStatus.ROUTED ||
      fi.status === FfmItemStatus.PENDING ||
      fi.status === FfmItemStatus.HAS_ISSUE
    ) {
      return true;
    }
    const hasNoCost =
      fi.totalCost === null || fi.totalCost === undefined || Number(fi.totalCost) <= 0;
    return hasNoCost;
  };

  for (const inkIdx of leftoverIndices) {
    const inkIt = inkItems[inkIdx];
    const inkSkuRaw = asStr(inkIt.SKU ?? inkIt.sku);
    const inkSkuNorm = normText(inkSkuRaw);

    let found: { siblingOrder: O; item: O["items"][number] } | undefined;

    // Tier 1: Explicitly linked sibling orders (`Gộp vào: #<mainOrder>`)
    // Match exact SKU/Color+Size -> Color-only -> any open explicitly-tagged item
    const findInExplicit = (
      predicate: (fi: O["items"][number]) => boolean,
    ): { siblingOrder: O; item: O["items"][number] } | undefined => {
      for (const sib of explicitSiblings) {
        const hit = sib.items.find(
          (fi) =>
            !matchedSiblingItemIds.has(fi.id) &&
            fi.status !== FfmItemStatus.CANCELLED &&
            extractMergedIntoOrderNorm(fi.factoryNote) === mainOrder.orderCodeNorm &&
            predicate(fi),
        );
        if (hit) return { siblingOrder: sib, item: hit };
      }
      return undefined;
    };

    const inkColorForMatch = parseInkhubSkus(inkSkuRaw)[0]?.color || inkSkuRaw;
    found =
      findInExplicit((fi) => doesInkhubSkuMatchFfmItem(inkSkuRaw, fi)) ??
      (inkColorForMatch
        ? findInExplicit((fi) => Boolean(fi.color && isColorMatch(fi.color, inkColorForMatch)))
        : undefined) ??
      findInExplicit(() => true);

    // Tier 2: Auto-detected same-recipient sibling orders (require strict SKU / Color+Size match)
    if (!found) {
      for (const sib of autoSiblings) {
        const hit = sib.items.find(
          (fi) => isEligibleAutoItem(fi) && doesInkhubSkuMatchFfmItem(inkSkuRaw, fi),
        );
        if (hit) {
          found = { siblingOrder: sib, item: hit };
          break;
        }
      }
    }

    if (found) {
      matchedSiblingItemIds.add(found.item.id);
      matches.push({ siblingOrder: found.siblingOrder, item: found.item, inkIdx });
    }
  }

  return matches;
}

export function stripMerchizeOrderIdTags(note: string | null | undefined): string | null {
  if (!note) return null;
  const cleaned = note
    .replace(/(?:^|\s*\|\s*)Order ID:\s*[A-Z]{2}-\d{3,}-\d{3,}(?=\s*\||$)/gi, "")
    .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
    .replace(/\s*\|\s*\|\s*/g, " | ")
    .trim();
  return cleaned || null;
}

const MISSING_ITEM_SYNC_NOTE_RE =
  /(?:^|\s*\|\s*)Thiếu item trên InkHub \([^)]*\) — kiểm tra SKU\/Printify(?=\s*\||$)/g;

export function stripMissingItemSyncNote(note: string | null | undefined): string | null {
  if (!note) return null;
  const cleaned = note
    .replace(MISSING_ITEM_SYNC_NOTE_RE, "")
    .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
    .replace(/\s*\|\s*\|\s*/g, " | ")
    .trim();
  return cleaned || null;
}

/**
 * Deterministically picks the best FFM order for an InkHub order code.
 * Never allows a child RESHIP/MANUAL order's `originalOrderCode` to hijack the parent NORMAL order.
 */
export function selectBestFfmOrderForInkhub<
  T extends {
    id: string;
    storeCode: string;
    orderCodeNorm: string;
    manualOrderCode: string | null;
    orderKind: FfmOrderKind;
  },
>(params: {
  codeNorms: string[];
  mappedStore: string | null;
  ordersByOwnCode: Map<string, T[]>;
}): T | undefined {
  const { codeNorms, mappedStore, ordersByOwnCode } = params;
  for (const codeNorm of codeNorms) {
    const candidates = ordersByOwnCode.get(codeNorm) ?? [];
    if (candidates.length === 0) continue;

    const isDotOrMerchize = /^\d+\.\d+$/.test(codeNorm) || isMerchizeOrderCode(codeNorm);
    const ranked = [...candidates].sort((a, b) => {
      const aStore = mappedStore && a.storeCode === mappedStore ? 1 : 0;
      const bStore = mappedStore && b.storeCode === mappedStore ? 1 : 0;
      if (aStore !== bStore) return bStore - aStore;

      const aExact = a.orderCodeNorm === codeNorm ? 1 : 0;
      const bExact = b.orderCodeNorm === codeNorm ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;

      if (!isDotOrMerchize) {
        const aNormal = a.orderKind === FfmOrderKind.NORMAL ? 1 : 0;
        const bNormal = b.orderKind === FfmOrderKind.NORMAL ? 1 : 0;
        if (aNormal !== bNormal) return bNormal - aNormal;
      }
      return 0;
    });

    if (ranked[0]) return ranked[0];
  }
  return undefined;
}

export interface InkhubMatchableFfmItem {
  id: string;
  sku: string | null;
  color: string | null;
  size: string | null;
  parsedTitle: string;
  status: FfmItemStatus;
  factoryCode: string | null;
  costSource: string | null;
  totalCost?: unknown;
  trackingNumber?: string | null;
  imageUrl: string | null;
}

/**
 * Matches InkHub line items onto FFM items without ever cross-contaminating
 * non-InkHub factory lines (e.g. a Merchize 11oz Mug on a Beeful apparel order),
 * while still allowing InkHub to reclaim apparel items that were previously
 * mis-assigned by `MERCHIZE_API` and still supporting 3-to-1 replacement bundles.
 */
export function matchInkhubItemsToFfmItems<T extends InkhubMatchableFfmItem>(params: {
  inkItems: JsonRecord[];
  ffmItems: T[];
  inkFactoryCode: string | null;
}): {
  matchedIds: string[];
  reclaimedIds: Set<string>;
  inkIndexByItemId: Map<string, number>;
} {
  const { inkItems, ffmItems, inkFactoryCode } = params;
  const matchedIds: string[] = [];
  const matchedSet = new Set<string>();
  const reclaimedIds = new Set<string>();
  const inkIndexByItemId = new Map<string, number>();

  const isSameOrUnassignedFactory = (fi: T): boolean => {
    if (fi.status === FfmItemStatus.CANCELLED) return false;
    if (!fi.factoryCode) return true;
    if (inkFactoryCode && fi.factoryCode === inkFactoryCode) return true;
    return false;
  };

  const canReclaimMisassignedMerchize = (fi: T, inkSkuRaw: string): boolean => {
    if (fi.status === FfmItemStatus.CANCELLED) return false;
    if (!inkFactoryCode || inkFactoryCode === "MERCHIZE") return false;
    if (fi.factoryCode !== "MERCHIZE" || fi.costSource !== "MERCHIZE_API") return false;
    if (isMerchizeSpecialtyItem(fi)) return false;
    return doesInkhubSkuMatchFfmItem(inkSkuRaw, fi);
  };

  // Also allow an InkHub order to reclaim an uncosted item assigned to ANOTHER InkHub factory
  // (e.g. Printify with `$ Thiếu!` on #TM39041 Row 4 White/2XL, or uncosted ROUTED MERCHIZE
  // apparel on #MC7302 switched to Printify `In production` $40.18) when SKU or Color+Size matches
  // EXACTLY, BEFORE falling back to a wrong-size color-only match (White/S).
  // NEVER reclaim a non-MERCHIZE item explicitly set to ROUTED (e.g. staff manually switched #TM39399
  // from Beeful -> Printify due to an address issue while Beeful is not yet cancelled on InkHub).
  const canReclaimUncostedInkhubFactory = (fi: T, inkSkuRaw: string): boolean => {
    if (fi.status === FfmItemStatus.CANCELLED) return false;
    if (fi.status === FfmItemStatus.ROUTED && fi.factoryCode !== "MERCHIZE") return false;
    if (!inkFactoryCode || !fi.factoryCode || fi.factoryCode === inkFactoryCode) return false;
    if (isLockedNonInkhubFactoryItem(fi, inkFactoryCode)) return false;
    if (fi.costSource === "MANUAL") return false;
    const hasCost = fi.totalCost !== null && fi.totalCost !== undefined && Number(fi.totalCost) > 0;
    if (hasCost) return false;
    return doesInkhubSkuMatchFfmItem(inkSkuRaw, fi);
  };

  // Also allow an InkHub order to update an item whose Printer was switched directly on InkHub
  // (e.g. #TM39399 switched on InkHub from Beeful $14.30 -> Printify $27.10 while still untracked).
  // NEVER touches MANUAL costs, ROUTED items manually switched on Web, tracked items, or CKF/MERCHIZE.
  const canUpdateSwitchedInkhubPrinter = (fi: T, inkSkuRaw: string): boolean => {
    if (
      fi.status === FfmItemStatus.CANCELLED ||
      fi.status === FfmItemStatus.ROUTED ||
      fi.status === FfmItemStatus.TRACKING_UPDATED
    ) {
      return false;
    }
    if (fi.trackingNumber) return false;
    if (!inkFactoryCode || !fi.factoryCode || fi.factoryCode === inkFactoryCode) return false;
    if (NON_INKHUB_FACTORIES.has(fi.factoryCode)) return false;
    if (fi.costSource !== "INKHUB") return false;
    return doesInkhubSkuMatchFfmItem(inkSkuRaw, fi);
  };

  if (inkItems.length > 0 && ffmItems.length > 0) {
    for (let idx = 0; idx < inkItems.length; idx++) {
      const inkIt = inkItems[idx];
      const inkSkuRaw = asStr(inkIt.SKU ?? inkIt.sku);
      const inkSkuNorm = normText(inkSkuRaw);

      // 1. Exact SKU or Color+Size match on unassigned / same-factory item
      let match = ffmItems.find(
        (fi) =>
          !matchedSet.has(fi.id) &&
          isSameOrUnassignedFactory(fi) &&
          doesInkhubSkuMatchFfmItem(inkSkuRaw, fi),
      );

      // 2a. Exact SKU or Color+Size match on an uncosted item mis-routed to another InkHub factory
      if (!match) {
        match = ffmItems.find(
          (fi) => !matchedSet.has(fi.id) && canReclaimUncostedInkhubFactory(fi, inkSkuRaw),
        );
        if (match) {
          reclaimedIds.add(match.id);
        }
      }

      // 2b. Same InkHub order switched Printer on InkHub (e.g. Beeful -> Printify on #TM39399)
      if (!match) {
        match = ffmItems.find(
          (fi) => !matchedSet.has(fi.id) && canUpdateSwitchedInkhubPrinter(fi, inkSkuRaw),
        );
        if (match) {
          reclaimedIds.add(match.id);
        }
      }

      // 2c. Reclaim an apparel item that was previously hijacked by MERCHIZE_API
      if (!match) {
        match = ffmItems.find(
          (fi) => !matchedSet.has(fi.id) && canReclaimMisassignedMerchize(fi, inkSkuRaw),
        );
        if (match) {
          reclaimedIds.add(match.id);
        }
      }

      // 3. Color-only match on unassigned / same-factory item
      const inkColorForMatch = parseInkhubSkus(inkSkuRaw)[0]?.color || inkSkuRaw;
      if (!match && inkColorForMatch) {
        match = ffmItems.find(
          (fi) =>
            !matchedSet.has(fi.id) &&
            isSameOrUnassignedFactory(fi) &&
            Boolean(fi.color && isColorMatch(fi.color, inkColorForMatch)),
        );
      }

      // 4. Safe fallback (e.g. 19831287.38403 "Pay For Replacement Order" with no color/size)
      // Prefer non-specialty items first (InkHub fulfills apparel even when printer is Mechanize);
      // NEVER fall back onto a different factory (MERCHIZE / CKF / CJDROPSHIPPING) or non-Merchize specialty item.
      if (!match) {
        match =
          ffmItems.find(
            (fi) =>
              !matchedSet.has(fi.id) &&
              isSameOrUnassignedFactory(fi) &&
              !isMerchizeSpecialtyItem(fi),
          ) ??
          ffmItems.find(
            (fi) =>
              !matchedSet.has(fi.id) &&
              isSameOrUnassignedFactory(fi) &&
              !(inkFactoryCode && inkFactoryCode !== "MERCHIZE" && isMerchizeSpecialtyItem(fi)),
          );
      }

      if (match) {
        matchedSet.add(match.id);
        matchedIds.push(match.id);
        inkIndexByItemId.set(match.id, idx);
      }
    }
  } else {
    for (const fi of ffmItems) {
      if (!isSameOrUnassignedFactory(fi)) continue;
      if (inkFactoryCode && inkFactoryCode !== "MERCHIZE" && isMerchizeSpecialtyItem(fi)) {
        continue;
      }
      matchedSet.add(fi.id);
      matchedIds.push(fi.id);
    }
  }

  return { matchedIds, reclaimedIds, inkIndexByItemId };
}

/**
 * Selects which items on an order belong to a Merchize Direct API invoice.
 * Prevents Merchize invoices (e.g. RN-98636-48336 for 1 Mug on #TM38408) from
 * hijacking Beeful/Printify hoodies/sweatshirts on the same parent order, AND
 * handles multi-invoice Merchize orders (e.g. #TM38421 with Blind Box on RK-...
 * + 6 Ornaments/Suncatchers on RD-55686-33832).
 */
export function selectMerchizeTargetItems<
  T extends {
    id: string;
    parsedTitle: string;
    factoryCode: string | null;
    status: FfmItemStatus;
    totalCost?: unknown;
    costSource?: string | null;
    factoryNote?: string | null;
  },
>(params: {
  orderCodeNorm: string;
  allOrderItems: T[];
  candidateItems: T[];
  merchizeCode?: string;
}): T[] {
  const { orderCodeNorm, allOrderItems, candidateItems, merchizeCode } = params;
  const activeAll = allOrderItems.filter((it) => it.status !== FfmItemStatus.CANCELLED);
  // NEVER let Merchize Direct API touch items already fulfilled/owned via InkHub (e.g. Mechanize shirts on #TLL4667)
  const nonInkhubCandidates = candidateItems.filter((it) => it.costSource !== "INKHUB");
  const candidateIds = new Set(nonInkhubCandidates.map((it) => it.id));
  const cleanCode = merchizeCode ? merchizeCode.replace(/^#/, "").trim() : "";

  // Standalone Merchize order code (e.g. RR-42554-37886, RN-98636-48336):
  // include all non-conflicting candidate items on this order.
  if (isMerchizeOrderCode(orderCodeNorm)) {
    return nonInkhubCandidates.filter(
      (it) => it.factoryCode === null || it.factoryCode === "MERCHIZE",
    );
  }

  const hasCost = (it: T) =>
    it.totalCost !== null && it.totalCost !== undefined && Number(it.totalCost) > 0;
  const isLockedToAnotherMerchizeOrder = (it: T): boolean => {
    if (!cleanCode || !hasCost(it)) return false;
    const note = it.factoryNote ?? "";
    const otherCodes = note.match(/\b[A-Z]{2}-\d{3,}-\d{3,}\b/g) ?? [];
    if (otherCodes.length === 0) return false;
    return !otherCodes.some((c) => c.toUpperCase() === cleanCode.toUpperCase());
  };

  // 1. If the order already has explicit MERCHIZE items (excluding InkHub-costed Mechanize items),
  //    include those MERCHIZE items PLUS any unassigned (factoryCode === null) Merchize-specialty items
  //    while NEVER spilling over into unassigned standard apparel (Hoodie/Sweatshirt/T-Shirt),
  //    and excluding items already costed by a DIFFERENT Merchize order ID.
  const explicitMerchizeMap = new Map<string, T>();
  for (const it of activeAll) {
    if (it.factoryCode === "MERCHIZE" && candidateIds.has(it.id)) {
      explicitMerchizeMap.set(it.id, it);
    }
  }
  for (const it of nonInkhubCandidates) {
    if (it.factoryCode === "MERCHIZE") {
      explicitMerchizeMap.set(it.id, it);
    }
  }
  if (explicitMerchizeMap.size > 0) {
    const combinedMap = new Map<string, T>(explicitMerchizeMap);
    for (const it of nonInkhubCandidates) {
      if (it.factoryCode === null && isMerchizeSpecialtyItem(it)) {
        combinedMap.set(it.id, it);
      }
    }
    const combined = [...combinedMap.values()];
    const unlocked = combined.filter((it) => !isLockedToAnotherMerchizeOrder(it));
    return unlocked.length > 0 ? unlocked : combined;
  }

  // 2. Otherwise, only consider unassigned (factoryCode === null) candidate items.
  const unassigned = nonInkhubCandidates.filter((it) => it.factoryCode === null);
  if (unassigned.length <= 1) return unassigned;

  // 3. On mixed multi-item orders containing BOTH Merchize-specialty products (Mug/Ornament/Suncatcher)
  //    AND standard InkHub apparel (Hoodie/Sweatshirt/T-Shirt), only target the Merchize-specialty items
  //    so a Merchize Mug invoice never hijacks unassigned Beeful/Printify hoodies.
  const specialty = unassigned.filter((it) => isMerchizeSpecialtyItem(it));
  const apparel = unassigned.filter((it) => isStandardApparelItem(it));
  if (specialty.length > 0 && apparel.length > 0) {
    return specialty;
  }

  return unassigned;
}

export function isOpenSplitTargetItem(
  fi: {
    status: FfmItemStatus;
    factoryCode: string | null;
    totalCost: unknown;
    factoryNote: string | null;
  },
  targetFactoryCode?: string | null,
): boolean {
  if (fi.status === FfmItemStatus.CANCELLED) return false;
  if (
    fi.status === FfmItemStatus.NEW ||
    fi.status === FfmItemStatus.ROUTED ||
    fi.status === FfmItemStatus.PENDING ||
    fi.status === FfmItemStatus.HAS_ISSUE
  ) {
    return true;
  }
  // Also eligible when an item is missing cost (`$ Thiếu!`), has no other split Order ID tag,
  // and either has no factory yet OR is assigned to a non-conflicting InkHub factory
  // (e.g. Printify / FF Done / $ Thiếu! on #TM39041 or unassigned TRACKING_UPDATED on #TM38417).
  const hasNoCost =
    fi.totalCost === null || fi.totalCost === undefined || Number(fi.totalCost) <= 0;
  if (!hasNoCost) return false;
  const hasNoSplitTag = !fi.factoryNote || !/(?:Order ID|Đơn tách InkHub):/i.test(fi.factoryNote);
  if (!hasNoSplitTag) return false;
  if (!fi.factoryCode) return true;
  if (NON_INKHUB_FACTORIES.has(fi.factoryCode)) return false;
  if (targetFactoryCode && fi.factoryCode !== targetFactoryCode) return false;
  return true;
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

export interface InkhubAddressFields {
  customerName: string;
  customerEmail: string | null;
  phone: string | null;
  countryCode: string;
  stateCode: string | null;
  address1: string;
  address2: string | null;
  city: string;
  zip: string;
}

/**
 * Extracts shipping/recipient fields from an InkHub API v2 order payload.
 * InkHub v2 stores recipient info under top-level `raw.addressTo` (camelCase or snake_case),
 * while legacy/Printify payloads may use `address_to`, `shippingAddress`, `metadata.address_to`, etc.
 */
export function extractInkhubAddress(raw: JsonRecord): InkhubAddressFields {
  const meta = asRec(raw.metadata);
  const topAddrTo = asRec(raw.addressTo ?? raw.address_to);
  const ship = asRec(raw.shippingAddress ?? raw.shippingInfo ?? raw.shipping ?? raw.address);
  const metaAddrTo = asRec(meta.addressTo ?? meta.address_to);
  const cust = asRec(raw.customer);

  const sources = [topAddrTo, ship, metaAddrTo, cust];
  const pickStr = (...keys: string[]): string => {
    for (const src of sources) {
      for (const k of keys) {
        const val = asStr(src[k]);
        if (val) return val;
      }
    }
    for (const k of keys) {
      const val = asStr(raw[k]);
      if (val) return val;
    }
    return "";
  };

  const first = pickStr("firstName", "first_name");
  const last = pickStr("lastName", "last_name");
  const firstLast = [first, last].filter(Boolean).join(" ").trim();

  const directName =
    pickStr("fullName", "full_name", "recipientName", "customerName") ||
    asStr(topAddrTo.name ?? ship.name ?? metaAddrTo.name ?? cust.name);

  const customerName = directName || firstLast;
  const customerEmail = pickStr("email", "customerEmail", "customer_email") || null;
  const phone = pickStr("phone", "customerPhone", "customer_phone") || null;
  const countryCode =
    pickStr("countryCode", "country_code", "country").slice(0, 8).toUpperCase() || "US";
  const stateCode = pickStr("provinceCode", "province_code", "state", "region", "province") || null;
  const address1 = pickStr("address1", "address", "street");
  const address2 = pickStr("address2") || null;
  const city = pickStr("city");
  const zip = pickStr("zip", "zipCode", "zip_code", "postalCode", "postal_code");

  return {
    customerName,
    customerEmail,
    phone,
    countryCode,
    stateCode,
    address1,
    address2,
    city,
    zip,
  };
}

export function extractInkhubRecipient(raw: JsonRecord): InkhubRecipientInfo {
  const addr = extractInkhubAddress(raw);
  return {
    customerName: normText(addr.customerName),
    zip5: normalizeZip5(addr.zip),
    phoneDigits: digitsOnly(addr.phone ?? ""),
    address1: normText(addr.address1),
  };
}

function isSameNameOrMiddleInitial(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const ta = a.split(" ").filter(Boolean);
  const tb = b.split(" ").filter(Boolean);
  // Allow middle-name/initial difference (e.g. "judith a zeiss" vs "judith zeiss")
  // only when both have >= 2 tokens and exact same first AND last token.
  return (
    ta.length >= 2 && tb.length >= 2 && ta[0] === tb[0] && ta[ta.length - 1] === tb[tb.length - 1]
  );
}

export function isSameRecipientForSplitOrder(
  ink: InkhubRecipientInfo,
  ffm: { customerName: string; zip: string; phone: string | null; address1: string },
): boolean {
  const ffmName = normText(ffm.customerName);
  if (!ink.customerName || !isSameNameOrMiddleInitial(ink.customerName, ffmName)) {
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
  ffmItem: {
    sku: string | null;
    color: string | null;
    size: string | null;
    parsedTitle?: string | null;
  },
): boolean {
  const inkSku = normText(inkSkuRaw);
  if (!inkSku) return false;
  if (ffmItem.sku && normText(ffmItem.sku) === inkSku) return true;

  const parsed = parseInkhubSkus(inkSkuRaw)[0];
  if (!parsed) {
    return Boolean(ffmItem.color && isColorMatch(ffmItem.color, inkSkuRaw));
  }

  // Bella+Canvas 3200 is a 3/4 Sleeve Raglan / Baseball Tee — never match a regular T-shirt /
  // Sweatshirt / Hoodie unless the title actually mentions 3/4 sleeve / raglan / baseball / 3200.
  if (parsed.style === "3200" && ffmItem.parsedTitle) {
    const titleLower = ffmItem.parsedTitle.toLowerCase();
    const looksRaglan = /3\/4|three.?quarter|raglan|baseball|\b3200\b/.test(titleLower);
    const looksOtherGarment = /t-?shirt|tee\b|sweatshirt|hoodie|tank|blouse|long\s*sleeve/.test(
      titleLower,
    );
    if (!looksRaglan && looksOtherGarment) return false;
  }

  const ffmSize = normalizeSizeKey(ffmItem.size);
  const inkSize = normalizeSizeKey(parsed.size);
  const sizeMatches = !ffmSize || !inkSize || ffmSize === inkSize;

  if (ffmItem.color && parsed.color) {
    return isColorMatch(ffmItem.color, parsed.color) && sizeMatches;
  }
  if (ffmItem.color && isColorMatch(ffmItem.color, inkSkuRaw)) {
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

      // Map InkHub shopId -> FFM storeCode if aliases match (space-insensitive so
      // "The Lucky Lounge" matches "TheLuckyLounge" / "theluckylounge")
      const compactStoreKey = (raw: string): string => normText(raw).replace(/\s+/g, "");
      const resolveStoreCode = (shopLabel: string): string | null => {
        const nl = normText(shopLabel);
        const nlCompact = compactStoreKey(shopLabel);
        if (!nlCompact) return null;
        for (const cfg of storeConfigs) {
          if (compactStoreKey(cfg.code) === nlCompact || compactStoreKey(cfg.label) === nlCompact) {
            return cfg.code;
          }
          if (
            cfg.inkhubAliases.some((a) => {
              const na = normText(a);
              const naCompact = compactStoreKey(a);
              return (
                (na && nl.includes(na)) ||
                (naCompact && (nlCompact === naCompact || nlCompact.includes(naCompact)))
              );
            })
          ) {
            return cfg.code;
          }
        }
        return null;
      };

      const targetShops = shopStats.filter((s) => {
        if (!targetStore) return true;
        return resolveStoreCode(s.label) === targetStore;
      });

      const fromDate = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

      // Self-healing cleanup: standalone Merchize-code orders (e.g. RN-98636-48336)
      // can NEVER legitimately be fulfilled by InkHub. If an older sync wrongly attached
      // InkHub Beeful tracking/cost onto a Merchize-code order via `originalOrderCode`,
      // clear those corrupted InkHub fields so Merchize sync / merge can restore truth.
      const corruptedMerchizeOrders = await prisma.ffmOrder.findMany({
        where: {
          tenantId: params.tenantId,
          ...(targetStore ? { storeCode: targetStore } : {}),
          items: { some: { costSource: "INKHUB" } },
        },
        include: { items: true },
      });
      for (const ord of corruptedMerchizeOrders) {
        if (!isMerchizeOrderCode(ord.orderCodeNorm)) continue;
        for (const it of ord.items) {
          if (it.costSource !== "INKHUB") continue;
          const isInkhubMockup = Boolean(it.imageUrl && /grabink|beeful|inkhub/i.test(it.imageUrl));
          await prisma.ffmOrderItem.update({
            where: { id: it.id },
            data: {
              baseCost: null,
              shippingCost: null,
              totalCost: null,
              costSource: null,
              costUpdatedAt: null,
              trackingNumber: null,
              status:
                it.status === FfmItemStatus.TRACKING_UPDATED ? FfmItemStatus.FF_DONE : it.status,
              ...(isInkhubMockup ? { imageUrl: null } : {}),
              updatedBy: params.userId,
              version: { increment: 1 },
            },
          });
        }
      }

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

      // Index ONLY each order's OWN codes (orderCodeNorm + manualOrderCode).
      // NEVER index `originalOrderCode`, otherwise child RESHIP/MANUAL orders (e.g. RN-98636-48336
      // with originalOrderCode = TM38408) hijack the parent Shopify order's InkHub sync!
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
      }

      let inkhubOrdersRead = 0;
      let matchedOrders = 0;
      let itemsUpdated = 0;
      let costsUpdated = 0;
      let missingItemFlagged = 0;
      // Track items matched by main NORMAL orders in Pass 1 (with their main tracking)
      // so Pass 2 split orders (e.g. 19831287.38818 on #TM38944) never collide with
      // or overwrite an item already fulfilled by the main order when another open item exists.
      const pass1MainTrackingByItemId = new Map<string, string>();
      const activeInkhubFactoryKeys = new Set<string>();
      const cancelledInkhubOrders: Array<{
        mappedStore: string | null;
        codeNorms: string[];
        factoryCode: string;
        tracking: string;
      }> = [];
      const splitCandidates: Array<{
        mappedStore: string | null;
        primaryCode: string;
        statusRaw: string;
        isManualDotOrder: boolean;
        matchedExistingOrder: boolean;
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
            const codeNorms = extractInkhubOrderCodes(raw);
            if (codeNorms.length === 0) continue;

            if (INKHUB_CANCELLED.has(statusRaw)) {
              const cancelledFactory = resolveFactory(extractInkhubPrinter(raw), factories);
              if (cancelledFactory) {
                cancelledInkhubOrders.push({
                  mappedStore,
                  codeNorms,
                  factoryCode: cancelledFactory.code,
                  tracking: extractInkhubTracking(raw),
                });
              }
              continue;
            }

            const isManualDotOrder = codeNorms.some((c) => /^\d+\.\d+$/.test(c));

            const ffmOrder = selectBestFfmOrderForInkhub({
              codeNorms,
              mappedStore,
              ordersByOwnCode: ordersByNorm,
            });

            // Collect manual split orders (e.g. 19831287.38989, 19831287.39085) or unmatched InkHub orders
            // for Pass 2 split-order reconciliation (or auto-creation as standalone MANUAL order).
            if (!ffmOrder || ffmOrder.orderKind !== FfmOrderKind.NORMAL || isManualDotOrder) {
              splitCandidates.push({
                mappedStore,
                primaryCode: codeNorms[0],
                statusRaw,
                isManualDotOrder,
                matchedExistingOrder: Boolean(ffmOrder),
                raw,
              });
            }

            if (!ffmOrder) continue;

            // Self-heal previously auto-created MANUAL orders that had "Unknown" / "—" recipient
            // fields before `raw.addressTo` extraction was added.
            if (
              ffmOrder.orderKind === FfmOrderKind.MANUAL &&
              (ffmOrder.customerName === "Unknown" ||
                ffmOrder.zip === "—" ||
                ffmOrder.address1 === "—")
            ) {
              const healedAddr = extractInkhubAddress(raw);
              if (healedAddr.customerName || healedAddr.zip || healedAddr.address1) {
                await prisma.ffmOrder.update({
                  where: { id: ffmOrder.id },
                  data: {
                    ...(healedAddr.customerName && ffmOrder.customerName === "Unknown"
                      ? { customerName: healedAddr.customerName }
                      : {}),
                    ...(healedAddr.customerEmail && !ffmOrder.customerEmail
                      ? { customerEmail: healedAddr.customerEmail }
                      : {}),
                    ...(healedAddr.phone && !ffmOrder.phone ? { phone: healedAddr.phone } : {}),
                    ...(healedAddr.stateCode && !ffmOrder.stateCode
                      ? { stateCode: healedAddr.stateCode }
                      : {}),
                    ...(healedAddr.address1 && ffmOrder.address1 === "—"
                      ? { address1: healedAddr.address1 }
                      : {}),
                    ...(healedAddr.address2 && !ffmOrder.address2
                      ? { address2: healedAddr.address2 }
                      : {}),
                    ...(healedAddr.city && ffmOrder.city === "—" ? { city: healedAddr.city } : {}),
                    ...(healedAddr.zip && ffmOrder.zip === "—" ? { zip: healedAddr.zip } : {}),
                  },
                });
                if (healedAddr.customerName && ffmOrder.customerName === "Unknown") {
                  ffmOrder.customerName = healedAddr.customerName;
                }
                if (healedAddr.zip && ffmOrder.zip === "—") ffmOrder.zip = healedAddr.zip;
                if (healedAddr.address1 && ffmOrder.address1 === "—") {
                  ffmOrder.address1 = healedAddr.address1;
                }
              }
            }

            matchedOrders += 1;

            const printerRaw = extractInkhubPrinter(raw);
            const factory = resolveFactory(printerRaw, factories);
            if (factory) {
              activeInkhubFactoryKeys.add(`${ffmOrder.id}::${factory.code}`);
            }
            const tracking = extractInkhubTracking(raw);
            const isDone = isInkhubOrderFulfilledStatus(statusRaw) || Boolean(tracking);

            const normalizedCosts = normalizeInkhubOrderCosts(raw);
            const inkItems = Array.isArray(raw.items) ? (raw.items as JsonRecord[]) : [];
            const inkTotalQty = inkItems.reduce(
              (sum, it) => sum + Math.max(1, Number(it.quantity ?? 1) || 1),
              0,
            );

            // Match InkHub line items to FFM items safely (factory-aware + self-healing reclaim)
            const {
              matchedIds: matchedIdList,
              reclaimedIds,
              inkIndexByItemId,
            } = matchInkhubItemsToFfmItems({
              inkItems,
              ffmItems: ffmOrder.items,
              inkFactoryCode: factory?.code ?? null,
            });
            const matchedIds = new Set<string>(matchedIdList);
            const usedInkIndices = new Set<number>(inkIndexByItemId.values());

            // Auto-detect or resolve explicitly merged sibling NORMAL orders
            // (e.g. #TM39575 cancelled on Printify & its Hoodie added into #TM39572)
            const siblingMatches =
              ffmOrder.orderKind === FfmOrderKind.NORMAL &&
              !isManualDotOrder &&
              inkItems.length > usedInkIndices.size
                ? matchLeftoverInkhubItemsToSiblingOrders({
                    mainOrder: ffmOrder,
                    inkRecipient: extractInkhubRecipient(raw),
                    inkItems,
                    usedInkIndices,
                    siblingOrders: ffmOrders,
                    inkFactoryCode: factory?.code ?? null,
                  })
                : [];

            const lineCostByItemId = new Map<
              string,
              { base: number | null; ship: number | null; total: number | null }
            >();
            const mockupByItemId = new Map<string, string>();

            for (const itemId of matchedIdList) {
              const idx = inkIndexByItemId.get(itemId);
              if (idx === undefined) continue;
              const inkIt = inkItems[idx];
              const lineCost = normalizedCosts.lines[idx];
              const mockupUrl = extractInkhubItemMockup(inkIt);
              const ffmItem = ffmOrder.items.find((fi) => fi.id === itemId);
              if (mockupUrl && ffmItem && !ffmItem.imageUrl) {
                mockupByItemId.set(itemId, mockupUrl);
              }
              if (lineCost && lineCost.totalCents !== null) {
                lineCostByItemId.set(itemId, {
                  base: centsToDollars(lineCost.fulfillmentCents),
                  ship: centsToDollars(lineCost.shippingCents),
                  total: centsToDollars(lineCost.totalCents),
                });
              }
            }

            for (const sm of siblingMatches) {
              const inkIt = inkItems[sm.inkIdx];
              const lineCost = normalizedCosts.lines[sm.inkIdx];
              const mockupUrl = extractInkhubItemMockup(inkIt);
              if (mockupUrl && !sm.item.imageUrl) {
                mockupByItemId.set(sm.item.id, mockupUrl);
              }
              if (lineCost && lineCost.totalCents !== null) {
                lineCostByItemId.set(sm.item.id, {
                  base: centsToDollars(lineCost.fulfillmentCents),
                  ship: centsToDollars(lineCost.shippingCents),
                  total: centsToDollars(lineCost.totalCents),
                });
              }
            }

            // Snapshot pre-update MERCHIZE_API Order IDs on matched items BEFORE Pass 1 writes,
            // so we can self-heal any unfulfilled specialty items (e.g. 2 Ornaments on #TLL4667)
            // that were previously hijacked by an InkHub->Mechanize mirror invoice (`RP-84498-77269`),
            // regardless of minor cost differences (peak surcharge / tax) or InkHub printer name.
            const preUpdateMerchizeMirrorTags = new Set<string>();
            if (matchedIdList.length > 0 && matchedIdList.length < ffmOrder.items.length) {
              for (const fi of ffmOrder.items) {
                if (!matchedIds.has(fi.id)) continue;
                if (fi.costSource !== "MERCHIZE_API") continue;
                const tags = (fi.factoryNote ?? "").match(/\b[A-Z]{2}-\d{3,}-\d{3,}\b/g) ?? [];
                for (const rawTag of tags) {
                  preUpdateMerchizeMirrorTags.add(rawTag.toUpperCase());
                }
              }
            }

            // Always reconcile allocated item costs across ALL matched items (main + merged siblings)
            // against the full InkHub order total so combined orders never double-count or drop cost.
            const allMatchedIdList = [...matchedIdList, ...siblingMatches.map((sm) => sm.item.id)];
            reconcileInkhubLineCosts({
              matchedIds: allMatchedIdList,
              inkItemCount: inkItems.length,
              lineCostByItemId,
              orderTotalCents: normalizedCosts.totalCents,
              orderFulfillmentCents: normalizedCosts.fulfillmentCents,
              orderShippingCents: normalizedCosts.shippingCents,
            });

            for (const item of ffmOrder.items) {
              if (!matchedIds.has(item.id)) continue;
              if (item.status === FfmItemStatus.CANCELLED) continue;
              if (ffmOrder.orderKind === FfmOrderKind.NORMAL && !isManualDotOrder) {
                pass1MainTrackingByItemId.set(item.id, tracking);
              }

              const isReclaimed = reclaimedIds.has(item.id);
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
              const shouldUpdateFactory = Boolean(
                factory &&
                  (!item.factoryCode || (isReclaimed && item.factoryCode !== factory.code)),
              );
              const shouldUpdateStatus = nextStatus !== item.status;
              const shouldUpdateTracking = Boolean(tracking && !item.trackingNumber);
              const shouldUpdateImage = Boolean(mockupUrl && !item.imageUrl);
              const existingTotalNum = item.totalCost !== null ? Number(item.totalCost) : null;
              const shouldUpdateCost = Boolean(
                cost &&
                  cost.total !== null &&
                  cost.total > 0 &&
                  item.costSource !== "MANUAL" &&
                  (isReclaimed ||
                    item.costSource !== "INKHUB" ||
                    existingTotalNum === null ||
                    Math.abs(existingTotalNum - cost.total) >= 0.01),
              );
              // If InkHub matched this item while it still carries a split MERCHIZE_API mirror cost
              // (e.g. #TLL4667 shirt with $4.97 from RP-84498-77269) and InkHub has no billed cost yet,
              // still claim ownership (`costSource: "INKHUB"`) and clear the wrong split Merchize cost
              // so `syncMerchizeCostsFromApi` drops the mirror invoice instead of re-stamping all items.
              const shouldClaimFromMerchizeMirror = Boolean(
                !shouldUpdateCost &&
                  preUpdateMerchizeMirrorTags.size > 0 &&
                  item.costSource === "MERCHIZE_API",
              );
              let nextFactoryNote: string | null = item.factoryNote ?? null;
              if (isReclaimed || preUpdateMerchizeMirrorTags.size > 0) {
                nextFactoryNote = stripMerchizeOrderIdTags(nextFactoryNote);
              }
              nextFactoryNote = stripMissingItemSyncNote(nextFactoryNote);
              const shouldCleanNote = nextFactoryNote !== (item.factoryNote ?? null);
              const shouldClearMissingItem = item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC;

              if (
                !shouldUpdateFactory &&
                !shouldUpdateStatus &&
                !shouldUpdateTracking &&
                !shouldUpdateImage &&
                !shouldUpdateCost &&
                !shouldClaimFromMerchizeMirror &&
                !shouldCleanNote &&
                !shouldClearMissingItem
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
                    : shouldClaimFromMerchizeMirror
                      ? {
                          baseCost: null,
                          shippingCost: null,
                          totalCost: null,
                          costSource: "INKHUB",
                          costUpdatedAt: new Date(),
                        }
                      : {}),
                  ...(shouldCleanNote ? { factoryNote: nextFactoryNote } : {}),
                  ...(shouldClearMissingItem ? { issueTag: null } : {}),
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
              if (shouldUpdateCost && cost) {
                item.totalCost = cost.total as unknown as typeof item.totalCost;
                item.costSource = "INKHUB";
              } else if (shouldClaimFromMerchizeMirror) {
                item.totalCost = null;
                item.costSource = "INKHUB";
              }
              if (shouldCleanNote) item.factoryNote = nextFactoryNote;
              if (shouldClearMissingItem) item.issueTag = null;
            }

            // Self-heal unmatched items on this order that were previously hijacked by an
            // InkHub->Mechanize mirror invoice (e.g. #TLL4667's 2 unfulfilled Ornaments stamped
            // with `RP-84498-77269` + `$4.96` from the 1 Mechanize T-shirt's `$14.89`).
            if (preUpdateMerchizeMirrorTags.size > 0) {
              for (const item of ffmOrder.items) {
                if (matchedIds.has(item.id)) continue;
                if (item.costSource !== "MERCHIZE_API" || item.trackingNumber) continue;
                if (
                  item.status === FfmItemStatus.CANCELLED ||
                  item.status === FfmItemStatus.TRACKING_UPDATED
                ) {
                  continue;
                }
                const noteTags =
                  (item.factoryNote ?? "").match(/\b[A-Z]{2}-\d{3,}-\d{3,}\b/g) ?? [];
                const isHijackedByMirror = noteTags.some((t) =>
                  preUpdateMerchizeMirrorTags.has(t.toUpperCase()),
                );
                if (!isHijackedByMirror) continue;

                const cleanedNote = stripMerchizeOrderIdTags(item.factoryNote);
                await prisma.ffmOrderItem.update({
                  where: { id: item.id },
                  data: {
                    factoryId: null,
                    factoryCode: null,
                    status: FfmItemStatus.NEW,
                    baseCost: null,
                    shippingCost: null,
                    totalCost: null,
                    costSource: null,
                    costUpdatedAt: null,
                    factoryNote: cleanedNote,
                    updatedBy: params.userId,
                    version: { increment: 1 },
                  },
                });
                item.factoryId = null;
                item.factoryCode = null;
                item.status = FfmItemStatus.NEW;
                item.totalCost = null;
                item.costSource = null;
                item.factoryNote = cleanedNote;
                itemsUpdated += 1;
              }
            }

            // Persist updates for any sibling order items merged into this InkHub order
            // (e.g. #TM39575's Hoodie fulfilled inside #TM39572)
            if (siblingMatches.length > 0) {
              const mergedTag = buildMergedIntoTag(ffmOrder.orderCode);
              for (const { item } of siblingMatches) {
                if (item.status === FfmItemStatus.CANCELLED) continue;
                pass1MainTrackingByItemId.set(item.id, tracking);

                const nextStatus =
                  tracking || item.trackingNumber || item.status === FfmItemStatus.TRACKING_UPDATED
                    ? FfmItemStatus.TRACKING_UPDATED
                    : isDone
                      ? FfmItemStatus.FF_DONE
                      : factory && item.status === FfmItemStatus.NEW
                        ? FfmItemStatus.ROUTED
                        : item.status;

                const cost = lineCostByItemId.get(item.id);
                const mockupUrl = mockupByItemId.get(item.id);
                const shouldUpdateFactory = Boolean(
                  factory && (!item.factoryCode || item.factoryCode !== factory.code),
                );
                const shouldUpdateStatus = nextStatus !== item.status;
                const shouldUpdateTracking = Boolean(tracking && tracking !== item.trackingNumber);
                const shouldUpdateImage = Boolean(mockupUrl && !item.imageUrl);
                const existingTotalNum = item.totalCost !== null ? Number(item.totalCost) : null;
                const shouldUpdateCost = Boolean(
                  cost &&
                    cost.total !== null &&
                    cost.total > 0 &&
                    item.costSource !== "MANUAL" &&
                    (item.costSource !== "INKHUB" ||
                      existingTotalNum === null ||
                      Math.abs(existingTotalNum - cost.total) >= 0.01),
                );

                const cleanedNote = stripMissingItemSyncNote(item.factoryNote);
                const nextNote =
                  cleanedNote && extractMergedIntoOrderNorm(cleanedNote) === ffmOrder.orderCodeNorm
                    ? cleanedNote
                    : cleanedNote
                      ? `${mergedTag} | ${stripMergedIntoTag(cleanedNote) ?? ""}`.replace(
                          /\s*\|\s*$/,
                          "",
                        )
                      : mergedTag;
                const shouldUpdateNote = nextNote !== (item.factoryNote ?? null);
                const shouldClearIssue = item.issueTag !== null;

                if (
                  !shouldUpdateFactory &&
                  !shouldUpdateStatus &&
                  !shouldUpdateTracking &&
                  !shouldUpdateImage &&
                  !shouldUpdateCost &&
                  !shouldUpdateNote &&
                  !shouldClearIssue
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
                    ...(shouldUpdateNote ? { factoryNote: nextNote } : {}),
                    ...(shouldClearIssue ? { issueTag: null } : {}),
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
                if (shouldUpdateNote) item.factoryNote = nextNote;
                if (shouldClearIssue) item.issueTag = null;
              }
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
              const cleanedNote = stripMissingItemSyncNote(item.factoryNote);
              const hasStaleMissingNote = cleanedNote !== (item.factoryNote ?? null);
              if (
                (item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC || hasStaleMissingNote) &&
                isItemOutsideMainInkhubOrder(item)
              ) {
                await prisma.ffmOrderItem.update({
                  where: { id: item.id },
                  data: {
                    ...(item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC ? { issueTag: null } : {}),
                    factoryNote: cleanedNote,
                    updatedBy: params.userId,
                    version: { increment: 1 },
                  },
                });
                if (item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC) item.issueTag = null;
                item.factoryNote = cleanedNote;
                itemsUpdated += 1;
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
                const notePrefix = `Thiếu item trên InkHub (${inkTotalQty}/${expectedInkhubQty}) — kiểm tra SKU/Printify`;
                const baseNote = stripMissingItemSyncNote(item.factoryNote);
                const nextMissingNote = baseNote ? `${notePrefix} | ${baseNote}` : notePrefix;
                if (
                  item.issueTag !== FfmIssueTag.MISSING_ITEM_SYNC ||
                  item.factoryNote !== nextMissingNote
                ) {
                  await prisma.ffmOrderItem.update({
                    where: { id: item.id },
                    data: {
                      issueTag: FfmIssueTag.MISSING_ITEM_SYNC,
                      factoryNote: nextMissingNote,
                      updatedBy: params.userId,
                      version: { increment: 1 },
                    },
                  });
                  if (item.issueTag !== FfmIssueTag.MISSING_ITEM_SYNC) {
                    missingItemFlagged += 1;
                  }
                  item.issueTag = FfmIssueTag.MISSING_ITEM_SYNC;
                  item.factoryNote = nextMissingNote;
                }
              }
            } else if (inkTotalQty > 0 && inkTotalQty >= expectedInkhubQty) {
              // InkHub now has all expected items (even if status is still `New` with no printer/cost):
              // clear any stale MISSING_ITEM_SYNC tag and note on every item of this order.
              for (const item of ffmOrder.items) {
                const cleanedNote = stripMissingItemSyncNote(item.factoryNote);
                const hasStaleMissingNote = cleanedNote !== (item.factoryNote ?? null);
                if (item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC || hasStaleMissingNote) {
                  await prisma.ffmOrderItem.update({
                    where: { id: item.id },
                    data: {
                      ...(item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC
                        ? { issueTag: null }
                        : {}),
                      factoryNote: cleanedNote,
                      updatedBy: params.userId,
                      version: { increment: 1 },
                    },
                  });
                  if (item.issueTag === FfmIssueTag.MISSING_ITEM_SYNC) item.issueTag = null;
                  item.factoryNote = cleanedNote;
                  itemsUpdated += 1;
                }
              }
            }
          }
        }
      }

      // Pass 1b: Reconcile cancelled/refunded InkHub orders (e.g. Beeful cancelled #TM39399
      // due to address issue, OR Beeful cancelled #TM39317 AFTER printing a tracking label
      // `9200190384072911939401` and before replacement `19831287.39087` was created).
      // Clears items whose tracking is empty OR matches the cancelled InkHub order's own tracking,
      // and have NO active replacement InkHub order for the same factory in Pass 1.
      for (const cancelled of cancelledInkhubOrders) {
        const ffmOrder = selectBestFfmOrderForInkhub({
          codeNorms: cancelled.codeNorms,
          mappedStore: cancelled.mappedStore,
          ordersByOwnCode: ordersByNorm,
        });
        if (!ffmOrder) continue;
        if (activeInkhubFactoryKeys.has(`${ffmOrder.id}::${cancelled.factoryCode}`)) continue;

        const isManualOrder = ffmOrder.orderKind === FfmOrderKind.MANUAL;
        for (const item of ffmOrder.items) {
          if (item.factoryCode !== cancelled.factoryCode) continue;
          if (item.costSource === "MANUAL") continue;
          if (
            item.costSource !== "INKHUB" &&
            item.totalCost !== null &&
            Number(item.totalCost) > 0
          ) {
            continue;
          }
          if (item.status === FfmItemStatus.CANCELLED) continue;

          // If the item already carries a DIFFERENT tracking number (from a separate active
          // replacement order), leave it untouched; only clear when untracked OR carrying the
          // cancelled InkHub order's own tracking number.
          const itemTrackNorm = (item.trackingNumber ?? "").trim().toUpperCase();
          const cancelledTrackNorm = cancelled.tracking.trim().toUpperCase();
          if (itemTrackNorm && (!cancelledTrackNorm || itemTrackNorm !== cancelledTrackNorm)) {
            continue;
          }

          if (isManualOrder) {
            await prisma.ffmOrderItem.update({
              where: { id: item.id },
              data: {
                status: FfmItemStatus.CANCELLED,
                trackingNumber: null,
                baseCost: null,
                shippingCost: null,
                totalCost: null,
                costSource: null,
                costUpdatedAt: null,
                updatedBy: params.userId,
                version: { increment: 1 },
              },
            });
            item.status = FfmItemStatus.CANCELLED;
            item.trackingNumber = null;
            item.totalCost = null;
            item.costSource = null;
            itemsUpdated += 1;
          } else {
            await prisma.ffmOrderItem.update({
              where: { id: item.id },
              data: {
                factoryId: null,
                factoryCode: null,
                status: FfmItemStatus.NEW,
                trackingNumber: null,
                baseCost: null,
                shippingCost: null,
                totalCost: null,
                costSource: null,
                costUpdatedAt: null,
                updatedBy: params.userId,
                version: { increment: 1 },
              },
            });
            item.factoryId = null;
            item.factoryCode = null;
            item.status = FfmItemStatus.NEW;
            item.trackingNumber = null;
            item.totalCost = null;
            item.costSource = null;
            itemsUpdated += 1;
          }
        }
      }

      // Pass 2: Reconcile split/manual InkHub orders (e.g. 19831287.38989, 19831287.38382)
      // onto open or unassigned-without-cost items of their parent Shopify NORMAL order
      // using strict store + recipient name + zip/phone/address + SKU/color/size matching.
      const normalOrdersWithOpenItems = ffmOrders.filter(
        (o) =>
          o.orderKind === FfmOrderKind.NORMAL &&
          o.items.some(
            (it) =>
              isOpenSplitTargetItem(it) ||
              Boolean(it.factoryNote && /(?:Order ID|Đơn tách InkHub):/i.test(it.factoryNote)),
          ),
      );

      const storeConfigByCode = new Map(storeConfigs.map((cfg) => [cfg.code, cfg]));
      const createdManualCodes = new Set<string>();

      for (const cand of splitCandidates) {
        const splitNoteTag = `Order ID: ${cand.primaryCode}`;
        let matchedToParent = false;
        let wasExplicitlyTaggedParent = false;

        const printerRaw = extractInkhubPrinter(cand.raw);
        const factory = resolveFactory(printerRaw, factories);
        const tracking = extractInkhubTracking(cand.raw);
        const isDone = isInkhubOrderFulfilledStatus(cand.statusRaw) || Boolean(tracking);
        const normalizedCosts = normalizeInkhubOrderCosts(cand.raw);
        const inkItems = Array.isArray(cand.raw.items) ? (cand.raw.items as JsonRecord[]) : [];
        const inkCreatedRaw = asStr(
          cand.raw.printifyCreated ?? cand.raw.createdAt ?? cand.raw.updatedAt,
        );
        const inkDateMs = inkCreatedRaw ? new Date(inkCreatedRaw).getTime() : Number.NaN;

        // 1. Direct match if parent item(s) were already merged with this exact split Order ID
        //    Self-heal impossible time-travel merges (e.g. Nov 25 `19831287.37774` stamped onto Dec 13 `#TM39588`).
        const taggedParents =
          normalOrdersWithOpenItems.length > 0
            ? normalOrdersWithOpenItems.filter((o) =>
                o.items.some((it) => Boolean(it.factoryNote?.includes(splitNoteTag))),
              )
            : [];
        let parentOrder = taggedParents.length === 1 ? taggedParents[0] : undefined;
        let multiParentCandidates: typeof normalOrdersWithOpenItems =
          taggedParents.length >= 2 ? taggedParents : [];

        if (
          parentOrder &&
          Number.isFinite(inkDateMs) &&
          (inkDateMs - parentOrder.orderDate.getTime()) / (24 * 60 * 60 * 1000) < -1.5
        ) {
          const escapedTag = splitNoteTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          for (const badItem of parentOrder.items) {
            if (!badItem.factoryNote?.includes(splitNoteTag)) continue;
            if (badItem.costSource === "MANUAL") continue;
            const cleanedNote = (badItem.factoryNote ?? "")
              .replace(new RegExp(`(?:^|\\s*\\|\\s*)${escapedTag}(?=\\s*\\||$)`, "g"), "")
              .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
              .replace(/\s*\|\s*\|\s*/g, " | ")
              .trim();
            await prisma.ffmOrderItem.update({
              where: { id: badItem.id },
              data: {
                factoryId: null,
                factoryCode: null,
                status: FfmItemStatus.NEW,
                trackingNumber: null,
                baseCost: null,
                shippingCost: null,
                totalCost: null,
                costSource: null,
                costUpdatedAt: null,
                factoryNote: cleanedNote || null,
                updatedBy: params.userId,
                version: { increment: 1 },
              },
            });
            badItem.factoryId = null;
            badItem.factoryCode = null;
            badItem.status = FfmItemStatus.NEW;
            badItem.trackingNumber = null;
            badItem.totalCost = null;
            badItem.costSource = null;
            badItem.factoryNote = cleanedNote || null;
            itemsUpdated += 1;
          }
          parentOrder = undefined;
        } else if (parentOrder) {
          // Self-heal previous wrong item-level merges (e.g. `19831287.39489` with
          // `3200-WHITE/ NAVY-XL` wrongly stamped onto `#TM39856` `Heather Navy / XL` T-shirt
          // when an older loose color match paired two-tone `WHITE/ NAVY` with `Heather Navy`).
          if (inkItems.length > 0) {
            const escapedTag = splitNoteTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            for (const badItem of parentOrder.items) {
              if (!badItem.factoryNote?.includes(splitNoteTag)) continue;
              if (badItem.costSource === "MANUAL") continue;
              const isPlaceholder =
                /pay for replacement|replacement order|invoice|custom order/i.test(
                  badItem.parsedTitle,
                ) ||
                (!badItem.color && !badItem.size && !badItem.sku);
              if (isPlaceholder) continue;

              const matchesAnyInkItem = inkItems.some((inkIt) => {
                const sku = asStr(inkIt.SKU ?? inkIt.sku);
                if (!sku) return true;
                if (doesInkhubSkuMatchFfmItem(sku, badItem)) return true;
                // Allow same-color size swaps (e.g. S -> 2XL) only when color actually matches
                const parsedColor = parseInkhubSkus(sku)[0]?.color || "";
                if (badItem.color && parsedColor && isColorMatch(badItem.color, parsedColor)) {
                  return true;
                }
                return false;
              });

              if (!matchesAnyInkItem) {
                const cleanedNote = (badItem.factoryNote ?? "")
                  .replace(new RegExp(`(?:^|\\s*\\|\\s*)${escapedTag}(?=\\s*\\||$)`, "g"), "")
                  .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
                  .replace(/\s*\|\s*\|\s*/g, " | ")
                  .trim();
                await prisma.ffmOrderItem.update({
                  where: { id: badItem.id },
                  data: {
                    factoryId: null,
                    factoryCode: null,
                    status: FfmItemStatus.NEW,
                    trackingNumber: null,
                    baseCost: null,
                    shippingCost: null,
                    totalCost: null,
                    costSource: null,
                    costUpdatedAt: null,
                    factoryNote: cleanedNote || null,
                    updatedBy: params.userId,
                    version: { increment: 1 },
                  },
                });
                badItem.factoryId = null;
                badItem.factoryCode = null;
                badItem.status = FfmItemStatus.NEW;
                badItem.trackingNumber = null;
                badItem.totalCost = null;
                badItem.costSource = null;
                badItem.factoryNote = cleanedNote || null;
                itemsUpdated += 1;
              }
            }
          }

          if (parentOrder.items.some((it) => Boolean(it.factoryNote?.includes(splitNoteTag)))) {
            wasExplicitlyTaggedParent = true;
          } else {
            parentOrder = undefined;
          }
        }

        // 2. Otherwise match by store + recipient name + zip/phone/address + STRICT time direction,
        //    ranking candidates so repeat customers with multiple orders match the exact right parent.
        if (
          !parentOrder &&
          multiParentCandidates.length === 0 &&
          normalOrdersWithOpenItems.length > 0
        ) {
          const recipient = extractInkhubRecipient(cand.raw);
          if (recipient.customerName) {
            const matchingParents = normalOrdersWithOpenItems.filter((o) => {
              if (cand.mappedStore && o.storeCode !== cand.mappedStore) return false;
              if (!isSameRecipientForSplitOrder(recipient, o)) return false;
              if (!isSplitOrderDateCompatible(inkDateMs, o.orderDate.getTime(), 21)) return false;
              return o.items.some((it) => isOpenSplitTargetItem(it, factory?.code));
            });

            if (matchingParents.length === 1) {
              parentOrder = matchingParents[0];
            } else if (matchingParents.length > 1) {
              multiParentCandidates = matchingParents;
              const scoreParent = (o: (typeof matchingParents)[number]): number => {
                let score = 0;
                const openIts = o.items.filter(
                  (it) =>
                    !pass1MainTrackingByItemId.has(it.id) &&
                    isOpenSplitTargetItem(it, factory?.code),
                );
                for (const inkIt of inkItems) {
                  const sku = asStr(inkIt.SKU ?? inkIt.sku);
                  if (openIts.some((fi) => doesInkhubSkuMatchFfmItem(sku, fi))) {
                    score += 100;
                  }
                }
                if (openIts.some((fi) => fi.issueTag === FfmIssueTag.MISSING_ITEM_SYNC)) {
                  score += 20;
                }
                if (openIts.length === inkItems.length) {
                  score += 10;
                }
                return score;
              };
              matchingParents.sort((a, b) => {
                const diff = scoreParent(b) - scoreParent(a);
                if (diff !== 0) return diff;
                if (Number.isFinite(inkDateMs)) {
                  return (
                    Math.abs(inkDateMs - a.orderDate.getTime()) -
                    Math.abs(inkDateMs - b.orderDate.getTime())
                  );
                }
                return b.orderDate.getTime() - a.orderDate.getTime();
              });
              parentOrder = matchingParents[0];
            }
          }
        }

        // Self-heal previously squashed 1-line placeholder replacement orders (e.g. `#TM39370`
        // "Pay For Replacement Order" tagged `Order ID: 19831287.39305` when `19831287.39305` has 3
        // real items on InkHub): convert the placeholder line to `$0` (`MERGED_PLACEHOLDER`) and
        // re-create `19831287.39305` folded into `#TM39370` (`Gộp vào: #TM39370`) so all 3 real
        // items appear inside `#TM39370` with individual costs and zero double-counting.
        let foldCreatedManualIntoOrderCode: string | null = null;
        if (
          parentOrder &&
          wasExplicitlyTaggedParent &&
          cand.isManualDotOrder &&
          inkItems.length > 1 &&
          parentOrder.items.length === 1
        ) {
          const soleItem = parentOrder.items[0];
          const isPlaceholder =
            /pay for replacement|replacement order|invoice|custom order/i.test(
              soleItem.parsedTitle,
            ) ||
            (!soleItem.color && !soleItem.size && !soleItem.sku);
          if (isPlaceholder) {
            const placeholderStatus = tracking
              ? FfmItemStatus.TRACKING_UPDATED
              : isDone
                ? FfmItemStatus.FF_DONE
                : factory
                  ? FfmItemStatus.ROUTED
                  : soleItem.status;
            const placeholderNote = `Đã gộp chi tiết từ ${cand.primaryCode}`;
            await prisma.ffmOrderItem.update({
              where: { id: soleItem.id },
              data: {
                ...(factory ? { factoryId: factory.id, factoryCode: factory.code } : {}),
                status: placeholderStatus,
                ...(tracking && !soleItem.trackingNumber ? { trackingNumber: tracking } : {}),
                baseCost: 0,
                shippingCost: 0,
                totalCost: 0,
                costSource: "MERGED_PLACEHOLDER",
                costUpdatedAt: new Date(),
                factoryNote: placeholderNote,
                issueTag: null,
                updatedBy: params.userId,
                version: { increment: 1 },
              },
            });
            soleItem.status = placeholderStatus;
            soleItem.totalCost = 0 as unknown as typeof soleItem.totalCost;
            soleItem.costSource = "MERGED_PLACEHOLDER";
            soleItem.factoryNote = placeholderNote;
            foldCreatedManualIntoOrderCode = parentOrder.orderCode;
            parentOrder = undefined;
            itemsUpdated += 1;
          }
        }

        if (parentOrder && inkItems.length > 0) {
          const matchedParentItemIds = new Set<string>();
          const splitCostByItemId = new Map<
            string,
            { base: number | null; ship: number | null; total: number | null }
          >();
          const splitMockupByItemId = new Map<string, string>();

          const openItemsOnParent = parentOrder.items.filter(
            (fi) =>
              isOpenSplitTargetItem(fi) &&
              !pass1MainTrackingByItemId.has(fi.id) &&
              !isLockedNonInkhubFactoryItem(fi, factory?.code),
          );

          // If a previous sync wrongly tagged `Order ID: <split>` onto an item that Pass 1
          // JUST matched to the main order (e.g. #TM38944 Row 5) while an open item (Row 6)
          // is still waiting, relocate the split order to the open item and clean the stale tag!
          const staleTaggedItemsToClean: Array<(typeof parentOrder.items)[number]> = [];

          for (let idx = 0; idx < inkItems.length; idx++) {
            const inkIt = inkItems[idx];
            const inkSkuRaw = asStr(inkIt.SKU ?? inkIt.sku);
            const inkSkuNorm = normText(inkSkuRaw);
            const lineCost = normalizedCosts.lines[idx];
            const mockupUrl = extractInkhubItemMockup(inkIt);

            const eligibleOpen = (fi: (typeof parentOrder.items)[number]) => {
              if (matchedParentItemIds.has(fi.id)) return false;
              if (pass1MainTrackingByItemId.has(fi.id)) return false;
              if (!isOpenSplitTargetItem(fi, factory?.code)) return false;
              if (isLockedNonInkhubFactoryItem(fi, factory?.code)) return false;
              return true;
            };

            // Also allow Pass 2 to reclaim an item that was NOT matched by Pass 1 in this run
            // (e.g. #TM39041 Row 3 White/S wrongly given Beeful in an older sync, or #TLL4766 Row 5
            // uncosted Sweatshirt routed to Mechanize/Merchize) when the split order has an EXACT
            // SKU / Color+Size match and the item is not locked to a non-InkHub factory or manual cost.
            const canReclaimUnmatchedByPass1 = (fi: (typeof parentOrder.items)[number]) => {
              if (matchedParentItemIds.has(fi.id)) return false;
              if (pass1MainTrackingByItemId.has(fi.id)) return false;
              if (fi.status === FfmItemStatus.CANCELLED) return false;
              if (fi.costSource === "MANUAL") return false;
              if (isLockedNonInkhubFactoryItem(fi, factory?.code)) return false;
              if (
                fi.factoryNote &&
                /(?:Order ID|Đơn tách InkHub):/i.test(fi.factoryNote) &&
                !fi.factoryNote.includes(splitNoteTag)
              ) {
                return false;
              }
              return doesInkhubSkuMatchFfmItem(inkSkuRaw, fi);
            };

            // 1. Existing tag on an item NOT claimed by Pass 1 main order
            let openMatch = parentOrder.items.find(
              (fi) =>
                !matchedParentItemIds.has(fi.id) &&
                !pass1MainTrackingByItemId.has(fi.id) &&
                fi.status !== FfmItemStatus.CANCELLED &&
                Boolean(fi.factoryNote?.includes(splitNoteTag)),
            );

            // 2a. Exact SKU or Color + Size match on an open item
            if (!openMatch) {
              openMatch = parentOrder.items.find(
                (fi) => eligibleOpen(fi) && doesInkhubSkuMatchFfmItem(inkSkuRaw, fi),
              );
            }

            // 2b. Exact SKU or Color + Size match reclaiming a stale Pass-1-unmatched InkHub item
            if (!openMatch) {
              openMatch = parentOrder.items.find((fi) => canReclaimUnmatchedByPass1(fi));
            }

            // 3. Color-only match on an open item (handles customer size change on split order, e.g. S -> 2XL)
            const parsedInkColor = parseInkhubSkus(inkSkuRaw)[0]?.color || "";
            const colorQueryForMatch = parsedInkColor || inkSkuRaw;
            if (!openMatch && colorQueryForMatch) {
              openMatch = parentOrder.items.find(
                (fi) =>
                  eligibleOpen(fi) && Boolean(fi.color && isColorMatch(fi.color, colorQueryForMatch)),
              );
            }

            // 4. Single-open-item fallback when the remaining open count matches the split order item count
            //    NEVER blindly merge an InkHub item with an explicit color onto a differently-colored item.
            if (!openMatch && openItemsOnParent.length === inkItems.length) {
              openMatch = parentOrder.items.find((fi) => {
                if (!eligibleOpen(fi)) return false;
                if (fi.color && parsedInkColor && !isColorMatch(fi.color, parsedInkColor)) {
                  return false;
                }
                return true;
              });
            }

            // 5. Last resort: existing tag even if also in Pass 1 (only when NO open items remain)
            if (!openMatch && openItemsOnParent.length === 0) {
              openMatch = parentOrder.items.find(
                (fi) =>
                  !matchedParentItemIds.has(fi.id) &&
                  fi.status !== FfmItemStatus.CANCELLED &&
                  Boolean(fi.factoryNote?.includes(splitNoteTag)),
              );
            }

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

          // Clean any stale `Order ID: <cand.primaryCode>` tag from Pass-1-matched items when
          // Pass 2 successfully relocated this split order onto the real open item(s).
          if (matchedParentItemIds.size > 0) {
            for (const fi of parentOrder.items) {
              if (
                !matchedParentItemIds.has(fi.id) &&
                pass1MainTrackingByItemId.has(fi.id) &&
                fi.factoryNote?.includes(splitNoteTag)
              ) {
                staleTaggedItemsToClean.push(fi);
              }
            }
            for (const stale of staleTaggedItemsToClean) {
              const escaped = splitNoteTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const cleaned = (stale.factoryNote ?? "")
                .replace(new RegExp(`(?:^|\\s*\\|\\s*)${escaped}(?=\\s*\\||$)`, "g"), "")
                .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
                .replace(/\s*\|\s*\|\s*/g, " | ")
                .trim();
              const mainTracking = pass1MainTrackingByItemId.get(stale.id) || null;
              await prisma.ffmOrderItem.update({
                where: { id: stale.id },
                data: {
                  factoryNote: cleaned || null,
                  ...(mainTracking && stale.trackingNumber !== mainTracking
                    ? { trackingNumber: mainTracking }
                    : {}),
                  updatedBy: params.userId,
                  version: { increment: 1 },
                },
              });
              stale.factoryNote = cleaned || null;
              if (mainTracking) stale.trackingNumber = mainTracking;
            }
          }

          // Require ALL items of a multi-item split order to match when auto-matching by recipient
          // (prevents a 2-item split order from partially hijacking 1 coincidental Color/Size item
          // on a different order of a repeat customer).
          const isFullAutoMatch =
            wasExplicitlyTaggedParent ||
            inkItems.length <= 1 ||
            matchedParentItemIds.size === inkItems.length;

          if (matchedParentItemIds.size > 0 && isFullAutoMatch) {
            matchedToParent = true;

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
                tracking || item.trackingNumber || item.status === FfmItemStatus.TRACKING_UPDATED
                  ? FfmItemStatus.TRACKING_UPDATED
                  : isDone
                    ? FfmItemStatus.FF_DONE
                    : factory && item.status === FfmItemStatus.NEW
                      ? FfmItemStatus.ROUTED
                      : item.status;

              const cost = splitCostByItemId.get(item.id);
              const mockupUrl = splitMockupByItemId.get(item.id);
              const cleanedOldNote = (item.factoryNote ?? "")
                .replace(
                  /Thiếu item trên InkHub \([^)]*\) — kiểm tra SKU\/Printify(\s*\|\s*)?/g,
                  "",
                )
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
                  ...(tracking && tracking !== item.trackingNumber
                    ? { trackingNumber: tracking }
                    : {}),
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

            // Backfill missing customer/address on replacement orders (e.g. #TM39370 "Pay For Replacement Order")
            if (
              wasExplicitlyTaggedParent &&
              (!parentOrder.customerName ||
                parentOrder.customerName === "Unknown" ||
                parentOrder.zip === "—" ||
                !parentOrder.zip)
            ) {
              const splitAddr = extractInkhubAddress(cand.raw);
              if (splitAddr.customerName || splitAddr.zip || splitAddr.address1) {
                await prisma.ffmOrder.update({
                  where: { id: parentOrder.id },
                  data: {
                    ...(splitAddr.customerName &&
                    (!parentOrder.customerName || parentOrder.customerName === "Unknown")
                      ? { customerName: splitAddr.customerName }
                      : {}),
                    ...(splitAddr.customerEmail && !parentOrder.customerEmail
                      ? { customerEmail: splitAddr.customerEmail }
                      : {}),
                    ...(splitAddr.phone && !parentOrder.phone ? { phone: splitAddr.phone } : {}),
                    ...(splitAddr.stateCode && !parentOrder.stateCode
                      ? { stateCode: splitAddr.stateCode }
                      : {}),
                    ...(splitAddr.address1 &&
                    (!parentOrder.address1 || parentOrder.address1 === "—")
                      ? { address1: splitAddr.address1 }
                      : {}),
                    ...(splitAddr.city && (!parentOrder.city || parentOrder.city === "—")
                      ? { city: splitAddr.city }
                      : {}),
                    ...(splitAddr.zip && (!parentOrder.zip || parentOrder.zip === "—")
                      ? { zip: splitAddr.zip }
                      : {}),
                  },
                });
              }
            }

            // If a redundant standalone MANUAL order with this exact split dot-code already exists
            // in the DB (e.g. `19831287.39305` explicitly tagged onto 1-line `#TM39370`),
            // delete it now that its full cost is allocated onto the parent NORMAL order.
            if (
              cand.isManualDotOrder &&
              (wasExplicitlyTaggedParent || matchedParentItemIds.size >= inkItems.length)
            ) {
              const splitNorm = normalizeOrderCode(cand.primaryCode);
              if (splitNorm) {
                await prisma.ffmOrder.deleteMany({
                  where: {
                    tenantId: params.tenantId,
                    storeCode: parentOrder.storeCode,
                    orderKind: FfmOrderKind.MANUAL,
                    orderCodeNorm: splitNorm,
                    id: { not: parentOrder.id },
                  },
                });
              }
            }
          }
        }

        // 2b. Multi-parent combined manual order reconciliation:
        //     When 1 manual Printify order (e.g. `19831287.39300`, 2 items) fulfills 2+ separate
        //     same-address Shopify orders (e.g. `#TM39498` Forest Green/M + `#TM39499` Black/S),
        //     require 100% exact SKU/Color+Size match across those parent orders, split cost once
        //     across all matched items (zero double-counting), tag `Order ID: 19831287.39300`,
        //     and delete the redundant standalone MANUAL card.
        if (!matchedToParent && multiParentCandidates.length >= 2 && inkItems.length >= 2) {
          const allCandidateItems = multiParentCandidates.flatMap((o) => o.items);
          const matchedMultiIds = new Set<string>();
          const multiItemsOrdered: Array<(typeof allCandidateItems)[number]> = [];
          const multiCostByItemId = new Map<string, AllocatedItemCost>();
          const multiMockupByItemId = new Map<string, string>();

          for (let idx = 0; idx < inkItems.length; idx++) {
            const inkIt = inkItems[idx];
            const inkSkuRaw = asStr(inkIt.SKU ?? inkIt.sku);
            const lineCost = normalizedCosts.lines[idx];
            const mockupUrl = extractInkhubItemMockup(inkIt);

            const hit =
              allCandidateItems.find(
                (fi) =>
                  !matchedMultiIds.has(fi.id) &&
                  !pass1MainTrackingByItemId.has(fi.id) &&
                  fi.status !== FfmItemStatus.CANCELLED &&
                  Boolean(fi.factoryNote?.includes(splitNoteTag)) &&
                  doesInkhubSkuMatchFfmItem(inkSkuRaw, fi),
              ) ??
              allCandidateItems.find(
                (fi) =>
                  !matchedMultiIds.has(fi.id) &&
                  !pass1MainTrackingByItemId.has(fi.id) &&
                  isOpenSplitTargetItem(fi, factory?.code) &&
                  !isLockedNonInkhubFactoryItem(fi, factory?.code) &&
                  doesInkhubSkuMatchFfmItem(inkSkuRaw, fi),
              );

            if (hit) {
              matchedMultiIds.add(hit.id);
              multiItemsOrdered.push(hit);
              if (mockupUrl && !hit.imageUrl) {
                multiMockupByItemId.set(hit.id, mockupUrl);
              }
              if (lineCost && lineCost.totalCents !== null) {
                multiCostByItemId.set(hit.id, {
                  base: centsToDollars(lineCost.fulfillmentCents),
                  ship: centsToDollars(lineCost.shippingCents),
                  total: centsToDollars(lineCost.totalCents),
                });
              }
            }
          }

          if (multiItemsOrdered.length === inkItems.length) {
            matchedToParent = true;
            reconcileInkhubLineCosts({
              matchedIds: multiItemsOrdered.map((x) => x.id),
              inkItemCount: inkItems.length,
              lineCostByItemId: multiCostByItemId,
              orderTotalCents: normalizedCosts.totalCents,
              orderFulfillmentCents: normalizedCosts.fulfillmentCents,
              orderShippingCents: normalizedCosts.shippingCents,
            });

            for (const item of multiItemsOrdered) {
              const nextStatus =
                tracking || item.trackingNumber || item.status === FfmItemStatus.TRACKING_UPDATED
                  ? FfmItemStatus.TRACKING_UPDATED
                  : isDone
                    ? FfmItemStatus.FF_DONE
                    : factory && item.status === FfmItemStatus.NEW
                      ? FfmItemStatus.ROUTED
                      : item.status;
              const cost = multiCostByItemId.get(item.id);
              const mockupUrl = multiMockupByItemId.get(item.id);
              const cleanedOldNote = stripMissingItemSyncNote(item.factoryNote) ?? "";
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
                  ...(tracking && tracking !== item.trackingNumber
                    ? { trackingNumber: tracking }
                    : {}),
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

            if (cand.isManualDotOrder) {
              const splitNorm = normalizeOrderCode(cand.primaryCode);
              const parentIds = multiParentCandidates.map((p) => p.id);
              if (splitNorm) {
                await prisma.ffmOrder.deleteMany({
                  where: {
                    tenantId: params.tenantId,
                    storeCode: multiParentCandidates[0].storeCode,
                    orderKind: FfmOrderKind.MANUAL,
                    orderCodeNorm: splitNorm,
                    id: { notIn: parentIds },
                  },
                });
              }
            }
          }
        }

        // Auto-create standalone MANUAL FfmOrder for unmatched InkHub manual dot-code orders
        // (e.g. Printify manual/reship order `19831287.39085` that does not exist on Shopify
        // and did not match an open item on any parent NORMAL order).
        if (
          !matchedToParent &&
          !cand.matchedExistingOrder &&
          cand.isManualDotOrder &&
          cand.mappedStore &&
          inkItems.length > 0
        ) {
          const storeCfg = storeConfigByCode.get(cand.mappedStore);
          const normCode = normalizeOrderCode(cand.primaryCode);
          const createKey = `${cand.mappedStore}::${normCode}`;
          if (storeCfg && normCode && !createdManualCodes.has(createKey)) {
            createdManualCodes.add(createKey);
            const alreadyInDb = await prisma.ffmOrder.findFirst({
              where: {
                tenantId: params.tenantId,
                storeCode: cand.mappedStore,
                OR: [
                  { orderCodeNorm: normCode },
                  { items: { some: { factoryNote: { contains: splitNoteTag } } } },
                ],
              },
              select: { id: true },
            });
            if (!alreadyInDb) {
              const addr = extractInkhubAddress(cand.raw);
              const customerName = addr.customerName || "Unknown";
              const inkDateRaw = asStr(
                cand.raw.printifyCreated ?? cand.raw.createdAt ?? cand.raw.updatedAt,
              );
              const parsedDate = inkDateRaw ? new Date(inkDateRaw) : new Date();
              const orderDate = Number.isFinite(parsedDate.getTime()) ? parsedDate : new Date();

              const tempIds = inkItems.map((_, idx) => `new-${idx}`);
              const newCostMap = new Map<string, AllocatedItemCost>();
              for (let idx = 0; idx < inkItems.length; idx++) {
                const lc = normalizedCosts.lines[idx];
                if (lc && lc.totalCents !== null) {
                  newCostMap.set(tempIds[idx], {
                    base: centsToDollars(lc.fulfillmentCents),
                    ship: centsToDollars(lc.shippingCents),
                    total: centsToDollars(lc.totalCents),
                  });
                }
              }
              reconcileInkhubLineCosts({
                matchedIds: tempIds,
                inkItemCount: inkItems.length,
                lineCostByItemId: newCostMap,
                orderTotalCents: normalizedCosts.totalCents,
                orderFulfillmentCents: normalizedCosts.fulfillmentCents,
                orderShippingCents: normalizedCosts.shippingCents,
              });

              const itemStatus = tracking
                ? FfmItemStatus.TRACKING_UPDATED
                : isDone
                  ? FfmItemStatus.FF_DONE
                  : factory
                    ? FfmItemStatus.ROUTED
                    : FfmItemStatus.NEW;
              const foldedFactoryNote = foldCreatedManualIntoOrderCode
                ? buildMergedIntoTag(foldCreatedManualIntoOrderCode)
                : null;

              try {
                await prisma.ffmOrder.create({
                  data: {
                    tenantId: params.tenantId,
                    storeConfigId: storeCfg.id,
                    storeCode: storeCfg.code,
                    orderCode: cand.primaryCode,
                    orderCodeNorm: normCode,
                    orderNumberInt: extractOrderNumberInt(cand.primaryCode),
                    orderKind: FfmOrderKind.MANUAL,
                    orderMonth: toLosAngelesMonth(orderDate),
                    orderDate,
                    customerName,
                    customerEmail: addr.customerEmail,
                    phone: addr.phone,
                    countryCode: addr.countryCode,
                    stateCode: addr.stateCode,
                    address1: addr.address1 || "—",
                    address2: addr.address2,
                    city: addr.city || "—",
                    zip: addr.zip || "—",
                    createdBy: params.userId,
                    items: {
                      create: inkItems.map((inkIt, idx) => {
                        const inkSkuRaw = asStr(inkIt.SKU ?? inkIt.sku);
                        const parsedSku = parseInkhubSkus(inkSkuRaw)[0];
                        const rawTitle =
                          asStr(inkIt.title ?? inkIt.name ?? inkIt.productName) ||
                          inkSkuRaw ||
                          "Manual Order Item";
                        const cost = newCostMap.get(tempIds[idx]);
                        const hasItemCost = Boolean(cost && cost.total !== null && cost.total > 0);
                        return {
                          tenantId: params.tenantId,
                          lineIndex: idx,
                          factoryId: factory?.id ?? null,
                          factoryCode: factory?.code ?? null,
                          status: itemStatus,
                          itemTitle: rawTitle,
                          parsedTitle: rawTitle,
                          sku: inkSkuRaw || null,
                          color: parsedSku?.color ?? null,
                          size: parsedSku?.size ?? null,
                          quantity: Math.max(1, Number(inkIt.quantity ?? 1) || 1),
                          trackingNumber: tracking || null,
                          imageUrl: extractInkhubItemMockup(inkIt),
                          ...(hasItemCost && cost
                            ? {
                                baseCost: cost.base,
                                shippingCost: cost.ship,
                                totalCost: cost.total,
                                costSource: "INKHUB",
                                costUpdatedAt: new Date(),
                              }
                            : {}),
                          ...(foldedFactoryNote ? { factoryNote: foldedFactoryNote } : {}),
                          updatedBy: params.userId,
                        };
                      }),
                    },
                  },
                });
                matchedOrders += 1;
                itemsUpdated += inkItems.length;
                if (normalizedCosts.totalCents && normalizedCosts.totalCents > 0) {
                  costsUpdated += inkItems.length;
                }
              } catch {
                // Ignore unique constraint race if created concurrently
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
        const statusCol = (() => {
          const found = headers.findIndex((h) => h === "status");
          return found >= 0 ? found : 5; // Col F (index 5)
        })();

        const seenOrders = new Set<string>();
        const activeCkfOrders = new Set<string>();
        const cancelledCkfOrders = new Set<string>();
        const costByOrder = new Map<string, number>();
        for (let r = headerIdx + 1; r < rows.length; r++) {
          const row = rows[r];
          const codeNorm = normalizeOrderCode(row[orderCol]);
          if (!codeNorm) continue;
          seenOrders.add(codeNorm);
          const rowStatus = normText(row[statusCol]);
          if (/cancel|refund|return/i.test(rowStatus)) {
            cancelledCkfOrders.add(codeNorm);
            continue;
          }
          activeCkfOrders.add(codeNorm);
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
          // If ALL CKF rows for this order are cancelled/refunded/returned, clear CKF cost & mark CANCELLED
          if (
            cancelledCkfOrders.has(order.orderCodeNorm) &&
            !activeCkfOrders.has(order.orderCodeNorm)
          ) {
            for (const item of order.items) {
              if (item.factoryCode !== "CKF") continue;
              if (item.costSource === "MANUAL") continue;
              if (
                item.status === FfmItemStatus.CANCELLED &&
                (item.totalCost === null || Number(item.totalCost) <= 0)
              ) {
                continue;
              }
              await prisma.ffmOrderItem.update({
                where: { id: item.id },
                data: {
                  status: FfmItemStatus.CANCELLED,
                  baseCost: null,
                  shippingCost: null,
                  totalCost: null,
                  costSource: null,
                  costUpdatedAt: null,
                  updatedBy: params.userId,
                  version: { increment: 1 },
                },
              });
              itemsUpdated += 1;
            }
            continue;
          }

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
/**
 * Detects when a Merchize Direct API invoice is actually the Merchize-side mirror of an
 * InkHub-fulfilled part of the same Shopify order (e.g. #TM39182 has 2 shirts via InkHub
 * totalling $25.67 + 1 manual Suncatcher via Merchize RG-33763-42579 for $11.13).
 * If the parent order already has InkHub-costed non-Merchize items whose total equals this
 * Merchize invoice's total (within $0.02), drop this duplicate invoice so it NEVER overwrites
 * the real Merchize item's cost or double-counts the InkHub shirts!
 */
export function isMerchizeInvoiceDuplicateOfInkhub(params: {
  orderCodeNorm: string;
  invoiceTotal: number | null;
  allOrderItems: Array<{
    status: FfmItemStatus;
    factoryCode: string | null;
    costSource: string | null;
    totalCost: unknown;
  }>;
}): boolean {
  const { orderCodeNorm, invoiceTotal, allOrderItems } = params;
  if (isMerchizeOrderCode(orderCodeNorm)) return false;
  if (invoiceTotal === null || invoiceTotal <= 0) return false;

  // 1. Sum of ALL items explicitly costed by InkHub (including Mechanize -> MERCHIZE via InkHub,
  //    e.g. #TLL4667 T-shirt $14.89 via InkHub Mechanize mirrored on Merchize as RP-84498-77269)
  const inkhubSourceTotal = allOrderItems
    .filter(
      (it) =>
        it.status !== FfmItemStatus.CANCELLED &&
        it.costSource === "INKHUB" &&
        it.totalCost !== null &&
        it.totalCost !== undefined &&
        Number(it.totalCost) > 0,
    )
    .reduce((sum, it) => sum + Number(it.totalCost), 0);

  if (inkhubSourceTotal > 0 && Math.abs(inkhubSourceTotal - invoiceTotal) < 0.02) {
    return true;
  }

  // 2. Sum of non-Merchize InkHub-factory items (Printify / Beeful / Dreamship, including legacy imports,
  //    e.g. #TM39182 2 Printify shirts $25.67 mirrored on Merchize)
  const inkhubOtherTotal = allOrderItems
    .filter(
      (it) =>
        it.status !== FfmItemStatus.CANCELLED &&
        it.factoryCode !== null &&
        it.factoryCode !== "MERCHIZE" &&
        !NON_INKHUB_FACTORIES.has(it.factoryCode) &&
        it.totalCost !== null &&
        it.totalCost !== undefined &&
        Number(it.totalCost) > 0,
    )
    .reduce((sum, it) => sum + Number(it.totalCost), 0);

  if (inkhubOtherTotal > 0 && Math.abs(inkhubOtherTotal - invoiceTotal) < 0.02) {
    return true;
  }

  return false;
}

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
    // Handle combined labels like "#RK-42996-44453 | #TM39329*" or "#RD-55686-33832 | #TM38421re*"
    for (const part of raw.split("|")) {
      const norm = normalizeMerchizeRefCode(part);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        matchCodes.push(norm);
      }
      // Also emit base Shopify code when Merchize external_number has a replacement/reship suffix
      // like "TM38481r", "TM38421re*", "TM38481rs", "TM38481-1", "31965r", "TLL3109r"
      const suffixed = norm.match(/^([A-Z]*\d{3,})(?:R(?:E|S)?\d*|-(?:R(?:E|S)?|\d+))$/i);
      if (suffixed) {
        const baseNorm = suffixed[1].toUpperCase();
        if (baseNorm && !seen.has(baseNorm)) {
          seen.add(baseNorm);
          matchCodes.push(baseNorm);
        }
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
  const fcObj =
    mo.fulfillment_cost && typeof mo.fulfillment_cost === "object"
      ? asRec(mo.fulfillment_cost)
      : {};
  const statuses = [
    normText(asStr(mo.status)),
    normText(asStr(mo.fulfillment_status)),
    normText(asStr(mo.financial_status)),
    normText(asStr(fcObj.status)),
  ];
  return statuses.some((s) =>
    /(?:^|[\s_-])(cancel(?:led|ed|ing)?|refund(?:ed|ing)?|void(?:ed)?)(?:$|[\s_-])/i.test(s),
  );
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
      // - MERCHIZE items still missing cost or tracking
      // - Unassigned items (NEW/ROUTED/PENDING or even TRACKING_UPDATED when still missing cost, e.g. #TM38421)
      // Avoid re-querying already-completed MERCHIZE_API items (with both cost & tracking) to respect Merchize rate limits.
      const candidates = await prisma.ffmOrderItem.findMany({
        where: {
          tenantId: params.tenantId,
          status: { not: FfmItemStatus.CANCELLED },
          OR: [
            { factoryCode: "MERCHIZE", costSource: null },
            { factoryCode: "MERCHIZE", costSource: { notIn: ["MANUAL", "INKHUB"] } },
            { factoryCode: null, totalCost: null },
            { factoryCode: null, totalCost: 0 },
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
        include: {
          order: {
            include: {
              items: { orderBy: { lineIndex: "asc" } },
            },
          },
        },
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
      const addByCode = (codeKey: string, item: (typeof candidates)[number]) => {
        if (!codeKey) return;
        const list = byOrderCode.get(codeKey) ?? [];
        if (!list.some((x) => x.id === item.id)) {
          list.push(item);
          byOrderCode.set(codeKey, list);
        }
      };

      for (const item of candidates) {
        addByCode(item.order.orderCodeNorm, item);
        // Also index any Merchize order code explicitly noted on the order's items
        // (e.g. "Order ID: RK-68893-77575") so direct code lookups always resolve back to the parent order.
        const notedCodes = (item.factoryNote ?? "").match(/\b[A-Z]{2}-\d{3,}-\d{3,}\b/g) ?? [];
        for (const mc of notedCodes) {
          addByCode(mc.toUpperCase(), item);
        }

        const existing = ordersById.get(item.order.id);
        if (existing) {
          existing.items.push(item);
        } else {
          ordersById.set(item.order.id, { order: item.order, items: [item] });
        }
      }

      const orderCodes = [...new Set(candidates.map((c) => c.order.orderCodeNorm))];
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

      const ordersPayloadAll: Array<{
        code: string;
        external_number: string;
        identifier: string;
      }> = [];
      const seenPayloadKey = new Set<string>();
      const pushPayload = (code: string, externalNumber: string) => {
        const pk = `${code}|${externalNumber}`;
        if (seenPayloadKey.has(pk)) return;
        seenPayloadKey.add(pk);
        ordersPayloadAll.push({ code, external_number: externalNumber, identifier: "" });
      };

      for (const k of orderCodes) {
        const orderItems = byOrderCode.get(k) ?? [];
        const hasUncostedMerchizeOrSpecialty = orderItems.some(
          (it) =>
            (it.totalCost === null || Number(it.totalCost) <= 0) &&
            (it.factoryCode === "MERCHIZE" ||
              (it.factoryCode === null && isMerchizeSpecialtyItem(it))),
        );

        if (isMerchizeOrderCode(k)) {
          pushPayload(k, "");
        } else {
          pushPayload("", k);
          pushPayload("", `#${k}`);
          // Also query trailing `*` split/extra Merchize orders (e.g. "#MC7292*" -> RR-98728-75668)
          pushPayload("", `${k}*`);
          pushPayload("", `#${k}*`);
          // Query replacement/reship/split variants (`r`, `re`, `re*`, `rs`, `-1`) for orders
          // with uncosted Merchize or Merchize-specialty items (e.g. TM38481r, #TM38421re*, TLL3109r)
          if (hasUncostedMerchizeOrSpecialty) {
            pushPayload("", `${k}r`);
            pushPayload("", `#${k}r`);
            pushPayload("", `${k}re`);
            pushPayload("", `#${k}re`);
            pushPayload("", `${k}re*`);
            pushPayload("", `#${k}re*`);
            pushPayload("", `${k}rs`);
            pushPayload("", `#${k}rs`);
            pushPayload("", `${k}-1`);
            pushPayload("", `#${k}-1`);
          }
        }
        // Also query any Merchize order code explicitly noted on the order's items (e.g. Order ID: RK-68893-77575)
        for (const it of orderItems) {
          const notedCodes = (it.factoryNote ?? "").match(/\b[A-Z]{2}-\d{3,}-\d{3,}\b/g) ?? [];
          for (const mc of notedCodes) {
            pushPayload(mc.toUpperCase(), "");
          }
        }
      }

      const batches: Array<typeof ordersPayloadAll> = [];
      for (let i = 0; i < ordersPayloadAll.length; i += 50) {
        batches.push(ordersPayloadAll.slice(i, i + 50));
      }

      const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      const fetchBatch = async (ordersPayload: typeof ordersPayloadAll): Promise<JsonRecord[]> => {
        const maxAttempts = 4;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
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
          if (resp.status === 404) {
            const text = await resp.text();
            if (/not\s*found/i.test(text) && !/Cannot POST/i.test(text)) {
              return [];
            }
            throw new Error(`Merchize API lỗi (404): ${text.slice(0, 200)}`);
          }
          if (
            (resp.status === 429 ||
              resp.status === 502 ||
              resp.status === 503 ||
              resp.status === 504) &&
            attempt < maxAttempts
          ) {
            const retryAfterSec = Number(resp.headers.get("retry-after"));
            const backoffMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(15_000, retryAfterSec * 1000)
                : Math.min(10_000, 1500 * 2 ** (attempt - 1));
            await sleepMs(backoffMs);
            continue;
          }
          if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Merchize API lỗi (${resp.status}): ${text.slice(0, 200)}`);
          }

          const payload = asRec(await resp.json());
          if (payload.success === false) {
            const msg = asStr(payload.message);
            // Merchize returns `{ success: false, message: "NOT FOUND" }` whenever a batch
            // happens to contain 0 orders on Merchize (e.g. Beeful-only orders). Treat as empty!
            if (/not\s*found/i.test(msg)) {
              return [];
            }
            throw new Error(`Merchize API: ${msg || "request failed"}`);
          }
          return extractOrdersArray(payload);
        }
        return [];
      };

      // Run Merchize API batches sequentially with gentle pacing (300ms) so Merchize
      // never trips HTTP 429 rate limits during manual or 30-minute auto-sync.
      for (let i = 0; i < batches.length; i++) {
        if (i > 0) await sleepMs(300);
        const list = await fetchBatch(batches[i]);
        pushUniqueOrders(list);
      }

      // Separate active vs cancelled Merchize orders (e.g. RG-99322-98774 "Canceled production"
      // replaced by RQ-35364-25257 "TM38481r" Shipping) so cancelled Order IDs are stripped cleanly
      // and orders without a replacement are surfaced clearly.
      const cancelledMerchizeOrders: JsonRecord[] = [];
      const activeMerchizeOrders: JsonRecord[] = [];
      const cancelledMerchizeCodes = new Set<string>();
      for (const mo of fetchedOrders) {
        if (isMerchizeOrderCancelled(mo)) {
          cancelledMerchizeOrders.push(mo);
          const { merchizeCode } = extractMerchizeOrderIdentifiers(mo);
          if (merchizeCode) cancelledMerchizeCodes.add(merchizeCode.toUpperCase());
        } else {
          activeMerchizeOrders.push(mo);
        }
      }

      const stripCancelledMerchizeTags = (note: string): string => {
        let out = note
          .replace(/(?:^|\s*\|\s*)Đơn Merchize [A-Z0-9-]+ đã bị Cancel[^|]*(?=\s*\||$)/gi, "")
          .trim();
        for (const cc of cancelledMerchizeCodes) {
          const esc = cc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          out = out.replace(
            new RegExp(`(?:^|\\s*\\|\\s*)Order ID:\\s*${esc}(?=\\s*\\||$)`, "gi"),
            "",
          );
        }
        return out
          .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
          .replace(/\s*\|\s*\|\s*/g, " | ")
          .trim();
      };

      const ordersMatchedByActiveMerchize = new Set<string>();

      // Pre-resolve each active Merchize invoice to its parent order and group by parentOrder.id
      // so we can cleanly drop:
      //   1. Any Merchize invoice whose total equals InkHub's total on that order (e.g. #TM39182 $25.67)
      //   2. Exactly 1 mirror invoice (closest to InkHub's cost) whenever the parent order ALREADY
      //      has InkHub->Mechanize items (`factoryCode === "MERCHIZE" && costSource === "INKHUB"`,
      //      e.g. #TLL4667 where 1 shirt went via InkHub Mechanize and 2 Ornaments are not FF'd yet!).
      const resolvedByOrderId = new Map<
        string,
        Array<{
          mo: JsonRecord;
          merchizeCode: string;
          matchedItems: typeof candidates;
          invoiceTotal: number | null;
          isExplicitManualSuffix: boolean;
        }>
      >();
      // Track orders where `isMerchizeInvoiceDuplicateOfInkhub` ALREADY dropped the InkHub->Mechanize
      // mirror invoice so the second-stage mirror guard NEVER drops a real Merchize Direct order
      // (e.g. `#MC7337` where InkHub Mechanize=$64.67 was dropped, leaving real `#MC7337*` RR-32487-67862).
      const alreadyDroppedMirrorOrderIds = new Set<string>();

      for (const mo of activeMerchizeOrders) {
        const { merchizeCode, matchCodes } = extractMerchizeOrderIdentifiers(mo);
        const rawExt = asStr(
          mo.external_number ?? mo.external_id ?? asRec(mo.metadata).external_number,
        ).trim();
        const isExplicitManualSuffix = /(?:\*+|(?:r|re|rs|-1)\*?)$/i.test(rawExt);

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

        const targetOrder = matchedItems[0].order;
        const costs = extractMerchizeOrderCosts(mo);
        if (
          !isExplicitManualSuffix &&
          isMerchizeInvoiceDuplicateOfInkhub({
            orderCodeNorm: targetOrder.orderCodeNorm,
            invoiceTotal: costs.total,
            allOrderItems: targetOrder.items,
          })
        ) {
          alreadyDroppedMirrorOrderIds.add(targetOrder.id);
          if (merchizeCode) cancelledMerchizeCodes.add(merchizeCode.toUpperCase());
          continue;
        }

        const bucket = resolvedByOrderId.get(targetOrder.id) ?? [];
        bucket.push({
          mo,
          merchizeCode,
          matchedItems,
          invoiceTotal: costs.total,
          isExplicitManualSuffix,
        });
        resolvedByOrderId.set(targetOrder.id, bucket);
      }

      const resolvedActiveInvoices: Array<{
        mo: JsonRecord;
        merchizeCode: string;
        matchedItems: typeof candidates;
      }> = [];

      for (const bucket of resolvedByOrderId.values()) {
        const targetOrder = bucket[0].matchedItems[0].order;
        const inkhubMechanizeItems = targetOrder.items.filter(
          (it) =>
            it.status !== FfmItemStatus.CANCELLED &&
            it.factoryCode === "MERCHIZE" &&
            it.costSource === "INKHUB",
        );

        // If this parent order has InkHub->Mechanize items (e.g. #TLL4667 shirt via InkHub Mechanize),
        // Merchize API includes 1 mirror invoice for that InkHub->Mechanize order (even if its total
        // differs slightly from InkHub due to peak surcharge / import tax).
        // ONLY drop a plain (non-`*` / non-manual-suffix) mirror candidate if we haven't ALREADY
        // dropped the mirror in stage 1 — NEVER drop an explicit `#MC7337*` / `#MC7292*` manual order!
        if (
          !alreadyDroppedMirrorOrderIds.has(targetOrder.id) &&
          inkhubMechanizeItems.length > 0 &&
          !isMerchizeOrderCode(targetOrder.orderCodeNorm) &&
          bucket.length > 0
        ) {
          const mirrorCandidateIndices = bucket
            .map((entry, idx) => ({ entry, idx }))
            .filter(({ entry }) => !entry.isExplicitManualSuffix);
          if (mirrorCandidateIndices.length > 0) {
            const inkMechSum = inkhubMechanizeItems.reduce(
              (s, it) => s + Number(it.totalCost ?? 0),
              0,
            );
            let mirrorIdx = mirrorCandidateIndices[0].idx;
            if (mirrorCandidateIndices.length > 1 && inkMechSum > 0) {
              let bestDiff = Number.POSITIVE_INFINITY;
              for (const { entry, idx } of mirrorCandidateIndices) {
                const t = entry.invoiceTotal ?? 0;
                const diff = Math.abs(t - inkMechSum);
                if (diff < bestDiff) {
                  bestDiff = diff;
                  mirrorIdx = idx;
                }
              }
            }
            const dropped = bucket.splice(mirrorIdx, 1)[0];
            if (dropped?.merchizeCode) {
              cancelledMerchizeCodes.add(dropped.merchizeCode.toUpperCase());
            }
          }
        }

        for (const entry of bucket) {
          resolvedActiveInvoices.push({
            mo: entry.mo,
            merchizeCode: entry.merchizeCode,
            matchedItems: entry.matchedItems,
          });
        }
      }

      // Accumulate across ALL active Merchize invoices targeting the same FFM item
      // (e.g. `#MC7292` "Ultimate Pilates Box" split into 2 Merchize orders: main box + `#MC7292*`
      // `RR-98728-75668`) so costs are SUMMED and all `Order ID:` tags + tracking are preserved
      // instead of the second invoice overwriting the first.
      const accByItemId = new Map<
        string,
        {
          item: (typeof candidates)[number]["order"]["items"][number];
          totalCents: number;
          baseCents: number;
          shipCents: number;
          hasCost: boolean;
          hasBase: boolean;
          hasShip: boolean;
          tracking: string;
          isDone: boolean;
          orderIdTags: string[];
        }
      >();

      for (const { mo, merchizeCode, matchedItems } of resolvedActiveInvoices) {
        const targetOrder = matchedItems[0].order;
        const targetItems = selectMerchizeTargetItems({
          orderCodeNorm: targetOrder.orderCodeNorm,
          allOrderItems: targetOrder.items,
          candidateItems: matchedItems,
          merchizeCode,
        });
        if (targetItems.length === 0) continue;
        ordersMatchedByActiveMerchize.add(targetOrder.id);

        const costs = extractMerchizeOrderCosts(mo);
        const tracking = extractMerchizeTracking(mo);
        const isDone = isMerchizeOrderFulfilled(mo);
        const parentCodeNorm = targetOrder.orderCodeNorm;
        const cleanMerchizeId =
          merchizeCode && normalizeMerchizeRefCode(merchizeCode) !== parentCodeNorm
            ? merchizeCode.replace(/^#/, "")
            : "";
        const orderIdTag = cleanMerchizeId ? `Order ID: ${cleanMerchizeId}` : "";

        const hasCost = costs.total !== null && costs.total > 0;
        const perTotals =
          hasCost && costs.total !== null ? splitCentsEvenly(costs.total, targetItems.length) : [];
        const perBases =
          costs.base !== null ? splitCentsEvenly(costs.base, targetItems.length) : [];
        const perShips =
          costs.shipping !== null ? splitCentsEvenly(costs.shipping, targetItems.length) : [];

        for (let idx = 0; idx < targetItems.length; idx++) {
          const item = targetItems[idx];
          const perTotal = hasCost ? (perTotals[idx] ?? null) : null;
          const perBase = costs.base !== null ? (perBases[idx] ?? null) : null;
          const perShip = costs.shipping !== null ? (perShips[idx] ?? null) : null;

          const acc = accByItemId.get(item.id) ?? {
            item,
            totalCents: 0,
            baseCents: 0,
            shipCents: 0,
            hasCost: false,
            hasBase: false,
            hasShip: false,
            tracking: "",
            isDone: false,
            orderIdTags: [] as string[],
          };
          if (perTotal !== null) {
            acc.totalCents += Math.round(perTotal * 100);
            acc.hasCost = true;
          }
          if (perBase !== null) {
            acc.baseCents += Math.round(perBase * 100);
            acc.hasBase = true;
          }
          if (perShip !== null) {
            acc.shipCents += Math.round(perShip * 100);
            acc.hasShip = true;
          }
          if (tracking && !acc.tracking) {
            acc.tracking = tracking;
          }
          if (isDone) {
            acc.isDone = true;
          }
          if (orderIdTag && (hasCost || tracking) && !acc.orderIdTags.includes(orderIdTag)) {
            acc.orderIdTags.push(orderIdTag);
          }
          accByItemId.set(item.id, acc);
        }
      }

      for (const acc of accByItemId.values()) {
        const { item } = acc;
        const perTotal = acc.hasCost ? Math.round(acc.totalCents) / 100 : null;
        const perBase = acc.hasBase ? Math.round(acc.baseCents) / 100 : null;
        const perShip = acc.hasShip ? Math.round(acc.shipCents) / 100 : null;
        const tracking = acc.tracking;
        const isDone = acc.isDone;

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
        const existingTotalNum = item.totalCost !== null ? Number(item.totalCost) : null;
        const shouldSetCost = Boolean(
          perTotal !== null &&
            perTotal > 0 &&
            item.costSource !== "MANUAL" &&
            (item.costSource !== "MERCHIZE_API" ||
              existingTotalNum === null ||
              Math.abs(existingTotalNum - perTotal) >= 0.01),
        );

        const existingNote = item.factoryNote ?? "";
        let nextNoteText = stripCancelledMerchizeTags(
          stripMissingItemSyncNote(existingNote) ?? "",
        );
        for (const tag of acc.orderIdTags) {
          if (!nextNoteText.includes(tag)) {
            nextNoteText = nextNoteText ? `${tag} | ${nextNoteText}` : tag;
          }
        }
        const nextNote = nextNoteText || null;
        const shouldSetNote = nextNote !== (item.factoryNote ?? null);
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
        if (shouldSetFactory && merchizeFactory) {
          item.factoryId = merchizeFactory.id;
          item.factoryCode = merchizeFactory.code;
        }
        if (shouldSetStatus) item.status = nextStatus;
        if (shouldSetTracking) item.trackingNumber = tracking;
        if (shouldSetCost && perTotal !== null) {
          item.totalCost = perTotal as unknown as typeof item.totalCost;
          item.costSource = "MERCHIZE_API";
        }
        if (shouldSetNote) item.factoryNote = nextNote;
      }

      // Handle cancelled Merchize orders that have NO active replacement order yet:
      // strip the cancelled Order ID, revert uncosted/untracked FF_DONE back to ROUTED,
      // and leave a clear note so the operator sees it needs a replacement order.
      for (const mo of cancelledMerchizeOrders) {
        const { merchizeCode, matchCodes } = extractMerchizeOrderIdentifiers(mo);
        const cancelCode = merchizeCode ? merchizeCode.replace(/^#/, "").toUpperCase() : "";
        let matchedItems: typeof candidates | undefined;
        for (const c of matchCodes) {
          const found = byOrderCode.get(c);
          if (found && found.length > 0) {
            matchedItems = found;
            break;
          }
        }
        if (!matchedItems || matchedItems.length === 0) continue;
        const targetOrder = matchedItems[0].order;
        if (ordersMatchedByActiveMerchize.has(targetOrder.id)) continue;

        const cancelTag = cancelCode ? `Order ID: ${cancelCode}` : "";
        const cancelNote = cancelCode
          ? `Đơn Merchize ${cancelCode} đã bị Cancel — chưa có đơn replace`
          : "Đơn Merchize đã bị Cancel — chưa có đơn replace";

        const isStandaloneMerchize = isMerchizeOrderCode(targetOrder.orderCodeNorm);
        for (const item of matchedItems) {
          if (item.factoryCode !== "MERCHIZE") continue;
          if (item.costSource === "MANUAL" || item.costSource === "INKHUB") continue;
          const hasValidCost = item.totalCost !== null && Number(item.totalCost) > 0;
          const hasCancelTag = Boolean(cancelTag && item.factoryNote?.includes(cancelTag));
          if (hasValidCost && item.trackingNumber && !hasCancelTag) continue;

          const shouldClearCancelledCost = Boolean(
            hasValidCost &&
              item.costSource === "MERCHIZE_API" &&
              (hasCancelTag || !item.trackingNumber),
          );
          const cleanedNote = stripCancelledMerchizeTags(
            stripMissingItemSyncNote(item.factoryNote) ?? "",
          );
          const nextNote = cleanedNote ? `${cancelNote} | ${cleanedNote}` : cancelNote;
          const nextStatus = isStandaloneMerchize
            ? FfmItemStatus.CANCELLED
            : item.status === FfmItemStatus.FF_DONE &&
                (!hasValidCost || shouldClearCancelledCost) &&
                !item.trackingNumber
              ? FfmItemStatus.ROUTED
              : item.status;
          const shouldChangeStatus = nextStatus !== item.status;
          const shouldUpdateNote = nextNote !== (item.factoryNote ?? "");
          if (!shouldChangeStatus && !shouldClearCancelledCost && !shouldUpdateNote) continue;

          await prisma.ffmOrderItem.update({
            where: { id: item.id },
            data: {
              ...(shouldChangeStatus ? { status: nextStatus } : {}),
              ...(shouldClearCancelledCost
                ? {
                    baseCost: null,
                    shippingCost: null,
                    totalCost: null,
                    costSource: null,
                    costUpdatedAt: null,
                  }
                : {}),
              factoryNote: nextNote,
              updatedBy: params.userId,
              version: { increment: 1 },
            },
          });
          if (shouldChangeStatus) item.status = nextStatus;
          if (shouldClearCancelledCost) {
            item.totalCost = null;
            item.costSource = null;
          }
          item.factoryNote = nextNote;
          itemsUpdated += 1;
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

  const [rawSplitOrders, normalOrders] = await Promise.all([
    prisma.ffmOrder.findMany({
      where: {
        tenantId: params.tenantId,
        orderKind: { in: [FfmOrderKind.MANUAL, FfmOrderKind.RESHIP] },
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
              { factoryNote: { contains: "Order ID:" } },
            ],
          },
        },
      },
      include: { items: { orderBy: { lineIndex: "asc" } } },
    }),
  ]);

  // Include MANUAL dot-code split orders AND legacy-imported standalone Merchize-code orders
  // (e.g. RN-98636-48336 classified as RESHIP) that duplicate a Merchize item on their parent NORMAL order.
  const manualOrders = rawSplitOrders.filter(
    (ord) => ord.orderKind === FfmOrderKind.MANUAL || isMerchizeOrderCode(ord.orderCodeNorm),
  );

  if (manualOrders.length === 0 || normalOrders.length === 0) {
    return { mergedOrders: 0, mergedItems: 0 };
  }

  const normalByStoreAndCode = new Map<string, (typeof normalOrders)[number]>();
  for (const ord of normalOrders) {
    normalByStoreAndCode.set(`${ord.storeCode}::${ord.orderCodeNorm}`, ord);
  }

  const isMergeTargetItem = (
    pItem: (typeof normalOrders)[number]["items"][number],
    splitOrderCode: string,
  ): boolean => {
    if (pItem.status === FfmItemStatus.CANCELLED) return false;
    const exactTag = `Order ID: ${splitOrderCode}`;
    // If parent item is ALREADY tagged with this exact split order ID (e.g. from Merchize API),
    // it is 100% a duplicate of the same fulfillment part and should be deduplicated.
    if (pItem.factoryNote?.includes(exactTag)) return true;

    const hasOtherSplitTag = Boolean(
      pItem.factoryNote && /(?:Order ID|Đơn tách InkHub):/i.test(pItem.factoryNote),
    );
    if (hasOtherSplitTag) return false;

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
    return hasNoCost;
  };

  let mergedOrders = 0;
  let mergedItems = 0;

  for (const manual of manualOrders) {
    const activeManualItems = manual.items.filter((it) => it.status !== FfmItemStatus.CANCELLED);
    if (activeManualItems.length === 0) continue;

    // 1. Direct link via originalOrderCode (e.g. "#TM39231" or "#TM38408" from legacy Sheet Col D)
    let parent: (typeof normalOrders)[number] | undefined;
    const exactSplitTag = `Order ID: ${manual.orderCode}`;
    if (manual.originalOrderCode) {
      const origNorm = normalizeOrderCode(manual.originalOrderCode);
      if (origNorm) {
        parent = normalByStoreAndCode.get(`${manual.storeCode}::${origNorm}`);
      }
    }

    // 1b. Direct link if a parent NORMAL order already carries `Order ID: <manual.orderCode>`
    if (!parent) {
      parent = normalOrders.find(
        (ord) =>
          ord.storeCode === manual.storeCode &&
          ord.items.some((it) => Boolean(it.factoryNote?.includes(exactSplitTag))),
      );
    }

    // 2. Fallback: same store + same normalized customerName + strict time direction (manual >= parent)
    let matchedViaFallback = false;
    let multiParentsForManual: typeof normalOrders = [];
    if (!parent) {
      const manualCust = normText(manual.customerName);
      if (manualCust && manualCust !== "unknown") {
        const eligibleParents = normalOrders.filter((ord) => {
          if (ord.storeCode !== manual.storeCode) return false;
          if (!isSameNameOrMiddleInitial(manualCust, normText(ord.customerName))) return false;
          if (
            !isSplitOrderDateCompatible(manual.orderDate.getTime(), ord.orderDate.getTime(), 30)
          ) {
            return false;
          }
          return ord.items.some((it) => isMergeTargetItem(it, manual.orderCode));
        });
        if (eligibleParents.length === 1) {
          parent = eligibleParents[0];
          matchedViaFallback = true;
        } else if (eligibleParents.length >= 2) {
          parent = eligibleParents[0];
          multiParentsForManual = eligibleParents;
          matchedViaFallback = true;
        }
      }
    }

    if (!parent) continue;

    const matchItemsAgainstPool = (pool: Array<(typeof parent.items)[number]>) => {
      const pairs: Array<{
        manualItem: (typeof activeManualItems)[number];
        parentItem: (typeof parent.items)[number];
      }> = [];
      const usedIds = new Set<string>();

      for (const mItem of activeManualItems) {
        const mTitle = normText(mItem.parsedTitle);
        const mSize = normalizeSizeKey(mItem.size);

        const candidate =
          pool.find(
            (pItem) =>
              !usedIds.has(pItem.id) &&
              pItem.status !== FfmItemStatus.CANCELLED &&
              Boolean(pItem.factoryNote?.includes(exactSplitTag)),
          ) ??
          pool.find((pItem) => {
            if (usedIds.has(pItem.id)) return false;
            if (!isMergeTargetItem(pItem, manual.orderCode)) return false;
            const titleSame = Boolean(mTitle && normText(pItem.parsedTitle) === mTitle);
            const colorSame =
              !mItem.color || !pItem.color || isColorMatch(mItem.color, pItem.color);
            const sizeSame = !mSize || !pItem.size || normalizeSizeKey(pItem.size) === mSize;
            return titleSame && colorSame && sizeSame;
          }) ??
          pool.find((pItem) => {
            if (usedIds.has(pItem.id)) return false;
            if (!isMergeTargetItem(pItem, manual.orderCode)) return false;
            const colorSame = Boolean(
              mItem.color && pItem.color && isColorMatch(mItem.color, pItem.color),
            );
            const sizeSame = Boolean(mSize && pItem.size && normalizeSizeKey(pItem.size) === mSize);
            return colorSame && sizeSame;
          });

        if (candidate) {
          usedIds.add(candidate.id);
          pairs.push({ manualItem: mItem, parentItem: candidate });
        }
      }
      return pairs;
    };

    let matchedPairs = matchItemsAgainstPool(parent.items);
    // If 1 multi-item MANUAL order (e.g. 19831287.39300) spans 2+ same-address Shopify orders
    // (e.g. #TM39498 + #TM39499), try matching 100% of its items across all eligible parents!
    if (
      matchedViaFallback &&
      multiParentsForManual.length >= 2 &&
      activeManualItems.length >= 2 &&
      matchedPairs.length < activeManualItems.length
    ) {
      const multiPairs = matchItemsAgainstPool(multiParentsForManual.flatMap((o) => o.items));
      if (multiPairs.length === activeManualItems.length) {
        matchedPairs = multiPairs;
      }
    }

    if (matchedPairs.length === 0) continue;
    // When matching by recipient fallback (no explicit originalOrderCode / Order ID tag),
    // never partially merge 1 of 2 items from a multi-item manual order onto a different order.
    if (
      matchedViaFallback &&
      activeManualItems.length >= 2 &&
      matchedPairs.length < activeManualItems.length
    ) {
      continue;
    }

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
        const parentHasValidCost =
          parentItem.totalCost !== null &&
          Number(parentItem.totalCost) > 0 &&
          (parentItem.costSource === "MANUAL" || parentItem.costSource === "MERCHIZE_API");
        const nextStatus =
          parentItem.status === FfmItemStatus.TRACKING_UPDATED
            ? FfmItemStatus.TRACKING_UPDATED
            : manualItem.status !== FfmItemStatus.NEW
              ? manualItem.status
              : parentItem.status;

        await tx.ffmOrderItem.update({
          where: { id: parentItem.id },
          data: {
            ...(manualItem.factoryId && manualItem.factoryCode && !parentItem.factoryCode
              ? { factoryId: manualItem.factoryId, factoryCode: manualItem.factoryCode }
              : {}),
            status: nextStatus,
            ...(manualItem.trackingNumber && !parentItem.trackingNumber
              ? { trackingNumber: manualItem.trackingNumber }
              : {}),
            ...(manualItem.imageUrl && !parentItem.imageUrl
              ? { imageUrl: manualItem.imageUrl }
              : {}),
            ...(hasManualCost && !parentHasValidCost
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
      item.costSource !== "MERGED_PLACEHOLDER" &&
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
