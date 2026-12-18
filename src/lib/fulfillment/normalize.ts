/**
 * Pure normalization & parsing functions ported from Tool FF Apps Script
 * (FF_Syncs.gs, CKF_Push.gs, MERCH_Push.gs, INK_Sync.gs, Mã.gs).
 */

export interface FactoryAliasTarget {
  id?: string;
  code: string;
  label: string;
  sheetLabel: string;
  aliases: string[];
}

export const SKIP_SHOPIFY_ITEM_RE = /insurance|delivery guarantee|shipping protection|^tips?$/i;
export const CKF_TITLE_END_RE =
  /(blouse|quilted tote bag|quilt|dress|bedding set|long sleeve v-neck|tunic)$/i;
const CKF_AOP_34_TEE_RE = /3\/4 sleeve t-shirt$/i;
const PRINTIFY_NUMERIC_SKU_RE = /^\d{10,}/;
export const MERCHIZE_KIND_RE =
  /(ornament|suncatcher)s?(\s*-?\s*(ver(sion)?\.?\s*\d+|option\s*[\w.]+|style\s*[\w.]+|\([^)]*\)))?$/i;
export const PERSONALIZED_RE = /personali[sz]ed|custom name/i;
export const YANWEN_UL_RE = /^[A-Z]{2}\d{9}[A-Z]{2}$/;
export const RESHIP_ORDER_RE = /(\d(r|re|rs)|-(\d{1,2}|rs|re))$/i;
export const SIZE_TOKEN_RE =
  /^(XXS|XS|S|M|L|XL|XXL|XXXL|[2-6]XL|\d+(?:\.\d+)?\s*(?:"|''|in(?:ch|ches)?)?\s*[xX×]\s*\d+(?:\.\d+)?(?:\s*(?:"|''|in(?:ch|ches)?)?\s*[xX×]\s*\d+(?:\.\d+)?)?(?:\s*(?:in|inch|inches|"|''))?|one size)$/i;

export function normText(input: string | null | undefined): string {
  return String(input ?? "")
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function normAlnum(input: string | null | undefined): string {
  return String(input ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeOrderCode(raw: string | null | undefined): string {
  return String(raw ?? "")
    .trim()
    .replace(/^#/, "")
    .toUpperCase();
}

export function extractOrderNumberInt(raw: string | null | undefined): number {
  const s = String(raw ?? "").trim();
  // Printify manual dot-code orders (`19831287.39307`): use the trailing sequence number (`39307`),
  // not the 8-digit Printify shop ID (`19831287`), so manual orders don't hijack order-number sorting.
  const dotMatch = s.match(/^\d+\.(\d+)$/);
  if (dotMatch) return Number(dotMatch[1]);
  const m = s.match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

export function isReshipOrderCode(raw: string | null | undefined): boolean {
  return RESHIP_ORDER_RE.test(normalizeOrderCode(raw));
}

export function isSkipShopifyItem(title: string | null | undefined): boolean {
  return SKIP_SHOPIFY_ITEM_RE.test(String(title ?? "").trim());
}

export function isPrintifyNumericSku(sku: string | null | undefined): boolean {
  return PRINTIFY_NUMERIC_SKU_RE.test(String(sku ?? "").trim());
}

export function isCkfAutoTitle(
  title: string | null | undefined,
  opts?: { sku?: string | null; color?: string | null },
): boolean {
  const parsed = parseItemTitle(title ?? "");
  if (CKF_TITLE_END_RE.test(parsed.parsedTitle)) return true;
  if (CKF_AOP_34_TEE_RE.test(parsed.parsedTitle)) {
    const sku = opts?.sku?.trim() || "";
    const color = (opts?.color ?? parsed.color ?? "").trim();
    const isVerOrEmptyColor = !color || /\b(ver|dark|light)\b/i.test(color);
    return !sku && isVerOrEmptyColor;
  }
  return false;
}

export function detectMerchizeKind(
  title: string | null | undefined,
): "Ornament" | "Suncatcher" | null {
  const parsed = parseItemTitle(title ?? "");
  const m = parsed.parsedTitle.match(MERCHIZE_KIND_RE);
  if (!m) return null;
  return m[1].toLowerCase() === "suncatcher" ? "Suncatcher" : "Ornament";
}

export function isPersonalizedItem(
  title: string | null | undefined,
  personalizeText?: string | null,
): boolean {
  if (personalizeText && personalizeText.trim().length > 0) return true;
  return PERSONALIZED_RE.test(String(title ?? ""));
}

/**
 * Resolve any raw factory string (from InkHub, Sheet B column, or user input)
 * into a canonical factory from `factories`.
 */
export function resolveFactory<T extends FactoryAliasTarget>(
  raw: string | null | undefined,
  factories: T[],
): T | null {
  const needle = normText(raw);
  if (!needle) return null;
  const stripped = needle.replace(/^ff\s+/, "").trim();

  for (const f of factories) {
    if (normText(f.code) === needle || normText(f.code) === stripped) return f;
    if (normText(f.label) === needle || normText(f.label) === stripped) return f;
    if (normText(f.sheetLabel) === needle) return f;
    for (const alias of f.aliases) {
      const na = normText(alias);
      if (na === needle || na === stripped) return f;
    }
  }
  return null;
}

/**
 * Parse Shopify/FFM item string like:
 *   "Patchwork Celebration Blouse - Navy / 2XL"
 *   "Personalized Floral Suncatcher - 10 x 10 inch"
 *   "Quilted Tote Bag - 18x14"
 */
export function parseItemTitle(raw: string): {
  parsedTitle: string;
  color: string | null;
  size: string | null;
} {
  const trimmed = String(raw ?? "").trim();
  const dashIdx = trimmed.lastIndexOf(" - ");
  if (dashIdx < 0) {
    return { parsedTitle: trimmed, color: null, size: null };
  }

  const parsedTitle = trimmed.slice(0, dashIdx).trim();
  const variantPart = trimmed.slice(dashIdx + 3).trim();
  const parts = variantPart
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) {
    return { parsedTitle, color: null, size: null };
  }

  if (parts.length === 1) {
    if (SIZE_TOKEN_RE.test(parts[0])) {
      return { parsedTitle, color: null, size: parts[0] };
    }
    return { parsedTitle, color: parts[0], size: null };
  }

  // Usually "Color / Size", occasionally "Size / Color"
  const last = parts[parts.length - 1];
  const first = parts[0];
  if (SIZE_TOKEN_RE.test(last)) {
    return {
      parsedTitle,
      color: parts.slice(0, -1).join(" / "),
      size: last,
    };
  }
  if (SIZE_TOKEN_RE.test(first)) {
    return {
      parsedTitle,
      color: parts.slice(1).join(" / "),
      size: first,
    };
  }
  return {
    parsedTitle,
    color: first,
    size: parts.slice(1).join(" / "),
  };
}

/**
 * Normalize dimension sizes like "4 x 4 inch", "4.5 x 4.5 in", "10 X 10" -> "4x4", "4.5x4.5", "10x10".
 */
export function normalizeSizeKey(size: string | null | undefined): string {
  const raw = String(size ?? "").trim();
  const dim = raw.match(/(\d+(?:\.\d+)?)\s*(?:"|''|in(?:ch|ches)?)?\s*[xX×]\s*(\d+(?:\.\d+)?)/i);
  if (dim) {
    return `${Number(dim[1])}x${Number(dim[2])}`;
  }
  return normText(raw).toUpperCase();
}

const CKF_INCH_CM: Record<number, number> = {
  14: 35,
  15: 38,
  16: 40,
  17: 43,
  18: 45,
  55: 140,
  60: 152,
  70: 177,
  80: 203,
  90: 228,
  104: 264,
};

const CKF_KNOWN_CM_SIZES = new Set([
  "38x35",
  "43x40",
  "140x152",
  "152x177",
  "178x203",
  "203x228",
  "228x264",
]);

/**
 * Map inch size for CKF quilts/bags to cm (ported faithfully from CKF_Push.gs `ckfInchToCkfSize_`):
 * e.g. `15" x 14" x 4"` -> `38x35`, `17'' x 16'' x 4''` -> `43x40`, `80'' x 90''` -> `203x228`.
 * Already-cm sizes (e.g. `38x35`, `203x228`) are preserved as-is.
 */
export function inchToCkfSize(size: string | null | undefined): string {
  const s = String(size ?? "").trim();
  if (!s) return "";
  const m = s.match(/(\d+(?:\.\d+)?)\s*(?:"|''|in(?:ch|ches)?)?\s*[xX×]\s*(\d+(?:\.\d+)?)/i);
  if (!m) return s;
  const w = Number(m[1]);
  const h = Number(m[2]);
  const rawPair = `${w}x${h}`;
  const hasInchMark = /(?:"|''|\bin(?:ch|ches)?\b)/i.test(s);
  if (!hasInchMark && (CKF_KNOWN_CM_SIZES.has(rawPair) || w >= 100 || h >= 100)) {
    return rawPair;
  }
  const toCm = (v: number) => CKF_INCH_CM[v] ?? Math.floor(v * 2.54);
  return `${toCm(w)}x${toCm(h)}`;
}

/**
 * Resolves an item's effective size, self-healing older DB rows where inch dimensions
 * like `4" x 4"` were previously stored in `color` instead of `size`.
 */
export function resolveItemSize(item: {
  size: string | null | undefined;
  color?: string | null | undefined;
  itemTitle?: string | null | undefined;
}): string {
  const direct = String(item.size ?? "").trim();
  if (direct) return direct;
  const colorRaw = String(item.color ?? "").trim();
  if (colorRaw && SIZE_TOKEN_RE.test(colorRaw)) return colorRaw;
  if (item.itemTitle) {
    const parsed = parseItemTitle(item.itemTitle);
    if (parsed.size) return parsed.size;
  }
  return "";
}

function isSingleColorMatch(a: string, b: string): boolean {
  const na = normAlnum(a);
  const nb = normAlnum(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  const stripHeather = (x: string) =>
    x
      .replace(/\b(heather|solid|dark|light|vintage)\b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const sa = stripHeather(na);
  const sb = stripHeather(nb);
  return Boolean(sa && sb && (sa === sb || sa.includes(sb) || sb.includes(sa)));
}

export function isColorMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const rawA = String(a ?? "").trim();
  const rawB = String(b ?? "").trim();
  if (!rawA || !rawB) return false;

  const hasSlashA = rawA.includes("/");
  const hasSlashB = rawB.includes("/");
  // Two-tone colors (e.g. "WHITE/ NAVY" on 3200 Raglan) must NEVER match single-tone colors
  // (e.g. "Heather Navy", "Navy", "White" on regular T-shirts).
  if (hasSlashA !== hasSlashB) return false;
  if (hasSlashA && hasSlashB) {
    const partsA = rawA
      .split("/")
      .map((p) => p.trim())
      .filter(Boolean);
    const partsB = rawB
      .split("/")
      .map((p) => p.trim())
      .filter(Boolean);
    if (partsA.length !== partsB.length || partsA.length === 0) return false;
    return partsA.every((pa, idx) => isSingleColorMatch(pa, partsB[idx]));
  }

  return isSingleColorMatch(rawA, rawB);
}

export interface ParsedInkhubSku {
  raw: string;
  style: string;
  color: string;
  size: string;
  qty: number;
}

/**
 * Parse InkHub SKUs cell such as:
 *   "3001-HEATHER TEAM PURPLE-2XL x1"
 *   "2400-WHITE-L x1; 1717-BERRY-M x2"
 */
export function parseInkhubSkus(skuCell: string | null | undefined): ParsedInkhubSku[] {
  const chunks = String(skuCell ?? "")
    .split(/[;\n]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  const out: ParsedInkhubSku[] = [];
  for (const raw of chunks) {
    const qtyMatch = raw.match(/\s+x\s*(\d+)\s*$/i);
    const qty = qtyMatch ? Math.max(1, Number(qtyMatch[1])) : 1;
    const core = qtyMatch ? raw.slice(0, qtyMatch.index).trim() : raw;
    const segments = core
      .split("-")
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length >= 3) {
      const style = segments[0];
      const last = segments[segments.length - 1];
      const second = segments[1];
      const isDimOrSize = (token: string) =>
        SIZE_TOKEN_RE.test(token) ||
        /\d+(?:\.\d+)?\s*(?:"|''|in(?:ch|ches)?)?\s*[xX×]\s*\d+(?:\.\d+)?/i.test(token);
      if (!isDimOrSize(last) && isDimOrSize(second)) {
        // Handles tote bags / pillows / blankets formatted as `<style>-<size>-<color>`
        // e.g. `Q1300-18" X 14" X 4.5"-NATURAL`
        const size = second;
        const color = segments.slice(2).join("-");
        out.push({ raw, style, color, size, qty });
      } else {
        const size = last;
        const color = segments.slice(1, -1).join("-");
        out.push({ raw, style, color, size, qty });
      }
    } else if (segments.length === 2) {
      out.push({ raw, style: segments[0], color: "", size: segments[1], qty });
    } else {
      out.push({ raw, style: core, color: "", size: "", qty });
    }
  }
  return out;
}

export interface ClassifiedTracking {
  carrier: string;
  lastMileNo: string;
  trackingUrl: string;
}

export function normalizeLastMileNumber(raw: string | null | undefined): string {
  const s = String(raw ?? "")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (!s) return "";
  // USPS IMpb barcode on Yanwen: 420 + ZIP5[+4] + 20..30-digit USPS number starting with 9
  const impb = s.match(/^420\d{5}(?:\d{4})?(9\d{19,29})$/);
  if (impb) return impb[1];
  // Yanwen Express last-mile
  if (/^YWE[A-Z0-9]{8,24}$/.test(s)) return s;
  // Plain USPS (20..30 digits starting with 9, e.g. 92..., 93..., 94..., 95..., 96...)
  if (/^9\d{19,29}$/.test(s)) return s;
  // UniUni
  if (/^UU[A-Z0-9]{10,24}$/.test(s)) return s;
  // GOFO Express
  if (/^GFUS[A-Z0-9]{10,24}$/.test(s)) return s;
  // SpeedX
  if (/^SPX[A-Z0-9]{10,24}$/.test(s)) return s;
  // PiggyShip
  if (/^PG[A-Z0-9]{10,24}$/.test(s)) return s;
  // OnTrac / LaserShip
  if (/^1LS[A-Z0-9]{10,22}$/.test(s)) return s;
  // UPS
  if (/^1Z[A-Z0-9]{16}$/.test(s)) return s;
  return "";
}

export function extractLastMileFromText(text: string | null | undefined): string {
  const raw = String(text ?? "").trim();
  if (!raw) return "";

  const direct = normalizeLastMileNumber(raw);
  if (direct) return direct;

  // Embedded USPS IMpb barcode: 420 + ZIP5[+4] + 20..30-digit 9...
  // Use digit lookaround instead of \b so labels without spaces (e.g. "USPS:420..." or Chinese prefix) still match.
  const impb = raw.match(/(?<!\d)420\d{5}(?:\d{4})?(9\d{19,29})(?!\d)/);
  if (impb) return impb[1];

  // Embedded Yanwen Express, plain USPS, UniUni, GOFO, SpeedX, PiggyShip, OnTrac/LaserShip, UPS
  const embedded = raw.match(
    /(?<![A-Z0-9])(YWE[A-Z0-9]{8,24}|9\d{19,29}|UU[A-Z0-9]{10,24}|GFUS[A-Z0-9]{10,24}|SPX[A-Z0-9]{10,24}|PG[A-Z0-9]{10,24}|1LS[A-Z0-9]{10,22}|1Z[A-Z0-9]{16})(?![A-Z0-9])/i,
  );
  if (embedded) return embedded[1].toUpperCase();

  return "";
}

export function classifyTrackingCarrier(
  lastMileNo: string,
  providerHint?: string | null,
): ClassifiedTracking {
  const clean =
    normalizeLastMileNumber(lastMileNo) ||
    String(lastMileNo ?? "")
      .trim()
      .toUpperCase();
  if (/^YWE[A-Z0-9]+/i.test(clean)) {
    return {
      carrier: "Yanwen Express",
      lastMileNo: clean,
      trackingUrl: `https://www.yanwenexpress.com/tracking.html?label=${encodeURIComponent(clean)}`,
    };
  }
  if (/^9\d{19,29}$/.test(clean)) {
    return {
      carrier: "USPS",
      lastMileNo: clean,
      trackingUrl: "",
    };
  }
  const hint = normText(providerHint);
  if (hint.includes("usps")) {
    return { carrier: "USPS", lastMileNo: clean, trackingUrl: "" };
  }
  if (hint.includes("yanwen")) {
    return {
      carrier: "Yanwen Express",
      lastMileNo: clean,
      trackingUrl: `https://www.yanwenexpress.com/tracking.html?label=${encodeURIComponent(clean)}`,
    };
  }
  if (hint.includes("uniuni") || /^UU[A-Z0-9]/i.test(clean)) {
    return { carrier: "UniUni", lastMileNo: clean, trackingUrl: "" };
  }
  if (hint.includes("gofo") || /^GFUS/i.test(clean)) {
    return { carrier: "GOFO", lastMileNo: clean, trackingUrl: "" };
  }
  if (hint.includes("speedx") || /^SPX/i.test(clean)) {
    return { carrier: "SpeedX", lastMileNo: clean, trackingUrl: "" };
  }
  if (hint.includes("piggy") || /^PG[A-Z0-9]/i.test(clean)) {
    return { carrier: "PiggyShip", lastMileNo: clean, trackingUrl: "" };
  }
  if (hint.includes("ontrac") || hint.includes("lasership") || /^1LS/i.test(clean)) {
    return { carrier: "OnTrac", lastMileNo: clean, trackingUrl: "" };
  }
  if (hint.includes("fedex")) {
    return { carrier: "FedEx", lastMileNo: clean, trackingUrl: "" };
  }
  if (hint.includes("ups") || /^1Z[A-Z0-9]{16}$/.test(clean)) {
    return { carrier: "UPS", lastMileNo: clean, trackingUrl: "" };
  }
  return {
    carrier: providerHint?.trim() || "Other",
    lastMileNo: clean,
    trackingUrl: "",
  };
}

export interface ParsedYanwenResult {
  yanwenNo: string;
  lastMileNo: string;
  carrier: string;
  trackingUrl: string;
  status: string;
}

export interface ParsedYanwenBlock {
  yanwenNo: string;
  lastMileNo: string;
  carrier: string;
  trackingUrl: string;
  status: string;
}

/**
 * Parse raw Ctrl+A / Ctrl+C text pasted from Yanwen tracking website (all blocks,
 * including rows that have a status update even before a US last-mile number is assigned).
 * Ported faithfully from Mã.gs `parseYanwenText_` + `normalizeLastMile_`, including
 * USPS IMpb barcodes (`420 + ZIP5[+4] + 22-digit 9...`) and tab-separated cells.
 */
export function parseYanwenPasteDetailed(rawText: string): ParsedYanwenBlock[] {
  const tokens = String(rawText ?? "")
    .replace(/\r/g, "")
    .split(/\n|\t/)
    .map((l) => l.trim())
    .filter(Boolean);

  const blocks = new Map<string, ParsedYanwenBlock>();
  let currentUl: string | null = null;

  const statusRe =
    /\b(Delivered|In Transit|In Transportation|Info Received|Out for Delivery|Exception|Undelivered|Pick Up|Returned|Not Found|End of Tracking)\b/i;

  for (const token of tokens) {
    const ulMatch = token.match(/(?<![A-Z0-9])([A-Z]{2}\d{9}[A-Z]{2})(?![A-Z0-9])/i);
    if (ulMatch) {
      currentUl = ulMatch[1].toUpperCase();
      if (!blocks.has(currentUl)) {
        blocks.set(currentUl, {
          yanwenNo: currentUl,
          lastMileNo: "",
          carrier: "",
          trackingUrl: "",
          status: "",
        });
      }
      // If the token only contained the UL number, move on to the next token
      if (token.toUpperCase() === currentUl) continue;
    }

    if (!currentUl) continue;
    const rec = blocks.get(currentUl);
    if (!rec) continue;

    if (!rec.lastMileNo) {
      const lm = extractLastMileFromText(token);
      if (lm && lm !== currentUl) {
        const classified = classifyTrackingCarrier(lm, token);
        rec.lastMileNo = classified.lastMileNo;
        rec.carrier = classified.carrier;
        rec.trackingUrl = classified.trackingUrl;
      }
    }

    if (!rec.status) {
      const stMatch = token.match(statusRe);
      if (stMatch) {
        rec.status = stMatch[1];
      }
    }
  }

  for (const rec of blocks.values()) {
    if (rec.lastMileNo && !rec.status) {
      rec.status = "In Transit";
    }
  }

  return Array.from(blocks.values());
}

/**
 * Parse raw Ctrl+A / Ctrl+C text pasted from Yanwen tracking website.
 * Returns entries that have a valid US last-mile tracking number (USPS / Yanwen Express / UniUni / UPS).
 */
export function parseYanwenPasteText(rawText: string): ParsedYanwenResult[] {
  return parseYanwenPasteDetailed(rawText).filter((b) => Boolean(b.lastMileNo));
}

/**
 * Format a Date into YYYY-MM in America/Los_Angeles timezone (matches FFM_Syncs.gs MONTH_TZ).
 */
export function toLosAngelesMonth(date: Date): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
  });
  return fmt.format(date); // YYYY-MM
}
