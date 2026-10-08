import {
  getWizardPublishUnits,
  type WizardDraftDesignLike,
  type WizardDesignPairLike,
} from "./publish-units";

export type WizardVariantUnit = {
  unitType: "PAIR" | "DESIGN";
  unitId: string;
  label: string;
  selectedCount: number;
  limit: number;
  excessCount: number;
  exceeded: boolean;
};

type Selection = {
  id?: string;
  storeId?: string | null;
  templateId?: string | null;
  enabledColorIds?: readonly string[] | null;
  enabledSizes?: readonly string[] | null;
  enabledSizesByColor?: unknown;
  draftDesigns?: readonly WizardDraftDesignLike[] | null;
  designPairs?: readonly WizardDesignPairLike[] | null;
};

// Includes unit identity: swapping colors between listings must invalidate a
// previous check even when the union of variant IDs remains unchanged.
export function getWizardVariantSelectionKey(draft: Selection | null): string {
  if (!draft) return "";
  const perColor = draft.enabledSizesByColor;
  return JSON.stringify({
    id: draft.id,
    storeId: draft.storeId,
    templateId: draft.templateId,
    colors: [...(draft.enabledColorIds ?? [])].sort(),
    sizes: [...(draft.enabledSizes ?? [])].sort(),
    sizesByColor:
      perColor && typeof perColor === "object" && !Array.isArray(perColor)
        ? Object.entries(perColor)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, sizes]) => [name, Array.isArray(sizes) ? [...sizes].sort() : sizes])
        : null,
    units: getWizardPublishUnits(draft.draftDesigns, draft.designPairs, draft.enabledColorIds)
      .map((unit) => [unit.type, unit.id, [...unit.enabledColorIds].sort()])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  });
}

export function isWizardVariantSelectionReady(input: {
  draft: Selection | null;
  checklist: {
    variantSelectionKey?: string;
    variantLimitCheckAvailable: boolean;
    variantLimitValid: boolean;
    variantCount: number | null;
    variantUnits?: WizardVariantUnit[];
  } | null;
  pending?: boolean;
}): boolean {
  const { draft, checklist, pending } = input;
  return Boolean(
    draft &&
      checklist &&
      !pending &&
      checklist.variantSelectionKey === getWizardVariantSelectionKey(draft) &&
      checklist.variantLimitCheckAvailable &&
      checklist.variantLimitValid &&
      (checklist.variantCount ?? 0) > 0 &&
      checklist.variantUnits?.every((unit) => !unit.exceeded && unit.selectedCount > 0),
  );
}

export function buildWizardSizeSelection(
  colors: Array<{ id: string; name: string }>,
  colorIds: Iterable<string>,
  sizesByColorId: Map<string, Set<string>>,
) {
  const selectedIds = new Set(colorIds);
  const enabledSizesByColor = Object.fromEntries(
    colors
      .filter((color) => selectedIds.has(color.id))
      .map((color) => [color.name, [...(sizesByColorId.get(color.id) ?? [])].sort()]),
  );
  return {
    enabledSizesByColor,
    enabledSizes: [...new Set(Object.values(enabledSizesByColor).flat())].sort(),
  };
}
