import assert from "node:assert/strict";
import test from "node:test";
import { splitImageGroupsByPlaceholder } from "./variant-placement-groups";

const catalogVariants = [
  { id: 11, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
  { id: 12, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
  { id: 21, placeholders: [{ position: "front", width: 2835, height: 3225 }] },
  { id: 31, placeholders: [{ position: "front", width: 3000, height: 3413 }] },
];

test("splits a single design by native Printify placeholder dimensions", () => {
  assert.deepEqual(
    splitImageGroupsByPlaceholder({
      imageGroups: [{ imageId: "design", variantIds: [11, 12, 21, 31] }],
      catalogVariants,
    }),
    [
      { imageId: "design", variantIds: [11, 12] },
      { imageId: "design", variantIds: [21] },
      { imageId: "design", variantIds: [31] },
    ],
  );
});

test("preserves light/dark image assignments while splitting placement groups", () => {
  assert.deepEqual(
    splitImageGroupsByPlaceholder({
      imageGroups: [
        { imageId: "light", variantIds: [11, 21] },
        { imageId: "dark", variantIds: [12, 31] },
      ],
      catalogVariants,
    }),
    [
      { imageId: "light", variantIds: [11] },
      { imageId: "light", variantIds: [21] },
      { imageId: "dark", variantIds: [12] },
      { imageId: "dark", variantIds: [31] },
    ],
  );
});

test("falls back without dropping variants when catalog placement data is unavailable", () => {
  const imageGroups = [{ imageId: "design", variantIds: [11, 999] }];
  assert.deepEqual(splitImageGroupsByPlaceholder({ imageGroups }), imageGroups);
  assert.deepEqual(splitImageGroupsByPlaceholder({ imageGroups, catalogVariants }), [
    { imageId: "design", variantIds: [11] },
    { imageId: "design", variantIds: [999] },
  ]);
});
