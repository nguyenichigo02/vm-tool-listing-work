import type { Placement, PlacementData, PrintArea } from "../placement/types";
import { createEmptyPlacementData, setPlacementForView } from "../placement/views";

export type PrintifyGarmentType =
  | "T-Shirt"
  | "Comfort Colors"
  | "V-Neck"
  | "Long Sleeve"
  | "Sweatshirt"
  | "Hoodie";

export interface PrintifyProductTypeInput {
  productType?: string | null;
  blueprintTitle?: string | null;
  blueprintBrand?: string | null;
}

export interface PrintifyPlacementProfile {
  /** Artwork width / print-area width (the Printify editor's Scale). */
  scale: number;
  /** Artwork top-left / print-area size on the X axis. */
  left: number;
  /** Artwork top-left / print-area size on the Y axis. */
  top: number;
}

export interface PrintifyPlacementDesign {
  widthPx: number;
  heightPx: number;
}

export const PRINTIFY_PLACEMENT_PROFILES: Readonly<
  Record<PrintifyGarmentType, PrintifyPlacementProfile>
> = {
  "T-Shirt": { scale: 0.84, left: 0.0535, top: 0 },
  "Comfort Colors": { scale: 0.78, left: 0.11, top: 0 },
  "V-Neck": { scale: 0.65, left: 0.045, top: 0 },
  "Long Sleeve": { scale: 0.86, left: 0.1181, top: 0 },
  Sweatshirt: { scale: 0.83, left: 0.0475, top: 0 },
  Hoodie: { scale: 0.52, left: 0.1907, top: 0 },
};

export function resolvePrintifyGarmentType(
  input: PrintifyProductTypeInput,
): PrintifyGarmentType | null {
  const haystack = [input.productType, input.blueprintTitle, input.blueprintBrand]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (!haystack) return null;

  // Check specific names before generic shirt/sweatshirt matches.
  if (/comfort\s*colors?/.test(haystack)) return "Comfort Colors";
  if (/\bv[-\s]?neck\b|\bvee\s*neck\b/.test(haystack)) return "V-Neck";
  if (/\blong\s*[-\s]?sleeve\b/.test(haystack)) return "Long Sleeve";
  if (/\bhoodie\b|\bhooded\b|\bpullover\s+hood\b/.test(haystack)) return "Hoodie";
  if (/\bsweat\s*shirt\b|\bcrew\s*neck\b|\bcrewneck\b/.test(haystack)) {
    return "Sweatshirt";
  }
  if (/\bt[-\s]?shirt\b|\btee\b|\bshirt\b/.test(haystack)) return "T-Shirt";

  return null;
}

export function getPrintifyPlacementProfile(
  garment: string | null | undefined,
): PrintifyPlacementProfile | null {
  if (!garment) return null;
  return PRINTIFY_PLACEMENT_PROFILES[garment as PrintifyGarmentType] ?? null;
}

/**
 * Convert the approved Printify editor values into the app's mm placement model.
 * Width/height are derived from the actual print area and artwork aspect ratio;
 * Printify's API receives the normalized center x/y and scale later.
 */
export function buildPrintifyPlacementData(input: {
  printArea: PrintArea;
  design: PrintifyPlacementDesign;
  product: PrintifyProductTypeInput;
  basePlacementData?: PlacementData | null;
}): PlacementData | null {
  const garment = resolvePrintifyGarmentType(input.product);
  if (!garment) return null;

  const profile = getPrintifyPlacementProfile(garment);
  if (!profile) return null;

  const designWidth = input.design.widthPx > 0 ? input.design.widthPx : 1;
  const designHeight = input.design.heightPx > 0 ? input.design.heightPx : 1;
  const widthMm = input.printArea.widthMm * profile.scale;
  const heightMm = widthMm * (designHeight / designWidth);

  const placement: Placement = {
    xMm: input.printArea.widthMm * profile.left,
    yMm: input.printArea.heightMm * profile.top,
    widthMm,
    heightMm,
    rotationDeg: 0,
    lockAspect: true,
    placementMode: "preserve",
    mirrored: false,
    presetKey: `printify-${garment.toLowerCase().replaceAll(" ", "-")}`,
  };

  const base = input.basePlacementData ?? createEmptyPlacementData();
  return setPlacementForView(base, "front", placement);
}
