import assert from "node:assert/strict";
import test from "node:test";
import { buildAvailableWizardColors } from "./available-colors";

const variant = (variantId: number, colorName: string, size: string, isAvailable = true) => ({
  variantId,
  colorName,
  colorHex: null,
  size,
  sku: null,
  costCents: 0,
  isAvailable,
});

test("buildAvailableWizardColors marks template colors and exposes addable catalog colors", () => {
  const colors = buildAvailableWizardColors({
    variants: [variant(1, "Black", "S"), variant(2, "Black", "M"), variant(3, "Sage", "S")],
    storeColors: [{ id: "black-id", name: "Black", hex: "#111111" }],
    templateColors: [{ id: "black-id", colorId: "black-id", name: "Black", enabled: true }],
    selectedColorIds: ["black-id"],
    enabledSizes: ["S", "M"],
    enabledSizesByColor: null,
  });

  assert.deepEqual(
    colors.map((color) => ({
      key: color.catalogColorKey,
      isTemplateColor: color.isTemplateColor,
      storeColorId: color.storeColorId,
    })),
    [
      { key: "black", isTemplateColor: true, storeColorId: "black-id" },
      { key: "sage", isTemplateColor: false, storeColorId: null },
    ],
  );
  assert.deepEqual(colors[1]?.availableSizes, ["S"]);
  assert.deepEqual(colors[1]?.defaultSizes, ["S"]);
});

test("generic custom mockup covers a color before it is registered", () => {
  const colors = buildAvailableWizardColors({
    variants: [variant(1, "Sage", "S")],
    storeColors: [],
    templateColors: [],
    selectedColorIds: [],
    enabledSizes: [],
    enabledSizesByColor: null,
    templateMockupItems: [
      {
        id: "generic",
        appliesToColorIds: [],
        sortOrder: 0,
        isPrimary: true,
        createdAt: new Date("2026-01-01"),
      },
    ],
  });

  assert.equal(colors[0]?.customMockupCoverage, "available");
});

test("draft-only mockup covers a selected color without changing template membership", () => {
  const colors = buildAvailableWizardColors({
    variants: [variant(1, "Burnt Orange", "S")],
    storeColors: [{ id: "burnt-orange-id", name: "Burnt Orange", hex: "#c65d00" }],
    templateColors: [],
    selectedColorIds: ["burnt-orange-id"],
    enabledSizes: ["S"],
    enabledSizesByColor: null,
    templateMockupItems: [],
    draftMockupColorIds: ["burnt-orange-id"],
  });

  assert.equal(colors[0]?.isTemplateColor, false);
  assert.equal(colors[0]?.customMockupCoverage, "available");
});
