export type GateState = "pass" | "warn" | "fail";

export interface AutoQueueGates {
  dpi: GateState;
  trim: GateState;
  trademark: GateState;
  pair: GateState;
  mockup: GateState;
}

export type EvaluatedStatus = "READY_DRAFT" | "FLAGGED" | "BLOCKED";
export type ColorTone = "light" | "dark";
export type BatchColorMode = "replace" | "add" | "remove";

export const DEFAULT_TRADEMARK_BLACKLIST = [
  "disney",
  "nike",
  "marvel",
  "taylor swift",
  "nfl",
  "star wars",
  "pokemon",
];

export const PRINTIFY_MAX_VARIANTS = 100;

export interface PreflightInput {
  title: string;
  dpi?: number | null;
  minDpi?: number;
  selectedColors: string[];
  colorToneMap: Record<string, ColorTone>;
  hasDarkPair?: boolean;
  /** True when the sole design is a dark-shirt artwork (e.g. Ver_toi_...) with no light counterpart */
  isDarkOnly?: boolean;
  trademarkBlacklist?: string[];
  retailPriceUsd: number;
  costPriceUsd: number;
  minMarginUsd?: number;
  autoTrimmed?: boolean;
  blockPrintifyMockups?: boolean;
}

export interface PreflightResult {
  status: EvaluatedStatus;
  gates: AutoQueueGates;
  issueType: "trademark" | "low_dpi" | "missing_dark_pair" | "low_margin" | null;
  flaggedKeyword: string | null;
  issueMessage: string | null;
}

/**
 * Infer light/dark garment tone from hex brightness when StoreColor.colorGroup is "auto".
 */
export function inferToneFromHex(hex: string, colorGroup?: string | null): ColorTone {
  if (colorGroup === "light") return "light";
  if (colorGroup === "dark") return "dark";
  const clean = hex.replace("#", "").trim();
  if (clean.length !== 6) return "light";
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return "light";
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance >= 0.56 ? "light" : "dark";
}

export function computeMaxColorsForSizes(sizeCount: number): number {
  const safeSizes = Math.max(1, sizeCount);
  return Math.max(1, Math.floor(PRINTIFY_MAX_VARIANTS / safeSizes));
}

export function evaluatePreflightGates(input: PreflightInput): PreflightResult {
  const minDpi = input.minDpi ?? 200;
  const minMargin = input.minMarginUsd ?? 12;
  const blacklist = input.trademarkBlacklist ?? DEFAULT_TRADEMARK_BLACKLIST;

  const hitKeyword = blacklist.find((kw) => {
    const clean = kw.trim();
    if (!clean) return false;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`, "i").test(input.title);
  });

  const dpiOk = input.dpi == null || input.dpi >= minDpi;
  const hasDarkSelected = input.selectedColors.some(
    (c) => (input.colorToneMap[c] ?? "light") === "dark",
  );
  const hasLightSelected = input.selectedColors.some(
    (c) => (input.colorToneMap[c] ?? "light") === "light",
  );
  const pairOk =
    Boolean(input.hasDarkPair) ||
    input.selectedColors.length === 0 ||
    (input.isDarkOnly ? !hasLightSelected : !hasDarkSelected);
  const margin = input.retailPriceUsd - input.costPriceUsd;
  const marginOk = margin >= minMargin;

  const gates: AutoQueueGates = {
    dpi: dpiOk ? "pass" : "warn",
    trim: input.autoTrimmed === false ? "warn" : "pass",
    trademark: hitKeyword ? "fail" : "pass",
    pair: pairOk ? "pass" : "warn",
    mockup: input.blockPrintifyMockups === false ? "warn" : "pass",
  };

  if (hitKeyword) {
    return {
      status: "BLOCKED",
      gates,
      issueType: "trademark",
      flaggedKeyword: hitKeyword,
      issueMessage: `Phát hiện từ khóa bản quyền "${hitKeyword}" trong tiêu đề. Đã chặn publish lên Shopify.`,
    };
  }

  if (!dpiOk) {
    return {
      status: "FLAGGED",
      gates,
      issueType: "low_dpi",
      flaggedKeyword: null,
      issueMessage: `DPI ${input.dpi} < ${minDpi} — nguy cơ mờ khi in DTG. Khuyến nghị thay file độ phân giải cao hơn.`,
    };
  }

  if (!pairOk) {
    return {
      status: "FLAGGED",
      gates,
      issueType: "missing_dark_pair",
      flaggedKeyword: null,
      issueMessage: input.isDarkOnly
        ? "Chỉ có bản ver_toi (chưa có cặp ver_sang) nhưng đang chọn màu áo sáng. Nên lọc chỉ giữ màu áo tối."
        : "Chỉ có 1 bản design (chưa có cặp ver toi_) nhưng đang chọn màu áo tối. Nên lọc chỉ giữ màu áo sáng.",
    };
  }

  if (!marginOk) {
    return {
      status: "FLAGGED",
      gates,
      issueType: "low_margin",
      flaggedKeyword: null,
      issueMessage: `Lãi ước tính $${margin.toFixed(2)} thấp hơn ngưỡng tối thiểu $${minMargin.toFixed(2)}.`,
    };
  }

  return {
    status: "READY_DRAFT",
    gates,
    issueType: null,
    flaggedKeyword: null,
    issueMessage: null,
  };
}

export function sanitizeTrademarkTitle(title: string, keyword: string): string {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\b${escaped}(?:\\s+(?:inspired|style))?\\b`, "gi");
  return title
    .replace(pattern, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s\-—|]+|[\s\-—|]+$/g, "")
    .trim();
}

export function filterLightColors(
  colors: string[],
  colorToneMap: Record<string, ColorTone>,
  fallbackColors: string[] = [],
): string[] {
  const lightFromCurrent = colors.filter((c) => (colorToneMap[c] ?? "light") === "light");
  if (lightFromCurrent.length > 0) return lightFromCurrent;
  const lightFromFallback = fallbackColors.filter((c) => (colorToneMap[c] ?? "light") === "light");
  return lightFromFallback.length > 0 ? lightFromFallback.slice(0, 6) : colors.slice(0, 1);
}

export function filterDarkColors(
  colors: string[],
  colorToneMap: Record<string, ColorTone>,
  fallbackColors: string[] = [],
): string[] {
  const darkFromCurrent = colors.filter((c) => (colorToneMap[c] ?? "light") === "dark");
  if (darkFromCurrent.length > 0) return darkFromCurrent;
  const darkFromFallback = fallbackColors.filter((c) => (colorToneMap[c] ?? "light") === "dark");
  return darkFromFallback.length > 0 ? darkFromFallback.slice(0, 6) : colors.slice(0, 1);
}

export function applyBatchColorChange(
  currentColors: string[],
  pickedColors: string[],
  mode: BatchColorMode,
  maxColors: number,
): string[] {
  const cap = Math.max(1, maxColors);
  if (mode === "replace") {
    const unique = [...new Set(pickedColors)].slice(0, cap);
    return unique.length > 0 ? unique : currentColors.slice(0, cap);
  }
  if (mode === "add") {
    return [...new Set([...currentColors, ...pickedColors])].slice(0, cap);
  }
  // remove
  const removeSet = new Set(pickedColors);
  const remaining = currentColors.filter((c) => !removeSet.has(c));
  return remaining.length > 0 ? remaining : currentColors.slice(0, 1);
}
