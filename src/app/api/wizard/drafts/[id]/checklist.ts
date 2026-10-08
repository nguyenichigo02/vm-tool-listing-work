import { PRODUCT_DEFAULTS } from "@/lib/config/runtime-controls";
import { prisma } from "@/lib/db";
import { type EffectiveColorGroup, resolveColorGroups } from "@/lib/designs/color-classifier";
import { loadColorGroupOverrideMap } from "@/lib/designs/color-group-overrides";
import { applyEffectivePrintifyColorHexes } from "@/lib/designs/effective-color-hex";
import { getLatestJobByDraftDesignId } from "@/lib/mockup/multi-design";
import { isRealPrintifyMockupMedia } from "@/lib/mockup/real-printify-media";
import { migratePlacementOnRead } from "@/lib/placement/migrate";
import type { DesignMeta, PlacementData } from "@/lib/placement/types";
import { DEFAULT_PRINT_AREA } from "@/lib/placement/types";
import { validatePlacementSet } from "@/lib/placement/validate";
import {
  getWizardVariantSelectionKey,
  type WizardVariantUnit,
} from "@/lib/wizard/variant-readiness";
import type { PrintifyVariantLimitResult } from "@/lib/printify/variant-limit";
import {
  getIndependentDraftDesigns,
  getWizardPublishUnits,
  hasAiTitle,
} from "@/lib/wizard/publish-units";

type VariantLimitChecklistInput = PrintifyVariantLimitResult & {
  unitResults?: WizardVariantUnit[];
  commercialCacheFresh?: boolean;
  commercialCacheComplete?: boolean;
  catalogFreshness?: "fresh" | "stale" | "emergency-stale";
};

export async function buildChecklist(
  draft: any,
  input: { variantLimit: VariantLimitChecklistInput | null } = { variantLimit: null },
) {
  const selectedColorIds = new Set((draft.enabledColorIds ?? []) as string[]);
  const template = draft.template || draft.store?.templates?.find((t: any) => t.isDefault) || null;
  const storeColors = (draft.store?.colors ?? []) as Array<{
    id: string;
    name: string;
    hex: string;
    colorGroup?: string;
  }>;
  const printifyColorHexes = template
    ? await prisma.printifyVariantCache.findMany({
        where: {
          blueprintId: template.printifyBlueprintId,
          printProviderId: template.printifyPrintProviderId,
        },
        distinct: ["colorName"],
        select: { colorName: true, colorHex: true },
      })
    : [];
  const effectiveStoreColors = applyEffectivePrintifyColorHexes(storeColors, printifyColorHexes);
  const selectedColors = effectiveStoreColors.filter((color) => selectedColorIds.has(color.id));
  const globalColorGroupOverrides = draft.tenantId
    ? await loadColorGroupOverrideMap(draft.tenantId)
    : new Map<string, EffectiveColorGroup>();
  const latestJobsByDesign = getLatestJobByDraftDesignId(
    (draft.mockupJobs ?? []) as Array<{
      id: string;
      draftDesignId?: string | null;
      designId?: string | null;
      createdAt: Date | string;
      status: string;
      images?: Array<{
        colorName: string;
        included: boolean;
        compositeUrl?: string | null;
        sourceUrl?: string | null;
      }>;
    }>,
  );

  const requireRealPrintifyMockups = PRODUCT_DEFAULTS.mockup.requireRealPrintifyMockups;

  // Pair-aware checklist: when design pairs exist, validate per-pair mockup coverage
  const designPairs: Array<{
    id: string;
    baseName: string;
    lightDraftDesignId: string;
    darkDraftDesignId: string;
    enabledColorIds?: string[];
    aiContent?: { title?: string } | null;
  }> = Array.isArray(draft.designPairs) ? draft.designPairs : [];
  const hasPairs = designPairs.length > 0;
  const independentDraftDesigns = getIndependentDraftDesigns(
    Array.isArray(draft.draftDesigns) ? draft.draftDesigns : [],
    designPairs,
  );
  const publishUnits = getWizardPublishUnits(
    Array.isArray(draft.draftDesigns) ? draft.draftDesigns : [],
    designPairs,
    draft.enabledColorIds,
  );
  const colorsForIds = (colorIds: readonly string[] | null | undefined) => {
    const ids = new Set(colorIds ?? []);
    return effectiveStoreColors.filter((color) => ids.has(color.id));
  };

  // Resolve effective color groups when pairs exist
  let effectiveColorGroups: Map<string, EffectiveColorGroup> | null = null;
  if (hasPairs && selectedColors.length > 0) {
    effectiveColorGroups = resolveColorGroups(
      selectedColors.map((c) => ({
        id: c.id,
        name: c.name,
        hex: c.hex,
        colorGroup: (c as any).colorGroup ?? "auto",
      })),
      globalColorGroupOverrides,
    );
  }

  const pairMockupsMatchColors = designPairs.every((pair) => {
    const lightJob = latestJobsByDesign.get(pair.lightDraftDesignId);
    const darkJob = latestJobsByDesign.get(pair.darkDraftDesignId);

    if (!lightJob || lightJob.status.toLowerCase() !== "completed") return false;
    if (!darkJob || darkJob.status.toLowerCase() !== "completed") return false;

    if (effectiveColorGroups) {
      const pairSelectedColors = colorsForIds(pair.enabledColorIds ?? draft.enabledColorIds);
      const lightColorNames = pairSelectedColors
        .filter((c) => effectiveColorGroups?.get(c.id) === "light")
        .map((c) => normalizeColorName(c.name));
      const darkColorNames = pairSelectedColors
        .filter((c) => effectiveColorGroups?.get(c.id) === "dark")
        .map((c) => normalizeColorName(c.name));

      const lightMockupColors = new Set(
        (lightJob.images ?? [])
          .filter(
            (img) => img.included && (!requireRealPrintifyMockups || isRealPrintifyMockup(img)),
          )
          .map((img) => normalizeColorName(img.colorName)),
      );
      const darkMockupColors = new Set(
        (darkJob.images ?? [])
          .filter(
            (img) => img.included && (!requireRealPrintifyMockups || isRealPrintifyMockup(img)),
          )
          .map((img) => normalizeColorName(img.colorName)),
      );

      const lightCovered = lightColorNames.every((name) => lightMockupColors.has(name));
      const darkCovered = darkColorNames.every((name) => darkMockupColors.has(name));
      return lightCovered && darkCovered;
    }

    return true;
  });

  const independentMockupsMatchColors = independentDraftDesigns.every((draftDesign) => {
    const latestJob = latestJobsByDesign.get(draftDesign.id);
    if (!latestJob || latestJob.status.toLowerCase() !== "completed") return false;

    const includedImages = (latestJob.images ?? [])
      .filter((image) => image.included)
      .filter((image) => !requireRealPrintifyMockups || isRealPrintifyMockup(image));

    const colorsWithMockup = new Set(
      includedImages.map((image) => normalizeColorName(image.colorName)),
    );

    const designSelectedColors = colorsForIds(draftDesign.enabledColorIds ?? draft.enabledColorIds);
    return (
      designSelectedColors.length > 0 &&
      designSelectedColors.every((color) => colorsWithMockup.has(normalizeColorName(color.name)))
    );
  });

  const hasPublishUnits = designPairs.length + independentDraftDesigns.length > 0;
  const allPublishUnitsHaveColors = publishUnits.every((unit) => unit.enabledColorIds.length > 0);
  const mockupsMatchColors =
    allPublishUnitsHaveColors &&
    hasPublishUnits &&
    pairMockupsMatchColors &&
    independentMockupsMatchColors;

  const pairsContentComplete = designPairs.every((pair) => hasAiTitle(pair.aiContent));
  const independentContentComplete = independentDraftDesigns.every((draftDesign) =>
    hasAiTitle(draftDesign.aiContent),
  );
  const contentComplete = pairsContentComplete && independentContentComplete;

  // Color group balance: when pairs exist, must have at least one light and one dark color
  let colorGroupsBalanced = true;
  if (hasPairs && effectiveColorGroups) {
    colorGroupsBalanced = designPairs.every((pair) => {
      const pairSelectedColors = colorsForIds(pair.enabledColorIds ?? draft.enabledColorIds);
      const hasLight = pairSelectedColors.some(
        (color) => effectiveColorGroups?.get(color.id) === "light",
      );
      const hasDark = pairSelectedColors.some(
        (color) => effectiveColorGroups?.get(color.id) === "dark",
      );
      return hasLight && hasDark;
    });
  }

  let placementValid = true;
  try {
    if (PRODUCT_DEFAULTS.placement.boundaryStrict) {
      const placementData: PlacementData = migratePlacementOnRead(
        draft.placementOverride ?? template?.defaultPlacement,
      );

      // Clamp small negative coordinates (< 5mm) to 0 to prevent minor drag/drop imprecisions
      // from triggering outside_print_area validation errors.
      clampNegativeCoords(placementData);

      const design = draft.design as { width: number; height: number; dpi: number | null } | null;
      if (design) {
        const designMeta: DesignMeta = {
          widthPx: design.width,
          heightPx: design.height,
          dpi: design.dpi,
        };
        const violations = validatePlacementSet(placementData, DEFAULT_PRINT_AREA, designMeta);
        placementValid = !violations.some((v) => v.severity === "error");
      }
    }
  } catch {
    placementValid = false;
  }

  const mockupsNotStale = !draft.mockupsStale;
  const variantLimitCheckAvailable = input.variantLimit !== null;
  const variantLimitValid = input.variantLimit ? !input.variantLimit.exceeded : false;
  const variantLimitCacheFresh =
    (input.variantLimit?.commercialCacheFresh ?? true) &&
    (input.variantLimit?.catalogFreshness ?? "fresh") === "fresh";
  const readyToPublish =
    mockupsMatchColors &&
    contentComplete &&
    placementValid &&
    mockupsNotStale &&
    colorGroupsBalanced &&
    variantLimitCheckAvailable &&
    variantLimitValid;

  return {
    mockupsMatchColors,
    contentComplete,
    placementValid,
    mockupsNotStale,
    colorGroupsBalanced,
    allPublishUnitsHaveColors,
    variantSelectionKey: getWizardVariantSelectionKey(draft),
    variantUnits: (input.variantLimit?.unitResults ?? []).map(
      ({ unitType, unitId, label, selectedCount, limit, excessCount, exceeded }) => ({
        unitType,
        unitId,
        label,
        selectedCount,
        limit,
        excessCount,
        exceeded,
      }),
    ),
    variantCount: input.variantLimit?.selectedCount ?? null,
    variantLimit: input.variantLimit?.limit ?? 100,
    variantExcessCount: input.variantLimit?.excessCount ?? 0,
    variantLimitValid,
    variantLimitCheckAvailable,
    variantLimitCacheFresh,
    readyToPublish,
  };
}

function normalizeColorName(value: string): string {
  return value.trim().toLowerCase();
}

function isRealPrintifyMockup(image: {
  compositeUrl?: string | null;
  sourceUrl?: string | null;
}): boolean {
  if (
    image.sourceUrl?.startsWith("mockup://custom/") ||
    image.sourceUrl?.startsWith("mockup://custom-") ||
    image.sourceUrl?.startsWith("mockup://library/")
  ) {
    return true;
  }
  return isRealPrintifyMockupMedia(image);
}

function clampNegativeCoords(data: PlacementData): void {
  const TOLERANCE = 5; // mm tolerance for minor editor drag/drop offsets
  if (!data?.variants) return;
  for (const views of Object.values(data.variants)) {
    for (const viewKey of Object.keys(views) as Array<keyof typeof views>) {
      const p = views[viewKey];
      if (!p) continue;
      if (p.xMm < 0 && p.xMm > -TOLERANCE) {
        p.xMm = 0;
      }
      if (p.yMm < 0 && p.yMm > -TOLERANCE) {
        p.yMm = 0;
      }
    }
  }
}
