/**
 * Color Name → Hex mapping for Printify colors
 *
 * Usage:
 * - Catalog API: mapping raw Printify variant color names to hex
 * - Template list: enriching stored StoreColor hex when it's wrong
 * - Wizard: displaying correct color swatches
 *
 * Priority: PrintifyVariantCache hex > this fallback map > #CCCCCC
 */

const COLOR_MAP: Record<string, string> = {
  // ── Neutrals ──
  white: "#FFFFFF",
  black: "#111111",
  grey: "#808080",
  gray: "#808080",
  "light grey": "#D3D3D3",
  "light gray": "#D3D3D3",
  charcoal: "#36454F",
  "ash grey": "#B2BEB5",
  "heavy metal": "#545454",
  natural: "#F5F5DC",
  cream: "#FFFDD0",
  sand: "#C2B280",
  tan: "#D2B48C",
  brown: "#8B4513",
  "dark chocolate": "#3B2F2F",
  "sport grey": "#9B9B9B",
  "dark heather": "#414141",
  "heather grey": "#9B9B9B",
  "heather gray": "#9B9B9B",
  "athletic heather": "#9B9B9B",
  heather: "#B7C9E2",
  "dark grey heather": "#4A4A4A",
  // ── Comfort Colors 1717 & Extended Neutrals/Earth ──
  pepper: "#3C3A38",
  graphite: "#4B4E53",
  granite: "#686B6E",
  cinder: "#4F4B4A",
  shadow: "#4F5459",
  slate: "#556270",
  espresso: "#3E2B23",
  chocolate: "#4B3328",
  mocha: "#5C4438",
  driftwood: "#7E6E5E",
  hemp: "#6F735E",
  ivory: "#F5F2E6",
  ash: "#D8D9D6",
  "ice grey": "#D8D8D8",
  "ice gray": "#D8D8D8",
  putty: "#CFC7B8",
  sandstone: "#C8B9A6",
  khaki: "#C3B397",
  // ── Blues ──
  navy: "#131E3A",
  "true navy": "#1C2841",
  midnight: "#25334C",
  "midnight navy": "#131E3A",
  "heather navy": "#2B3A5C",
  "royal blue": "#4169E1",
  royal: "#4169E1",
  cobalt: "#234B8E",
  sapphire: "#1C5C8C",
  blue: "#0000FF",
  "blue jean": "#485E75",
  denim: "#3B526B",
  "washed denim": "#4A627A",
  "flo blue": "#4E6C99",
  "mystic blue": "#3E5673",
  "china blue": "#3D5B78",
  "topaz blue": "#2E6F8E",
  "lagoon blue": "#2C6B7C",
  peacock: "#1F5E6B",
  chambray: "#B6C9DA",
  periwinkle: "#B1BCE0",
  hydrangea: "#A8B9DC",
  "light blue": "#ADD8E6",
  "dusty blue": "#6B8FAD",
  "baby blue": "#89CFF0",
  "carolina blue": "#56A0D3",
  "steel blue": "#4682B4",
  "slate blue": "#6A5ACD",
  "sky blue": "#87CEEB",
  "ice blue": "#D6ECF0",
  indigo: "#4B0082",
  // ── Reds ──
  red: "#C41E3A",
  "cardinal red": "#8A0303",
  "dark red": "#8B0000",
  maroon: "#800000",
  crimson: "#DC143C",
  scarlet: "#FF2400",
  berry: "#8E4585",
  wine: "#722F37",
  burgundy: "#800020",
  garnet: "#6B1D2A",
  oxblood: "#4A1A22",
  brick: "#7B3432",
  chili: "#9A2A2A",
  paprika: "#9E3C2B",
  cinnamon: "#7D4533",
  terracotta: "#9E4F3B",
  yam: "#A8572B",
  crunchberry: "#9E445A",
  watermelon: "#B84255",
  // ── Greens ──
  green: "#008000",
  "forest green": "#228B22",
  forest: "#228B22",
  moss: "#3E4A35",
  spruce: "#2D4C46",
  "blue spruce": "#365359",
  cypress: "#3B4D3B",
  bay: "#4B6352",
  emerald: "#1D5C43",
  "island green": "#2E7D6B",
  "kelly green": "#4CBB17",
  "irish green": "#008000",
  "military green": "#4B5320",
  "dark green": "#006400",
  olive: "#808000",
  sage: "#BCB88A",
  "heather forest": "#2E5A3A",
  mint: "#98FF98",
  "chalky mint": "#A9D3C0",
  "light green": "#B4D6B2",
  celadon: "#B6CBB5",
  "leaf green": "#4DBD33",
  "lime green": "#32CD32",
  lime: "#00FF00",
  "army green": "#4B5320",
  // ── Purples / Mauve ──
  purple: "#800080",
  "purple rush": "#7851A9",
  grape: "#4F335C",
  eggplant: "#3D2645",
  amethyst: "#6A4B7A",
  mauve: "#E0B0FF",
  "heather mauve": "#C68EA3",
  lilac: "#C8A2C8",
  lavender: "#E6E6FA",
  orchid: "#D5B4CE",
  plum: "#8E4585",
  violet: "#6D5482",
  "dusty purple": "#8B668B",
  magenta: "#FF00FF",
  // ── Pinks ──
  pink: "#FFC0CB",
  "light pink": "#FFB6C1",
  blossom: "#F2C6CE",
  peony: "#EAB5C1",
  flamingo: "#F29DA5",
  "bright salmon": "#F48C7F",
  "hot pink": "#FF69B4",
  "dusty pink": "#DCAE96",
  blush: "#DE5D83",
  rose: "#FF007F",
  "dusty rose": "#DCAE96",
  salmon: "#FA8072",
  // ── Oranges / Yellows ──
  orange: "#FFA500",
  "burnt orange": "#CC5500",
  coral: "#FF7F50",
  melon: "#F3A683",
  mango: "#F5B762",
  peach: "#FFE5B4",
  gold: "#FFD700",
  yellow: "#FFFF00",
  butter: "#F3E29F",
  banana: "#F5E592",
  citrus: "#E8DC7D",
  mustard: "#FFDB58",
  "daisy yellow": "#FFF700",
  sunset: "#FAD6A5",
  // ── Teals / Cyans ──
  teal: "#008080",
  turquoise: "#40E0D0",
  cyan: "#00FFFF",
  aqua: "#00FFFF",
  "sea foam": "#93E9BE",
  seafoam: "#9ED2C5",
  "island reef": "#9AD8CC",
  "sea green": "#2E8B57",
};

const PREFIXES_TO_STRIP = ["solid ", "vintage ", "heather ", "neon ", "antique "];

const FUZZY_BASE_COLORS = [
  "black", "white", "midnight", "navy", "pepper", "espresso", "charcoal",
  "graphite", "denim", "indigo", "crimson", "burgundy", "wine", "grape",
  "red", "royal", "green", "forest", "moss", "spruce", "maroon", "purple",
  "mauve", "orange", "yellow", "grey", "gray", "brown", "blue", "pink",
  "coral", "teal", "olive", "gold", "cream", "ivory", "butter", "blossom",
  "lavender", "salmon", "mint", "sage", "plum", "berry", "slate", "sand",
];

/**
 * Convert a Printify color name to hex.
 * Uses exact match → prefix stripping → fuzzy substring → #CCCCCC fallback.
 */
export function colorToHex(colorName: string): string {
  const key = colorName.toLowerCase().trim();

  // 1. Exact match
  if (COLOR_MAP[key]) return COLOR_MAP[key];

  // 2. Strip common Printify prefixes and try again
  for (const prefix of PREFIXES_TO_STRIP) {
    if (key.startsWith(prefix)) {
      const strippedKey = key.slice(prefix.length).trim();
      if (COLOR_MAP[strippedKey]) return COLOR_MAP[strippedKey];
    }
  }

  // 3. Fuzzy search — if key contains a known base color word
  for (const base of FUZZY_BASE_COLORS) {
    if (key.includes(base)) {
      return COLOR_MAP[base];
    }
  }

  // 4. Default fallback
  return "#CCCCCC";
}

/** Check if a hex is a known fallback/placeholder (wrong data) */
const FALLBACK_HEXES = new Set(["#CCCCCC", "#EEEEEE", "#cccccc", "#eeeeee"]);
export function isPlaceholderHex(hex: string | null | undefined): boolean {
  return !hex || FALLBACK_HEXES.has(hex);
}

/**
 * Enrich a color hex — if the stored hex is a placeholder,
 * replace it with the best available hex from the color name.
 */
export function enrichColorHex(name: string, storedHex: string): string {
  if (isPlaceholderHex(storedHex)) {
    return colorToHex(name);
  }
  return storedHex;
}
