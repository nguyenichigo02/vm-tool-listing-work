import assert from "node:assert/strict";
import test from "node:test";
import {
  PrintifyPlaceholderValidationError,
  resolveNativePrintifyPlaceholder,
  splitImageGroupsByPlaceholder,
} from "./variant-placement-groups";

const catalogVariants = [
  { id: 11, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
  { id: 12, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
  { id: 21, placeholders: [{ position: "front", width: 2835, height: 3225 }] },
  { id: 31, placeholders: [{ position: "front", width: 3000, height: 3413 }] },
];

test("keeps size variants together and uses the largest native placeholder as reference", () => {
  const groups = splitImageGroupsByPlaceholder({
    imageGroups: [{ imageId: "design", variantIds: [11, 12, 21, 31] }],
    catalogVariants,
  });
  assert.deepEqual(
    groups.map(({ imageId, variantIds }) => ({ imageId, variantIds })),
    [{ imageId: "design", variantIds: [11, 12, 21, 31] }],
  );
  assert.deepEqual(groups[0]?.placeholders, [
    { view: "front", position: "front", width: 3000, height: 3413 },
  ]);
});

test("preserves light/dark image assignments while splitting placement groups", () => {
  const groups = splitImageGroupsByPlaceholder({
    imageGroups: [
      { imageId: "light", variantIds: [11, 21] },
      { imageId: "dark", variantIds: [12, 31] },
    ],
    catalogVariants,
  });
  assert.deepEqual(
    groups.map(({ imageId, variantIds }) => ({ imageId, variantIds })),
    [
      { imageId: "light", variantIds: [11, 21] },
      { imageId: "dark", variantIds: [12, 31] },
    ],
  );
});

test("falls back without dropping variants when catalog placement data is unavailable", () => {
  const imageGroups = [{ imageId: "design", variantIds: [11, 999] }];
  assert.deepEqual(splitImageGroupsByPlaceholder({ imageGroups }), imageGroups);
  assert.throws(
    () => splitImageGroupsByPlaceholder({ imageGroups, catalogVariants }),
    /Printify catalog data is missing variant 999/,
  );
});

test("resolves provider-native DTG positions without canonicalizing the payload value", () => {
  const placeholder = resolveNativePrintifyPlaceholder({
    variantId: 3851001,
    view: "front",
    placeholders: [
      { position: "back_dtg", width: 2681, height: 3051 },
      { position: "front_dtg", width: 2681, height: 3051 },
    ],
  });

  assert.deepEqual(placeholder, {
    view: "front",
    position: "front_dtg",
    width: 2681,
    height: 3051,
  });
});

test("groups by native positions across every configured view", () => {
  const groups = splitImageGroupsByPlaceholder({
    imageGroups: [{ imageId: "design", variantIds: [1, 2] }],
    views: ["front", "back"],
    catalogVariants: [
      {
        id: 1,
        placeholders: [
          { position: "front_dtg", width: 2681, height: 3051 },
          { position: "back_dtg", width: 2681, height: 3051 },
        ],
      },
      {
        id: 2,
        placeholders: [
          { position: "front_dtg", width: 2835, height: 3225 },
          { position: "back_dtg", width: 2681, height: 3051 },
        ],
      },
    ],
  });

  assert.deepEqual(
    groups.map((group) => group.variantIds),
    [[1, 2]],
  );
  assert.deepEqual(
    groups[0]?.placeholders?.map(({ view, position }) => ({ view, position })),
    [
      { view: "front", position: "front_dtg" },
      { view: "back", position: "back_dtg" },
    ],
  );
  assert.deepEqual(
    groups[0]?.placeholders?.map(({ view, width, height }) => ({ view, width, height })),
    [
      { view: "front", width: 2835, height: 3225 },
      { view: "back", width: 2681, height: 3051 },
    ],
  );
});

test("rejects missing and ambiguous native placeholders before product creation", () => {
  assert.throws(
    () =>
      resolveNativePrintifyPlaceholder({
        variantId: 1,
        view: "front",
        placeholders: [{ position: "back_dtg", width: 1000, height: 1200 }],
      }),
    PrintifyPlaceholderValidationError,
  );
  assert.throws(
    () =>
      resolveNativePrintifyPlaceholder({
        variantId: 2,
        view: "front",
        placeholders: [
          { position: "front_dtg", width: 1000, height: 1200 },
          { position: "front_dtf", width: 1000, height: 1200 },
        ],
      }),
    /ambiguous native placeholders/,
  );
});
