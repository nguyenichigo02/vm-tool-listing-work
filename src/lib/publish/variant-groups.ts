import {
  classifyColorHex,
  normalizeColorNameKey,
  type EffectiveColorGroup,
} from "@/lib/designs/color-classifier";

type PrintifyVariantLike = {
  id: number;
  title: string;
  options?: Record<string, string | undefined> | null;
};

type CachedPrintifyVariantLike = {
  id: number;
  colorName: string;
  colorHex: string | null;
};

type StoreColorLike = {
  id: string;
  name: string;
  hex?: string | null;
  printifyColorId?: string | null;
};

function normalizeColorKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function variantColorKeys(variant: PrintifyVariantLike): string[] {
  return [
    variant.options?.color ?? "",
    ...Object.values(variant.options ?? {}),
    ...variant.title.split(/[/,|]/g),
  ]
    .map((value) => normalizeColorKey(String(value ?? "")))
    .filter(Boolean);
}

function buildStoreColorLookup(storeColors: StoreColorLike[]): Map<string, StoreColorLike> {
  const colorByKey = new Map<string, StoreColorLike>();
  for (const color of storeColors) {
    colorByKey.set(normalizeColorKey(color.name), color);
    if (color.printifyColorId) colorByKey.set(normalizeColorKey(color.printifyColorId), color);
  }
  return colorByKey;
}

function buildNormalizedOverrideLookup(
  overrides: Map<string, EffectiveColorGroup>,
): Map<string, EffectiveColorGroup> {
  const normalizedOverrides = new Map<string, EffectiveColorGroup>();
  for (const [name, group] of overrides) {
    normalizedOverrides.set(normalizeColorNameKey(name), group);
  }
  return normalizedOverrides;
}

export function resolveVariantGroupsByColor(input: {
  variants: PrintifyVariantLike[];
  storeColors: StoreColorLike[];
  effectiveColorGroups: Map<string, EffectiveColorGroup>;
}): { lightVariantIds: number[]; darkVariantIds: number[] } {
  const colorByKey = buildStoreColorLookup(input.storeColors);

  const lightVariantIds: number[] = [];
  const darkVariantIds: number[] = [];

  for (const variant of input.variants) {
    const color = variantColorKeys(variant)
      .map((key) => colorByKey.get(key))
      .find(Boolean);
    if (!color) continue;
    const group = input.effectiveColorGroups.get(color.id);
    if (group === "light") lightVariantIds.push(variant.id);
    if (group === "dark") darkVariantIds.push(variant.id);
  }

  return { lightVariantIds, darkVariantIds };
}

export function buildPairedPrintifyImageGroups(input: {
  lightImageId: string;
  darkImageId: string;
  /** All catalog variants required for complete Printify print-area coverage. */
  variants: CachedPrintifyVariantLike[];
  /** Optional listing-specific subset used only to enforce the light/dark business rule. */
  selectedVariantIds?: readonly number[];
  storeColors: StoreColorLike[];
  globalColorGroupOverrides: Map<string, EffectiveColorGroup>;
}): Array<{ imageId: string; variantIds: number[] }> {
  const colorByKey = buildStoreColorLookup(input.storeColors);
  const overrideByName = buildNormalizedOverrideLookup(input.globalColorGroupOverrides);
  const lightVariantIds: number[] = [];
  const darkVariantIds: number[] = [];

  for (const variant of input.variants) {
    const matchedColor = colorByKey.get(normalizeColorKey(variant.colorName));
    const override =
      overrideByName.get(normalizeColorNameKey(matchedColor?.name ?? "")) ??
      overrideByName.get(normalizeColorNameKey(variant.colorName));
    const effectiveHex = matchedColor?.hex ?? variant.colorHex ?? null;

    let group: EffectiveColorGroup;
    if (override) {
      group = override;
    } else if (effectiveHex) {
      group = classifyColorHex(effectiveHex);
    } else {
      throw new Error(`Cannot classify Printify variant ${variant.id} (${variant.colorName}) without a color hex`);
    }

    if (group === "light") {
      lightVariantIds.push(variant.id);
    } else {
      darkVariantIds.push(variant.id);
    }
  }

  if (input.selectedVariantIds) {
    const selectedVariantIdSet = new Set(input.selectedVariantIds);
    assertNonEmptyVariantGroups({
      lightVariantIds: lightVariantIds.filter((variantId) => selectedVariantIdSet.has(variantId)),
      darkVariantIds: darkVariantIds.filter((variantId) => selectedVariantIdSet.has(variantId)),
    });
  }

  assertNonEmptyVariantGroups({ lightVariantIds, darkVariantIds });

  return [
    { imageId: input.lightImageId, variantIds: lightVariantIds },
    { imageId: input.darkImageId, variantIds: darkVariantIds },
  ];
}

export function assertNonEmptyVariantGroups(groups: {
  lightVariantIds: number[];
  darkVariantIds: number[];
}) {
  if (groups.lightVariantIds.length === 0) {
    throw new Error("No light color variants are available for the selected colors");
  }
  if (groups.darkVariantIds.length === 0) {
    throw new Error("No dark color variants are available for the selected colors");
  }
}
