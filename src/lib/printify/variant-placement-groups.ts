import type { ViewKey } from "../placement/types";

export interface PrintifyImageVariantGroup {
  imageId: string;
  variantIds: number[];
}

export interface PrintifyCatalogPlaceholder {
  position: string;
  width: number;
  height: number;
}

export interface PrintifyCatalogPlacementVariant {
  id: number;
  title?: string;
  options?: Record<string, string | undefined> | null;
  placeholders?: PrintifyCatalogPlaceholder[];
}

export interface ResolvedPrintifyPlaceholder extends PrintifyCatalogPlaceholder {
  view: ViewKey;
}

export interface PrintifyPlacementVariantGroup extends PrintifyImageVariantGroup {
  placeholders?: ResolvedPrintifyPlaceholder[];
}

export class PrintifyPlaceholderValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrintifyPlaceholderValidationError";
  }
}

const NATIVE_POSITION_ALIASES: Record<ViewKey, readonly string[]> = {
  front: ["front", "front_dtg", "front_dtf"],
  back: ["back", "back_dtg", "back_dtf"],
  sleeve_left: ["left_sleeve", "sleeve_left"],
  sleeve_right: ["right_sleeve", "sleeve_right"],
  neck_label: ["neck", "neck_label"],
  hem: ["hem"],
};

/** Convert provider pixels to physical millimeters using Printify's 300 DPI catalog contract. */
export function printifyPlaceholderToPrintArea(placeholder: { width: number; height: number }): {
  widthMm: number;
  heightMm: number;
} {
  const pxToMm = 25.4 / 300;
  return {
    widthMm: placeholder.width * pxToMm,
    heightMm: placeholder.height * pxToMm,
  };
}

/**
 * Printify treats the first print area as the product's default design. A
 * second image cannot become a per-color "specific design" merely by listing
 * several colors in one area, so split every non-default image group by the
 * exact color reported by the live catalog. The default image remains one
 * merged area by design.
 */
export function splitImageGroupsByColor(input: {
  imageGroups: PrintifyImageVariantGroup[];
  catalogVariants?: PrintifyCatalogPlacementVariant[];
  defaultImageId?: string | null;
}): PrintifyImageVariantGroup[] {
  const defaultImageId = input.defaultImageId?.trim();
  if (!defaultImageId || input.imageGroups.length <= 1) return input.imageGroups;

  if (!input.catalogVariants?.length) {
    throw new PrintifyPlaceholderValidationError(
      "Printify catalog data is required to split paired image groups by color.",
    );
  }

  const catalogVariantById = new Map(input.catalogVariants.map((variant) => [variant.id, variant]));
  const defaultVariantIds: number[] = [];
  const groupedSpecificVariants = new Map<string, PrintifyImageVariantGroup>();
  const assignedVariantIds = new Set<number>();
  let foundDefaultGroup = false;

  for (const imageGroup of input.imageGroups) {
    const isDefaultGroup = imageGroup.imageId.trim() === defaultImageId;
    if (isDefaultGroup) foundDefaultGroup = true;

    for (const variantId of imageGroup.variantIds) {
      if (assignedVariantIds.has(variantId)) {
        throw new PrintifyPlaceholderValidationError(
          `Printify image groups assign variant ${variantId} more than once while splitting by color.`,
        );
      }
      assignedVariantIds.add(variantId);

      if (isDefaultGroup) {
        defaultVariantIds.push(variantId);
        continue;
      }

      const catalogVariant = catalogVariantById.get(variantId);
      if (!catalogVariant) {
        throw new PrintifyPlaceholderValidationError(
          `Printify catalog data is missing variant ${variantId}.`,
        );
      }

      const color = getCatalogVariantColor(catalogVariant);
      const colorKey = color ? normalizeColorKey(color) : "";
      if (!colorKey) {
        throw new PrintifyPlaceholderValidationError(
          `Printify catalog data is missing color for variant ${variantId}.`,
        );
      }

      const groupKey = `${imageGroup.imageId}\u0000${colorKey}`;
      const specificGroup = groupedSpecificVariants.get(groupKey) ?? {
        imageId: imageGroup.imageId,
        variantIds: [],
      };
      specificGroup.variantIds.push(variantId);
      groupedSpecificVariants.set(groupKey, specificGroup);
    }
  }

  if (!foundDefaultGroup) {
    throw new PrintifyPlaceholderValidationError(
      `Printify default image ${defaultImageId} is not present in image groups.`,
    );
  }

  return [
    { imageId: defaultImageId, variantIds: defaultVariantIds },
    ...groupedSpecificVariants.values(),
  ].filter((group) => group.variantIds.length > 0);
}

/**
 * Resolve an app-level placement view to the raw position accepted by a
 * particular Printify catalog variant. The raw position must be retained in
 * the product payload; aliases are only for matching our canonical view.
 */
export function resolveNativePrintifyPlaceholder(input: {
  variantId: number;
  placeholders?: PrintifyCatalogPlaceholder[];
  view: ViewKey;
}): ResolvedPrintifyPlaceholder {
  const aliases = new Set(NATIVE_POSITION_ALIASES[input.view]);
  const candidates = (input.placeholders ?? []).filter((placeholder) =>
    aliases.has(normalizePosition(placeholder.position)),
  );
  const supported = (input.placeholders ?? [])
    .map((placeholder) => placeholder.position.trim())
    .filter(Boolean);

  if (candidates.length === 0) {
    throw new PrintifyPlaceholderValidationError(
      `Printify variant ${input.variantId} has no native placeholder for ${input.view}. ` +
        `Supported positions: ${supported.join(", ") || "none"}.`,
    );
  }
  if (candidates.length > 1) {
    throw new PrintifyPlaceholderValidationError(
      `Printify variant ${input.variantId} has ambiguous native placeholders for ${input.view}: ` +
        `${candidates.map((candidate) => candidate.position).join(", ")}.`,
    );
  }

  const placeholder = candidates[0];
  if (
    !Number.isFinite(placeholder.width) ||
    placeholder.width <= 0 ||
    !Number.isFinite(placeholder.height) ||
    placeholder.height <= 0
  ) {
    throw new PrintifyPlaceholderValidationError(
      `Printify variant ${input.variantId} has invalid dimensions for ${placeholder.position}.`,
    );
  }

  return { ...placeholder, position: placeholder.position.trim(), view: input.view };
}

/**
 * Preserve design/color assignment while splitting variants by the native
 * placeholder position for every enabled placement view. Placeholder
 * dimensions vary by garment size; the largest live catalog placeholder for a
 * native position is used as the reference so Printify can scale the same
 * design down for smaller sizes.
 *
 * When catalog data cannot be fetched, retain the legacy unsplit groups. When
 * catalog data is present, fail locally on missing or ambiguous positions so
 * no invalid product POST/PUT reaches Printify.
 */
export function splitImageGroupsByPlaceholder(input: {
  imageGroups: PrintifyImageVariantGroup[];
  catalogVariants?: PrintifyCatalogPlacementVariant[];
  views?: ViewKey[];
}): PrintifyPlacementVariantGroup[] {
  if (!input.catalogVariants?.length) return input.imageGroups;

  const views: ViewKey[] = input.views?.length ? input.views : ["front"];
  const variantById = new Map(input.catalogVariants.map((variant) => [variant.id, variant]));
  const result: PrintifyPlacementVariantGroup[] = [];

  for (const imageGroup of input.imageGroups) {
    const buckets = new Map<
      string,
      { variantIds: number[]; placeholders: ResolvedPrintifyPlaceholder[] }
    >();

    for (const variantId of imageGroup.variantIds) {
      const variant = variantById.get(variantId);
      if (!variant) {
        throw new PrintifyPlaceholderValidationError(
          `Printify catalog data is missing variant ${variantId}.`,
        );
      }

      const placeholders = views.map((view) =>
        resolveNativePrintifyPlaceholder({
          variantId,
          placeholders: variant.placeholders,
          view,
        }),
      );
      const key = placeholders
        .map((placeholder) => `${placeholder.view}:${normalizePosition(placeholder.position)}`)
        .join("|");
      const bucket = buckets.get(key) ?? {
        variantIds: [],
        placeholders: placeholders.map(
          (placeholder) =>
            findLargestPlaceholder({
              catalogVariants: input.catalogVariants ?? [],
              view: placeholder.view,
              position: placeholder.position,
            }) ?? placeholder,
        ),
      };
      bucket.variantIds.push(variantId);
      buckets.set(key, bucket);
    }

    for (const bucket of buckets.values()) {
      result.push({
        imageId: imageGroup.imageId,
        variantIds: bucket.variantIds,
        placeholders: bucket.placeholders,
      });
    }
  }

  return result;
}

function findLargestPlaceholder(input: {
  catalogVariants: PrintifyCatalogPlacementVariant[];
  view: ViewKey;
  position: string;
}): ResolvedPrintifyPlaceholder | null {
  let largest: ResolvedPrintifyPlaceholder | null = null;

  for (const variant of input.catalogVariants) {
    const placeholder = resolveNativePrintifyPlaceholder({
      variantId: variant.id,
      placeholders: variant.placeholders,
      view: input.view,
    });
    if (normalizePosition(placeholder.position) !== normalizePosition(input.position)) continue;

    if (!largest || placeholder.width * placeholder.height > largest.width * largest.height) {
      largest = placeholder;
    }
  }

  return largest;
}

function getCatalogVariantColor(variant: PrintifyCatalogPlacementVariant): string | null {
  const optionColor = variant.options?.color?.trim();
  if (optionColor) return optionColor;

  const titleColor = variant.title?.split(/[/,|]/g)[0]?.trim();
  return titleColor || null;
}

function normalizeColorKey(color: string): string {
  return color
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizePosition(position: string): string {
  return position.trim().toLowerCase();
}
