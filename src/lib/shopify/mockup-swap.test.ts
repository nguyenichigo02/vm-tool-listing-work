import assert from "node:assert/strict";
import test from "node:test";
import {
  computeMediaIdsToDelete,
  extractProductColorsFromOptions,
  extractVariantColorName,
  matchBulkProductQueries,
  parseBulkNameQueries,
  planShopifyMockupSwapColors,
  selectDesignForTone,
  type SwapColorOption,
  type SwapTemplateMockupItem,
} from "./mockup-swap";

const STORE_COLORS: SwapColorOption[] = [
  { id: "c-black", name: "Black", hex: "#111111", tone: "dark" },
  { id: "c-white", name: "White", hex: "#ffffff", tone: "light" },
  { id: "c-purple", name: "Heather Team Purple", hex: "#5a3e7a", tone: "dark" },
  { id: "c-ath", name: "Athletic Heather", hex: "#c8c8c8", tone: "light" },
];

const TEMPLATE_MOCKUPS: SwapTemplateMockupItem[] = [
  {
    id: "tmi-black",
    appliesToColorIds: ["c-black"],
    isPrimary: true,
    sortOrder: 0,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    mockup: {
      id: "m-black",
      name: "Black Studio",
      storagePath: "mockups/library/black.jpg",
      width: 1000,
      height: 1000,
      view: "front",
      compositeRegionPx: null,
    },
  },
  {
    id: "tmi-ath",
    appliesToColorIds: ["c-ath"],
    isPrimary: false,
    sortOrder: 1,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    mockup: {
      id: "m-ath",
      name: "Athletic Heather Studio",
      storagePath: "mockups/library/ath.jpg",
      width: 1000,
      height: 1000,
      view: "front",
      compositeRegionPx: null,
    },
  },
];

test("extractVariantColorName resolves Color option and ignores Size options", () => {
  assert.equal(
    extractVariantColorName([
      { name: "Size", value: "M" },
      { name: "Color", value: "Heather Team Purple" },
    ]),
    "Heather Team Purple",
  );
  assert.equal(
    extractVariantColorName([
      { name: "Màu sắc", value: "Black" },
      { name: "Size", value: "XL" },
    ]),
    "Black",
  );
  assert.equal(extractVariantColorName([{ name: "Size", value: "2XL" }]), null);
});

test("extractProductColorsFromOptions extracts unique color values", () => {
  assert.deepEqual(
    extractProductColorsFromOptions([
      { name: "Size", values: ["S", "M", "L"] },
      { name: "Color", values: ["Black", "White", "black"] },
    ]),
    ["Black", "White"],
  );
});

test("planShopifyMockupSwapColors matches covered colors and reports missing colors safely", () => {
  const plan = planShopifyMockupSwapColors({
    shopifyColors: ["Black", "Athletic Heather", "Heather Forest", "Azalea"],
    storeColors: STORE_COLORS,
    templateMockups: TEMPLATE_MOCKUPS,
  });

  assert.deepEqual(
    plan.matched.map((m) => [m.colorName, m.tone, m.templateMockupItem.id]),
    [
      ["Black", "dark", "tmi-black"],
      ["Athletic Heather", "light", "tmi-ath"],
    ],
  );
  assert.deepEqual(plan.missingColors, ["Heather Forest", "Azalea"]);
});

test("computeMediaIdsToDelete preserves media attached to skipped colors and newly uploaded media", () => {
  const toDelete = computeMediaIdsToDelete({
    oldMediaIds: ["gid://shopify/MediaImage/1", "gid://shopify/MediaImage/2", "gid://shopify/MediaImage/3"],
    newMediaIds: ["gid://shopify/MediaImage/10", "gid://shopify/MediaImage/11"],
    preservedMediaIds: ["gid://shopify/MediaImage/2"],
  });

  assert.deepEqual(toDelete, ["gid://shopify/MediaImage/1", "gid://shopify/MediaImage/3"]);
});

test("selectDesignForTone chooses dark design for dark shirts and falls back cleanly", () => {
  assert.equal(
    selectDesignForTone({ tone: "dark", lightDesignPath: "light.png", darkDesignPath: "dark.png" }),
    "dark.png",
  );
  assert.equal(
    selectDesignForTone({ tone: "light", lightDesignPath: "light.png", darkDesignPath: "dark.png" }),
    "light.png",
  );
  assert.equal(
    selectDesignForTone({ tone: "dark", lightDesignPath: "light.png", darkDesignPath: null }),
    "light.png",
  );
});

test("parseBulkNameQueries & matchBulkProductQueries match multiple titles and product URLs in pasted order", () => {
  const queries = parseBulkNameQueries(`
    Simple Woman T-shirt
    https://mindcloth.com/products/dont-stop-pilates-lady-v-neck
    Nonexistent Design
    Simple Woman T-shirt
  `);
  assert.equal(queries.length, 3);

  const products = [
    { id: "p1", title: "Don't Stop Pilates Lady V-neck", handle: "dont-stop-pilates-lady-v-neck" },
    { id: "p2", title: "Simple Woman T-shirt", handle: "simple-woman-t-shirt" },
    { id: "p3", title: "Jumpboard Rating T-shirt", handle: "jumpboard-rating-t-shirt" },
  ];

  const { matched, unmatchedQueries } = matchBulkProductQueries(products, queries);
  assert.deepEqual(
    matched.map((p) => p.id),
    ["p2", "p1"],
  );
  assert.deepEqual(unmatchedQueries, ["Nonexistent Design"]);
});
