import { getWizardVariantSelectionKey } from "./variant-readiness";

export const selection = {
  id: "draft",
  storeId: "store",
  templateId: "template",
  enabledColorIds: ["black", "white"],
  enabledSizes: ["S", "M"],
  enabledSizesByColor: { Black: ["S", "M"], White: ["S"] },
  draftDesigns: [{ id: "light" }, { id: "dark" }, { id: "solo", enabledColorIds: ["black"] }],
  designPairs: [
    {
      id: "pair",
      baseName: "Get In Loser",
      lightDraftDesignId: "light",
      darkDraftDesignId: "dark",
      enabledColorIds: ["black", "white"],
    },
  ],
};
export const checklistFor = (draft = selection, count = 98) => ({
  mockupsMatchColors: true,
  contentComplete: false,
  placementValid: true,
  mockupsNotStale: true,
  readyToPublish: false,
  variantCount: count,
  variantLimit: 100,
  variantExcessCount: Math.max(0, count - 100),
  variantLimitValid: count <= 100,
  variantLimitCheckAvailable: true,
  variantSelectionKey: getWizardVariantSelectionKey(draft),
  variantUnits: [
    {
      unitType: "PAIR" as const,
      unitId: "pair",
      label: "Get In Loser",
      selectedCount: count,
      limit: 100,
      excessCount: Math.max(0, count - 100),
      exceeded: count > 100,
    },
    {
      unitType: "DESIGN" as const,
      unitId: "solo",
      label: "Solo",
      selectedCount: 82,
      limit: 100,
      excessCount: 0,
      exceeded: false,
    },
  ],
});
