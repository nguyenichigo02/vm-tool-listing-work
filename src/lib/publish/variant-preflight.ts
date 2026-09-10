import { createHash } from "node:crypto";

import { getClientForStore } from "@/lib/printify/account";
import { enqueueCommercialRefresh } from "@/lib/printify/commercial-refresh-queue";
import {
  type CachedVariant,
  computeEnabledVariantSelection,
  readVariantCatalogForSelectionWithStatus,
} from "@/lib/printify/variant-catalog";
import {
  evaluatePrintifyVariantLimit,
  type PrintifyVariantLimitResult,
} from "@/lib/printify/variant-limit";
import { getWizardPublishUnits } from "@/lib/wizard/publish-units";

type VariantTemplate = {
  printifyBlueprintId: number | null;
  printifyPrintProviderId: number | null;
  isDefault?: boolean;
};

export type DraftVariantPreflightSource = {
  storeId: string | null;
  enabledColorIds: string[] | null;
  enabledSizes: string[] | null;
  enabledSizesByColor: unknown;
  template: VariantTemplate | null;
  store: {
    colors?: Array<{ id: string; name: string }>;
    templates?: VariantTemplate[];
  } | null;
  draftDesigns?: Array<{
    id: string;
    enabledColorIds?: string[] | null;
    design?: { id?: string | null; name?: string | null } | null;
  }>;
  designPairs?: Array<{
    id: string;
    baseName?: string | null;
    lightDraftDesignId: string;
    darkDraftDesignId: string;
    enabledColorIds?: string[] | null;
  }>;
};

export type PublishUnitVariantPreflight = PrintifyVariantLimitResult & {
  unitType: "PAIR" | "DESIGN";
  unitId: string;
  label: string;
  selectionFingerprint: string;
};

export type DraftVariantPreflightResult = PrintifyVariantLimitResult & {
  selectionFingerprint: string;
  variants: CachedVariant[];
  commercialCacheFresh: boolean;
  commercialCacheComplete: boolean;
  catalogFreshness: "fresh" | "stale" | "emergency-stale";
  unitResults: PublishUnitVariantPreflight[];
};

export function selectionFingerprint(enabledVariantIds: number[]): string {
  const stableIds = [...new Set(enabledVariantIds)].sort((a, b) => a - b);
  return createHash("sha256").update(stableIds.join(",")).digest("hex");
}

export function evaluateDraftVariantPreflight(input: {
  variants: CachedVariant[];
  selectedColorNames: string[];
  enabledSizes: string[];
  enabledSizesByColor: Record<string, string[]> | null;
}): PrintifyVariantLimitResult & { selectionFingerprint: string } {
  const { effectiveVariantIds } = computeEnabledVariantSelection(
    input.variants,
    input.selectedColorNames,
    input.enabledSizesByColor,
    input.enabledSizes,
  );
  const variantLimit = evaluatePrintifyVariantLimit(effectiveVariantIds);

  return {
    ...variantLimit,
    selectionFingerprint: selectionFingerprint(variantLimit.enabledVariantIds),
  };
}

export async function loadDraftVariantPreflight(
  draft: DraftVariantPreflightSource,
): Promise<DraftVariantPreflightResult> {
  if (!draft.storeId) {
    throw new Error("Draft store is required for Printify variant preflight");
  }

  const template =
    draft.template ?? draft.store?.templates?.find((candidate) => candidate.isDefault) ?? null;
  if (!template?.printifyBlueprintId || !template.printifyPrintProviderId) {
    throw new Error("Printify template is not configured for this draft");
  }

  const selectedColorIds = new Set(draft.enabledColorIds ?? []);
  const selectedColorNames = (draft.store?.colors ?? [])
    .filter((color) => selectedColorIds.has(color.id))
    .map((color) => color.name);
  const account = await getClientForStore(draft.storeId);

  try {
    const selectionCatalog = await readVariantCatalogForSelectionWithStatus(
      {
        printifyShopId: account.printifyShopId,
        tenantId: account.tenantId,
        blueprintId: template.printifyBlueprintId,
        printProviderId: template.printifyPrintProviderId,
        preferredAccountId: account.merchantAccountId,
      },
      undefined,
      {
        allowStaleCommercialRows: true,
        assumeAvailableWhenCommercialCacheStale: true,
      },
    );

    if (
      selectionCatalog.catalogFreshness !== "fresh" ||
      !selectionCatalog.commercialCacheFresh ||
      !selectionCatalog.commercialCacheComplete
    ) {
      void enqueueCommercialRefresh({
        storeId: draft.storeId,
        blueprintId: template.printifyBlueprintId,
        printProviderId: template.printifyPrintProviderId,
      }).catch((error) => {
        console.warn("[DraftVariantPreflight] Failed to enqueue commercial refresh:", {
          storeId: draft.storeId,
          blueprintId: template.printifyBlueprintId,
          printProviderId: template.printifyPrintProviderId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    const result = evaluateDraftVariantPreflight({
      variants: selectionCatalog.variants,
      selectedColorNames,
      enabledSizes: draft.enabledSizes ?? [],
      enabledSizesByColor: normalizeSizesByColor(draft.enabledSizesByColor),
    });
    const units = getWizardPublishUnits(
      draft.draftDesigns,
      draft.designPairs,
      draft.enabledColorIds,
    );
    const unitResults: PublishUnitVariantPreflight[] = units.map((unit) => {
      const unitColorIds = new Set(unit.enabledColorIds);
      const unitColorNames = (draft.store?.colors ?? [])
        .filter((color) => unitColorIds.has(color.id))
        .map((color) => color.name);
      return {
        unitType: unit.type,
        unitId: unit.id,
        label: unit.label,
        ...evaluateDraftVariantPreflight({
          variants: selectionCatalog.variants,
          selectedColorNames: unitColorNames,
          enabledSizes: draft.enabledSizes ?? [],
          enabledSizesByColor: normalizeSizesByColor(draft.enabledSizesByColor),
        }),
      };
    });
    const effectiveResult =
      unitResults.length === 0
        ? result
        : {
            selectedCount: Math.max(...unitResults.map((unit) => unit.selectedCount)),
            limit: unitResults[0]?.limit ?? result.limit,
            excessCount: Math.max(...unitResults.map((unit) => unit.excessCount)),
            exceeded: unitResults.some((unit) => unit.exceeded),
            enabledVariantIds: [
              ...new Set(unitResults.flatMap((unit) => unit.enabledVariantIds)),
            ].sort((a, b) => a - b),
            selectionFingerprint: selectionFingerprint(
              unitResults.flatMap((unit) => unit.enabledVariantIds),
            ),
          };

    return {
      ...effectiveResult,
      variants: selectionCatalog.variants,
      commercialCacheFresh: selectionCatalog.commercialCacheFresh,
      commercialCacheComplete: selectionCatalog.commercialCacheComplete,
      catalogFreshness: selectionCatalog.catalogFreshness,
      unitResults,
    };
  } finally {
    account.close();
  }
}

function normalizeSizesByColor(value: unknown): Record<string, string[]> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;

  const entries = Object.entries(value).filter(
    (entry): entry is [string, string[]] =>
      Array.isArray(entry[1]) && entry[1].every((size) => typeof size === "string"),
  );
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}
