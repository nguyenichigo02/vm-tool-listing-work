export interface GmailLabelColorPreset {
  id: string;
  label: string;
  backgroundColor: string;
  textColor: string;
  dotColor: string;
}

/**
 * Gmail-inspired 24-color label palette with high-contrast text pairs.
 * Every preset pairs a soft pill background with an accessible foreground text
 * color and a vivid sidebar dot color.
 */
export const GMAIL_LABEL_COLOR_PALETTE: readonly GmailLabelColorPreset[] = [
  { id: "berry", label: "Berry", backgroundColor: "#fce8e6", textColor: "#a50e0e", dotColor: "#d93025" },
  { id: "coral", label: "Coral", backgroundColor: "#fad2cf", textColor: "#8c1d18", dotColor: "#ea4335" },
  { id: "tangerine", label: "Tangerine", backgroundColor: "#feefc3", textColor: "#b06000", dotColor: "#f29900" },
  { id: "amber", label: "Amber", backgroundColor: "#fef7e0", textColor: "#8f4f00", dotColor: "#fbbc04" },
  { id: "lime", label: "Lime", backgroundColor: "#e6f4ea", textColor: "#137333", dotColor: "#1e8e3e" },
  { id: "mint", label: "Mint", backgroundColor: "#ceead6", textColor: "#0d652d", dotColor: "#34a853" },
  { id: "teal", label: "Teal", backgroundColor: "#e4f7fb", textColor: "#007b83", dotColor: "#12b5cb" },
  { id: "sky", label: "Sky", backgroundColor: "#d2e3fc", textColor: "#174ea6", dotColor: "#1a73e8" },
  { id: "cobalt", label: "Cobalt", backgroundColor: "#e8f0fe", textColor: "#1967d2", dotColor: "#4285f4" },
  { id: "indigo", label: "Indigo", backgroundColor: "#e8eaf6", textColor: "#3949ab", dotColor: "#5c6bc0" },
  { id: "lavender", label: "Lavender", backgroundColor: "#f3e8fd", textColor: "#7627bb", dotColor: "#9334e6" },
  { id: "plum", label: "Plum", backgroundColor: "#fde7f3", textColor: "#9c166b", dotColor: "#e52592" },
  { id: "crimson-bold", label: "Crimson", backgroundColor: "#d93025", textColor: "#ffffff", dotColor: "#d93025" },
  { id: "orange-bold", label: "Orange", backgroundColor: "#e8710a", textColor: "#ffffff", dotColor: "#e8710a" },
  { id: "gold-bold", label: "Gold", backgroundColor: "#f9ab00", textColor: "#202124", dotColor: "#f9ab00" },
  { id: "emerald-bold", label: "Emerald", backgroundColor: "#188038", textColor: "#ffffff", dotColor: "#188038" },
  { id: "cyan-bold", label: "Cyan", backgroundColor: "#007b83", textColor: "#ffffff", dotColor: "#007b83" },
  { id: "blue-bold", label: "Blue", backgroundColor: "#1a73e8", textColor: "#ffffff", dotColor: "#1a73e8" },
  { id: "purple-bold", label: "Purple", backgroundColor: "#8430ce", textColor: "#ffffff", dotColor: "#8430ce" },
  { id: "magenta-bold", label: "Magenta", backgroundColor: "#d01884", textColor: "#ffffff", dotColor: "#d01884" },
  { id: "slate", label: "Slate", backgroundColor: "#e8eaed", textColor: "#3c4043", dotColor: "#5f6368" },
  { id: "charcoal", label: "Charcoal", backgroundColor: "#3c4043", textColor: "#ffffff", dotColor: "#3c4043" },
  { id: "olive", label: "Olive", backgroundColor: "#f0f4c3", textColor: "#556b2f", dotColor: "#827717" },
  { id: "brown", label: "Brown", backgroundColor: "#efebe9", textColor: "#5d4037", dotColor: "#795548" },
] as const;

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export function isValidHexColor(value: string | null | undefined): value is string {
  return typeof value === "string" && HEX_COLOR_PATTERN.test(value.trim());
}

/**
 * Deterministic hash so unlabeled/uncolored Gmail labels automatically receive
 * distinct, readable Gmail-style colors across sessions without DB backfill.
 */
function hashLabelName(name: string): number {
  const normalized = name.normalize("NFKC").trim().toLocaleLowerCase("en-US");
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

const AUTO_COLOR_PRESETS = GMAIL_LABEL_COLOR_PALETTE.slice(0, 12);

export function resolveLabelColors(label: {
  name: string;
  backgroundColor?: string | null;
  textColor?: string | null;
}): { backgroundColor: string; textColor: string; dotColor: string; isCustom: boolean } {
  const bg = isValidHexColor(label.backgroundColor) ? label.backgroundColor.trim() : null;
  const fg = isValidHexColor(label.textColor) ? label.textColor.trim() : null;
  if (bg && fg) {
    const matchedPreset = GMAIL_LABEL_COLOR_PALETTE.find(
      (preset) =>
        preset.backgroundColor.toLowerCase() === bg.toLowerCase() &&
        preset.textColor.toLowerCase() === fg.toLowerCase(),
    );
    return {
      backgroundColor: bg,
      textColor: fg,
      dotColor: matchedPreset?.dotColor ?? (fg.toLowerCase() === "#ffffff" ? bg : fg),
      isCustom: true,
    };
  }
  const preset = AUTO_COLOR_PRESETS[hashLabelName(label.name) % AUTO_COLOR_PRESETS.length];
  return {
    backgroundColor: preset.backgroundColor,
    textColor: preset.textColor,
    dotColor: preset.dotColor,
    isCustom: false,
  };
}
