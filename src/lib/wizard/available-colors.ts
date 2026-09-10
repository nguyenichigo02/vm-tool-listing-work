import { chooseTemplateMockupsForColor } from "@/lib/mockup/global-library";
import { normalizeColorKey } from "@/lib/printify/catalog-variant-lookup";
import { colorToHex, isPlaceholderHex } from "@/lib/printify/color-hex";
import { type CachedVariant, SIZE_ORDER } from "@/lib/printify/variant-catalog";

export type WizardStoreColorLike = {
  id: string;
  name: string;
  hex: string;
  colorGroup?: string | null;
  printifyColorId?: string | null;
  enabled?: boolean;
  sortOrder?: number;
};

export type WizardTemplateColorLike = {
  id: string;
  name: string;
  colorId?: string;
  enabled?: boolean;
  sortOrder?: number;
};

export type WizardTemplateMockupLike = {
  id: string;
  appliesToColorIds: unknown;
  sortOrder: number;
  isPrimary: boolean;
  createdAt: Date;
};

export type CustomMockupCoverage = "available" | "missing";

export type WizardAvailableColor = {
  catalogColorKey: string;
  name: string;
  hex: string;
  printifyColorId: string | null;
  storeColorId: string | null;
  isTemplateColor: boolean;
  isSelected: boolean;
  availableSizes: string[];
  defaultSizes: string[];
  customMockupCoverage: CustomMockupCoverage;
};

type ColorBucket = {
  key: string;
  name: string;
  hex: string;
  printifyColorId: string | null;
  sizes: Set<string>;
};

/**
 * Build the color list shown by Step 3 from the same catalog snapshot used for
 * variant selection. Existing StoreColor rows are matched by normalized name;
 * colors that are not in the current template remain addable without changing
 * the template's TemplateColor membership.
 */
export function buildAvailableWizardColors(input: {
  variants: CachedVariant[];
  storeColors: WizardStoreColorLike[];
  templateColors: WizardTemplateColorLike[];
  selectedColorIds: string[];
  enabledSizes: string[];
  enabledSizesByColor: Record<string, string[]> | null | undefined;
  templateMockupItems?: WizardTemplateMockupLike[];
  draftMockupColorIds?: string[];
}): WizardAvailableColor[] {
  const buckets = new Map<string, ColorBucket>();

  for (const variant of input.variants) {
    const name = variant.colorName.trim();
    if (!name) continue;
    const key = normalizeColorKey(name);
    if (!key) continue;

    const bucket = buckets.get(key) ?? {
      key,
      name,
      hex:
        variant.colorHex && !isPlaceholderHex(variant.colorHex)
          ? variant.colorHex
          : colorToHex(name),
      printifyColorId: null,
      sizes: new Set<string>(),
    };
    if (variant.colorHex && !isPlaceholderHex(variant.colorHex)) bucket.hex = variant.colorHex;
    if (variant.isAvailable) bucket.sizes.add(variant.size);
    buckets.set(key, bucket);
  }

  const storeColorByKey = new Map(
    input.storeColors.map((color) => [normalizeColorKey(color.name), color]),
  );
  const templateColorKeys = new Set(
    input.templateColors
      .filter((color) => color.enabled !== false)
      .map((color) => normalizeColorKey(color.name)),
  );
  const templateColorIds = new Set(
    input.templateColors
      .filter((color) => color.enabled !== false)
      .map((color) => color.colorId ?? color.id),
  );
  const selectedColorIds = new Set(input.selectedColorIds);

  return [...buckets.values()]
    .map((bucket): WizardAvailableColor | null => {
      const storeColor = storeColorByKey.get(bucket.key);
      const isTemplateColor = Boolean(
        (storeColor && templateColorIds.has(storeColor.id)) || templateColorKeys.has(bucket.key),
      );
      const availableSizes = sortSizes([...bucket.sizes]);
      if (availableSizes.length === 0) return null;

      const configuredSizes = readColorSizes(input.enabledSizesByColor, bucket.name);
      const fallbackSizes = configuredSizes.length > 0 ? configuredSizes : input.enabledSizes;
      const configuredDefaultSizes = sortSizes(
        (fallbackSizes.length > 0 ? fallbackSizes : availableSizes).filter((size) =>
          availableSizes.includes(size),
        ),
      );
      const defaultSizes =
        configuredDefaultSizes.length > 0 ? configuredDefaultSizes : availableSizes;

      const storeColorId = storeColor?.id ?? null;
      const customMockupCoverage = hasCustomMockupCoverage(
        storeColorId,
        input.templateMockupItems ?? [],
        input.draftMockupColorIds ?? [],
      );

      return {
        catalogColorKey: bucket.key,
        name: bucket.name,
        hex: bucket.hex,
        printifyColorId: storeColor?.printifyColorId ?? bucket.printifyColorId,
        storeColorId,
        isTemplateColor,
        isSelected: Boolean(storeColorId && selectedColorIds.has(storeColorId)),
        availableSizes,
        defaultSizes,
        customMockupCoverage,
      };
    })
    .filter((color): color is WizardAvailableColor => color !== null)
    .sort((a, b) => {
      if (a.isTemplateColor !== b.isTemplateColor) return a.isTemplateColor ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

function readColorSizes(
  sizesByColor: Record<string, string[]> | null | undefined,
  colorName: string,
): string[] {
  if (!sizesByColor) return [];
  const exact = sizesByColor[colorName];
  if (Array.isArray(exact)) return exact;
  const key = normalizeColorKey(colorName);
  const match = Object.entries(sizesByColor).find(([name]) => normalizeColorKey(name) === key);
  return Array.isArray(match?.[1]) ? match[1] : [];
}

function sortSizes(sizes: string[]): string[] {
  return [...new Set(sizes)].sort((a, b) => {
    const ia = SIZE_ORDER.indexOf(a);
    const ib = SIZE_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

function hasCustomMockupCoverage(
  storeColorId: string | null,
  templateMockupItems: WizardTemplateMockupLike[],
  draftMockupColorIds: string[] = [],
): CustomMockupCoverage {
  if (storeColorId && draftMockupColorIds.includes(storeColorId)) return "available";
  if (templateMockupItems.length === 0) return "missing";
  if (storeColorId && chooseTemplateMockupsForColor(templateMockupItems, storeColorId).length > 0) {
    return "available";
  }
  // A newly discovered catalog color has no StoreColor id yet. Generic
  // template items (empty appliesToColorIds) will cover it after registration.
  if (
    !storeColorId &&
    chooseTemplateMockupsForColor(templateMockupItems, "__unregistered__").length > 0
  ) {
    return "available";
  }
  return "missing";
}
