import type { Placement, PlacementData, PrintArea } from "../placement/types";
import { createEmptyPlacementData, setPlacementForView } from "../placement/views";

const PRINTIFY_NORMALIZED_DESIGN_WIDTH_IN = 14;
const PRINTIFY_NORMALIZED_DESIGN_HEIGHT_IN = 16;
const PRINTIFY_CATALOG_DPI = 300;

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
  /** Artwork width / normalized 4200px canvas width (the Printify editor's Scale). */
  scale: number;
  /** Artwork top-left / print-area size on the X axis. */
  left: number;
  /** Artwork top-left / print-area size on the Y axis. */
  top: number;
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
 * Resolve the approved profile marker stored on Placement.presetKey.
 * This lets the Printify payload builder retain the provider-specific editor
 * intent without changing the shared Shopify placement model.
 */
export function getPrintifyPlacementProfileForPlacement(
  placement: Pick<Placement, "presetKey"> | null | undefined,
): PrintifyPlacementProfile | null {
  const presetKey = placement?.presetKey?.toLowerCase();
  if (!presetKey?.startsWith("printify-")) return null;

  const garment = Object.keys(PRINTIFY_PLACEMENT_PROFILES).find(
    (candidate) => `printify-${candidate.toLowerCase().replaceAll(" ", "-")}` === presetKey,
  );
  return garment ? getPrintifyPlacementProfile(garment) : null;
}

export interface PrintifyImageCoordinates {
  x: number;
  y: number;
  scale: number;
  angle: number;
}

/**
 * Convert the approved Product Creator values to the API's native placeholder
 * coordinates. The API scale is relative to the catalog placeholder, while
 * the approved editor scale is relative to the normalized 4200x4800 (14x16in)
 * artwork canvas. The two scales are therefore intentionally different.
 */
export function buildPrintifyEditorCoordinates(input: {
  placement?: Pick<Placement, "presetKey"> | null;
  product?: PrintifyProductTypeInput | null;
  nativePlaceholder: { width: number; height: number };
}): PrintifyImageCoordinates | null {
  const profile =
    getPrintifyPlacementProfileForPlacement(input.placement) ??
    getPrintifyPlacementProfile(resolvePrintifyGarmentType(input.product ?? {}));
  if (!profile) return null;

  const normalizedWidthPx = PRINTIFY_NORMALIZED_DESIGN_WIDTH_IN * PRINTIFY_CATALOG_DPI;
  const normalizedHeightPx = PRINTIFY_NORMALIZED_DESIGN_HEIGHT_IN * PRINTIFY_CATALOG_DPI;
  const artworkWidthPx = normalizedWidthPx * profile.scale;
  const artworkHeightPx = normalizedHeightPx * profile.scale;

  return {
    x: roundPrintifyCoordinate(profile.left + artworkWidthPx / input.nativePlaceholder.width / 2),
    y: roundPrintifyCoordinate(profile.top + artworkHeightPx / input.nativePlaceholder.height / 2),
    scale: roundPrintifyCoordinate(artworkWidthPx / input.nativePlaceholder.width),
    angle: 0,
  };
}

function roundPrintifyCoordinate(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Convert the approved Printify editor values into the app's mm placement model.
 * Published artwork is normalized to the approved 4200x4800 canvas first, so
 * width and height use the same scale against the Printify print area.
 */
export function buildPrintifyPlacementData(input: {
  printArea: PrintArea;
  product: PrintifyProductTypeInput;
  basePlacementData?: PlacementData | null;
}): PlacementData | null {
  const garment = resolvePrintifyGarmentType(input.product);
  if (!garment) return null;

  const profile = getPrintifyPlacementProfile(garment);
  if (!profile) return null;

  // Keep the placement model in the same physical units as the normalized
  // 4200x4800 artwork. Printify API serialization converts this to the
  // catalog placeholder ratio later, using buildPrintifyEditorCoordinates.
  const widthMm = PRINTIFY_NORMALIZED_DESIGN_WIDTH_IN * 25.4 * profile.scale;
  const heightMm = PRINTIFY_NORMALIZED_DESIGN_HEIGHT_IN * 25.4 * profile.scale;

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
