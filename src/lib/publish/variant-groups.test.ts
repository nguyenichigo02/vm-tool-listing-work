import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  assertNonEmptyVariantGroups,
  buildPairedPrintifyImageGroups,
  resolveVariantGroupsByColor,
} from "./variant-groups";

test("resolveVariantGroupsByColor maps Printify variant IDs through store colors to light and dark groups", () => {
  const groups = resolveVariantGroupsByColor({
    variants: [
      { id: 101, title: "White / S", options: { color: "White" } },
      { id: 102, title: "Black / S", options: { color: "Black" } },
      { id: 103, title: "Navy / M", options: { color: "Navy" } },
    ],
    storeColors: [
      { id: "white", name: "White", printifyColorId: null },
      { id: "black", name: "Black", printifyColorId: null },
      { id: "navy", name: "Navy", printifyColorId: null },
    ],
    effectiveColorGroups: new Map([
      ["white", "light"],
      ["black", "dark"],
      ["navy", "dark"],
    ]),
  });

  assert.deepEqual(groups.lightVariantIds, [101]);
  assert.deepEqual(groups.darkVariantIds, [102, 103]);
});

test("resolveVariantGroupsByColor handles printifyColorId matching", () => {
  const groups = resolveVariantGroupsByColor({
    variants: [
      { id: 201, title: "Heather Grey / L", options: { color: "Heather Grey" } },
    ],
    storeColors: [
      { id: "hgrey", name: "Heather Grey", printifyColorId: "heather grey" },
    ],
    effectiveColorGroups: new Map([["hgrey", "light"]]),
  });

  assert.deepEqual(groups.lightVariantIds, [201]);
  assert.deepEqual(groups.darkVariantIds, []);
});

test("assertNonEmptyVariantGroups blocks publish when either side has no variants", () => {
  assert.throws(
    () => assertNonEmptyVariantGroups({ lightVariantIds: [], darkVariantIds: [102] }),
    /No light color variants/,
  );
  assert.throws(
    () => assertNonEmptyVariantGroups({ lightVariantIds: [101], darkVariantIds: [] }),
    /No dark color variants/,
  );
});

test("assertNonEmptyVariantGroups passes when both sides have variants", () => {
  assert.doesNotThrow(() =>
    assertNonEmptyVariantGroups({ lightVariantIds: [101], darkVariantIds: [102] }),
  );
});

test("buildPairedPrintifyImageGroups lets normalized global overrides win over conflicting hex", () => {
  const groups = buildPairedPrintifyImageGroups({
    lightImageId: "light-image",
    darkImageId: "dark-image",
    variants: [
      { id: 301, colorName: "Soft  Cream", colorHex: "#111111" },
      { id: 302, colorName: "Black", colorHex: "#000000" },
    ],
    storeColors: [
      { id: "cream", name: "Soft Cream", hex: "#f5f0e6" },
      { id: "black", name: "Black", hex: "#000000" },
    ],
    globalColorGroupOverrides: new Map([[" soft cream ", "light"]]),
  });

  assert.deepEqual(groups, [
    { imageId: "light-image", variantIds: [301] },
    { imageId: "dark-image", variantIds: [302] },
  ]);
});

test("buildPairedPrintifyImageGroups matches provider variants through printifyColorId aliases", () => {
  const groups = buildPairedPrintifyImageGroups({
    lightImageId: "light-image",
    darkImageId: "dark-image",
    variants: [
      { id: 401, colorName: "Heather Grey", colorHex: "#b9b9b9" },
      { id: 402, colorName: "Black", colorHex: "#000000" },
    ],
    storeColors: [
      { id: "grey", name: "Athletic Heather", hex: "#d9d9d9", printifyColorId: "Heather Grey" },
      { id: "black", name: "Black", hex: "#000000" },
    ],
    globalColorGroupOverrides: new Map(),
  });

  assert.deepEqual(groups, [
    { imageId: "light-image", variantIds: [401] },
    { imageId: "dark-image", variantIds: [402] },
  ]);
});

test("buildPairedPrintifyImageGroups keeps the helper pure without catalog-variant-lookup imports", () => {
  const source = readFileSync(new URL("./variant-groups.ts", import.meta.url), "utf8");

  assert.doesNotMatch(source, /@\/lib\/printify\/catalog-variant-lookup/);
});

test("buildPairedPrintifyImageGroups falls back to storeColors.hex when variant colorHex is null", () => {
  const groups = buildPairedPrintifyImageGroups({
    lightImageId: "light-image",
    darkImageId: "dark-image",
    variants: [
      { id: 501, colorName: "White", colorHex: null },
      { id: 502, colorName: "Navy", colorHex: null },
    ],
    storeColors: [
      { id: "white", name: "White", hex: "#ffffff" },
      { id: "navy", name: "Navy", hex: "#0f172a" },
    ],
    globalColorGroupOverrides: new Map(),
  });

  assert.deepEqual(groups, [
    { imageId: "light-image", variantIds: [501] },
    { imageId: "dark-image", variantIds: [502] },
  ]);
});

test("buildPairedPrintifyImageGroups prefers matched storeColors.hex over conflicting variant colorHex", () => {
  const groups = buildPairedPrintifyImageGroups({
    lightImageId: "light-image",
    darkImageId: "dark-image",
    variants: [
      { id: 551, colorName: "Athletic Heather", colorHex: "#111111" },
      { id: 552, colorName: "Black", colorHex: "#000000" },
    ],
    storeColors: [
      { id: "grey", name: "Athletic Heather", hex: "#d9d9d9" },
      { id: "black", name: "Black", hex: "#000000" },
    ],
    globalColorGroupOverrides: new Map(),
  });

  assert.deepEqual(groups, [
    { imageId: "light-image", variantIds: [551] },
    { imageId: "dark-image", variantIds: [552] },
  ]);
});

test("buildPairedPrintifyImageGroups assigns every catalog variant exactly once across the paired groups", () => {
  const groups = buildPairedPrintifyImageGroups({
    lightImageId: "light-image",
    darkImageId: "dark-image",
    variants: [
      { id: 601, colorName: "White", colorHex: "#ffffff" },
      { id: 602, colorName: "Black", colorHex: "#000000" },
      { id: 603, colorName: "White", colorHex: "#ffffff" },
      { id: 604, colorName: "Black", colorHex: "#000000" },
    ],
    selectedVariantIds: [601, 602],
    storeColors: [
      { id: "white", name: "White", hex: "#ffffff" },
      { id: "black", name: "Black", hex: "#000000" },
    ],
    globalColorGroupOverrides: new Map(),
  });

  assert.deepEqual(groups, [
    { imageId: "light-image", variantIds: [601, 603] },
    { imageId: "dark-image", variantIds: [602, 604] },
  ]);
  assert.deepEqual(
    groups.flatMap((group) => group.variantIds).sort((a, b) => a - b),
    [601, 602, 603, 604],
  );
});

test("buildPairedPrintifyImageGroups validates both sides against only the selected variants", () => {
  assert.throws(
    () =>
      buildPairedPrintifyImageGroups({
        lightImageId: "light-image",
        darkImageId: "dark-image",
        variants: [
          { id: 651, colorName: "White", colorHex: "#ffffff" },
          { id: 652, colorName: "Black", colorHex: "#000000" },
        ],
        selectedVariantIds: [651],
        storeColors: [
          { id: "white", name: "White", hex: "#ffffff" },
          { id: "black", name: "Black", hex: "#000000" },
        ],
        globalColorGroupOverrides: new Map(),
      }),
    /No dark color variants/,
  );
});

test("buildPairedPrintifyImageGroups throws when either light or dark side has no catalog variants", () => {
  assert.throws(
    () =>
      buildPairedPrintifyImageGroups({
        lightImageId: "light-image",
        darkImageId: "dark-image",
        variants: [{ id: 701, colorName: "Black", colorHex: "#000000" }],
        storeColors: [{ id: "black", name: "Black", hex: "#000000" }],
        globalColorGroupOverrides: new Map(),
      }),
    /No light color variants/,
  );

  assert.throws(
    () =>
      buildPairedPrintifyImageGroups({
        lightImageId: "light-image",
        darkImageId: "dark-image",
        variants: [{ id: 702, colorName: "White", colorHex: "#ffffff" }],
        storeColors: [{ id: "white", name: "White", hex: "#ffffff" }],
        globalColorGroupOverrides: new Map(),
      }),
    /No dark color variants/,
  );
});
