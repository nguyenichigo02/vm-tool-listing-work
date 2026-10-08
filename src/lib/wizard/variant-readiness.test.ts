import { describe, expect, it } from "vitest";
import {
  buildWizardSizeSelection,
  getWizardVariantSelectionKey,
  isWizardVariantSelectionReady,
} from "./variant-readiness";

import { selection, checklistFor } from "./variant-readiness.test-fixtures";

describe("Step 3 variant readiness", () => {
  it("blocks 106, permits 98 and does not require Content to exist yet", () => {
    expect(
      isWizardVariantSelectionReady({ draft: selection, checklist: checklistFor(selection, 106) }),
    ).toBe(false);
    expect(isWizardVariantSelectionReady({ draft: selection, checklist: checklistFor() })).toBe(
      true,
    );
  });
  it("still blocks when another listing exceeds 100 or is empty", () => {
    const checklist = checklistFor();
    checklist.variantUnits[1].exceeded = true;
    expect(isWizardVariantSelectionReady({ draft: selection, checklist })).toBe(false);
    checklist.variantUnits[1].exceeded = false;
    checklist.variantUnits[1].selectedCount = 0;
    expect(isWizardVariantSelectionReady({ draft: selection, checklist })).toBe(false);
  });
  it("invalidates checks after a color, size, template, draft or per-listing assignment changes", () => {
    const changes = [
      { ...selection, id: "other" },
      { ...selection, templateId: "other" },
      { ...selection, enabledSizesByColor: { Black: ["S"], White: ["S"] } },
      { ...selection, designPairs: [{ ...selection.designPairs[0], enabledColorIds: ["white"] }] },
    ];
    for (const draft of changes)
      expect(isWizardVariantSelectionReady({ draft, checklist: checklistFor() })).toBe(false);
    expect(
      isWizardVariantSelectionReady({ draft: selection, checklist: checklistFor(), pending: true }),
    ).toBe(false);
  });
  it("ignores ordering but preserves pair identity and empty size selections", () => {
    expect(
      getWizardVariantSelectionKey({
        ...selection,
        enabledColorIds: ["white", "black"],
        enabledSizes: ["M", "S"],
      }),
    ).toBe(getWizardVariantSelectionKey(selection));
    const sizes = buildWizardSizeSelection(
      [
        { id: "black", name: "Black" },
        { id: "white", name: "White" },
      ],
      ["black", "white"],
      new Map([
        ["black", new Set<string>()],
        ["white", new Set(["S"])],
      ]),
    );
    expect(sizes).toEqual({
      enabledSizes: ["S"],
      enabledSizesByColor: { Black: [], White: ["S"] },
    });
  });
});
