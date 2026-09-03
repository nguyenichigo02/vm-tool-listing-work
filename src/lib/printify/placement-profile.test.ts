import assert from "node:assert/strict";
import test from "node:test";
import type { PlacementData } from "../placement/types";
import { getPlacementForView } from "../placement/views";
import {
  buildPrintifyEditorCoordinates,
  buildPrintifyPlacementData,
  getPrintifyPlacementProfile,
  resolvePrintifyGarmentType,
} from "./placement-profile";
import { buildPrintifyProductPayload } from "./product";

const PRINT_AREA = {
  widthMm: 355.6,
  heightMm: 406.4,
  safeMarginMm: 3,
};

test("resolves the six garment names with specific precedence", () => {
  assert.equal(
    resolvePrintifyGarmentType({ blueprintTitle: "Comfort Colors T-Shirt" }),
    "Comfort Colors",
  );
  assert.equal(resolvePrintifyGarmentType({ blueprintTitle: "V-Neck T-Shirt" }), "V-Neck");
  assert.equal(
    resolvePrintifyGarmentType({ blueprintTitle: "Long Sleeve T-Shirt" }),
    "Long Sleeve",
  );
  assert.equal(resolvePrintifyGarmentType({ blueprintTitle: "Hooded Sweatshirt" }), "Hoodie");
  assert.equal(resolvePrintifyGarmentType({ blueprintTitle: "Crewneck Sweatshirt" }), "Sweatshirt");
  assert.equal(
    resolvePrintifyGarmentType({ blueprintTitle: "Unisex Heavy Cotton Tee" }),
    "T-Shirt",
  );
});

test("keeps the approved Printify UI ratios in the profile table", () => {
  const expected = {
    "T-Shirt": { scale: 0.84, left: 0.0535, top: 0 },
    "Comfort Colors": { scale: 0.78, left: 0.11, top: 0 },
    "V-Neck": { scale: 0.65, left: 0.045, top: 0 },
    "Long Sleeve": { scale: 0.86, left: 0.1181, top: 0 },
    Sweatshirt: { scale: 0.83, left: 0.0475, top: 0 },
    Hoodie: { scale: 0.52, left: 0.1907, top: 0 },
  } as const;

  for (const [garment, profile] of Object.entries(expected)) {
    assert.deepEqual(getPrintifyPlacementProfile(garment), profile);
  }
});

test("builds the Printify front placement from scale and top-left percentages", () => {
  const data = buildPrintifyPlacementData({
    printArea: PRINT_AREA,
    product: { blueprintTitle: "Unisex Heavy Cotton T-Shirt" },
  });
  assert.ok(data);

  const placement = getPlacementForView(data, "front");
  assert.ok(placement);
  if (!placement) return;

  assert.ok(Math.abs(placement.widthMm / PRINT_AREA.widthMm - 0.84) < 0.000001);
  assert.ok(Math.abs(placement.heightMm / PRINT_AREA.heightMm - 0.84) < 0.000001);
  assert.ok(Math.abs(placement.xMm / PRINT_AREA.widthMm - 0.0535) < 0.000001);
  assert.equal(placement.yMm, 0);
  assert.equal(placement.rotationDeg, 0);
  assert.equal(placement.lockAspect, true);
  assert.equal(placement.placementMode, "preserve");
});

test("serializes each approved profile to Printify center coordinates", () => {
  const expected = [
    { product: "T-Shirt", widthIn: 11.76, heightIn: 13.44, x: 0.4735, y: 0.42, scale: 0.84 },
    {
      product: "Comfort Colors",
      widthIn: 10.92,
      heightIn: 12.48,
      x: 0.5,
      y: 0.39,
      scale: 0.78,
    },
    { product: "V-Neck", widthIn: 9.1, heightIn: 10.4, x: 0.37, y: 0.325, scale: 0.65 },
    {
      product: "Long Sleeve",
      widthIn: 12.04,
      heightIn: 13.76,
      x: 0.5481,
      y: 0.43,
      scale: 0.86,
    },
    {
      product: "Sweatshirt",
      widthIn: 11.62,
      heightIn: 13.28,
      x: 0.4625,
      y: 0.415,
      scale: 0.83,
    },
    { product: "Hoodie", widthIn: 7.28, heightIn: 8.32, x: 0.4507, y: 0.26, scale: 0.52 },
  ] as const;

  for (const profile of expected) {
    const placementData = buildPrintifyPlacementData({
      printArea: PRINT_AREA,
      product: { productType: profile.product },
    });
    assert.ok(placementData);

    const placement = getPlacementForView(placementData, "front");
    assert.ok(placement);
    if (!placement) return;
    assert.ok(Math.abs(placement.widthMm / 25.4 - profile.widthIn) < 0.000001);
    assert.ok(Math.abs(placement.heightMm / 25.4 - profile.heightIn) < 0.000001);

    const payload = buildPrintifyProductPayload({
      title: "Printify placement test",
      description: "Printify placement test",
      blueprintId: 1,
      printProviderId: 2,
      variantIds: [101],
      imageId: "image",
      placementData,
      printAreaByView: { front: PRINT_AREA },
    }) as {
      print_areas: Array<{
        placeholders: Array<{
          images: Array<{ x: number; y: number; scale: number; angle: number }>;
        }>;
      }>;
    };

    const image = payload.print_areas[0].placeholders[0].images[0];
    assert.deepEqual(
      { x: image.x, y: image.y, scale: image.scale, angle: image.angle },
      { x: profile.x, y: profile.y, scale: profile.scale, angle: 0 },
    );
  }
});

test("converts all six approved editor profiles against their live catalog reference areas", () => {
  const expected = [
    {
      product: "T-Shirt",
      placeholder: { width: 3951, height: 4800 },
      coordinates: { x: 0.5, y: 0.42, scale: 0.8929 },
    },
    {
      product: "Comfort Colors",
      placeholder: { width: 4200, height: 4800 },
      coordinates: { x: 0.5, y: 0.39, scale: 0.78 },
    },
    {
      product: "V-Neck",
      placeholder: { width: 3000, height: 3413 },
      coordinates: { x: 0.5, y: 0.4571, scale: 0.91 },
    },
    {
      product: "Long Sleeve",
      placeholder: { width: 4494, height: 5100 },
      coordinates: { x: 0.52, y: 0.4047, scale: 0.8037 },
    },
    {
      product: "Sweatshirt",
      placeholder: { width: 3852, height: 4398 },
      coordinates: { x: 0.5, y: 0.4529, scale: 0.905 },
    },
    {
      product: "Hoodie",
      placeholder: { width: 3531, height: 2352 },
      coordinates: { x: 0.5, y: 0.5306, scale: 0.6185 },
    },
  ] as const;

  for (const item of expected) {
    const placementData = buildPrintifyPlacementData({
      printArea: PRINT_AREA,
      product: { productType: item.product },
    });
    assert.ok(placementData);
    const placement = getPlacementForView(placementData, "front");
    assert.ok(placement);

    const coordinates = buildPrintifyEditorCoordinates({
      placement,
      nativePlaceholder: item.placeholder,
    });
    assert.deepEqual(coordinates, { ...item.coordinates, angle: 0 });
  }
});

test("keeps normalized V-neck placement on the production print area", () => {
  const placementData = buildPrintifyPlacementData({
    printArea: { widthMm: 227, heightMm: 258.3, safeMarginMm: 3 },
    product: { productType: "V-Neck" },
  });
  assert.ok(placementData);

  const payload = buildPrintifyProductPayload({
    title: "Normalized V-neck placement",
    description: "Normalized V-neck placement",
    blueprintId: 972,
    printProviderId: 39,
    variantIds: [101],
    imageId: "normalized-image",
    placementData,
    printAreaByView: {
      front: { widthMm: 227, heightMm: 258.3, safeMarginMm: 3 },
    },
  }) as {
    print_areas: Array<{
      placeholders: Array<{
        images: Array<{ x: number; y: number; scale: number; angle: number }>;
      }>;
    }>;
  };

  const image = payload.print_areas[0].placeholders[0].images[0];
  assert.deepEqual(
    { x: image.x, y: image.y, scale: image.scale, angle: image.angle },
    { x: 0.5541, y: 0.5113, scale: 1.0182, angle: 0 },
  );
});

test("replaces only the Printify front placement and preserves other views", () => {
  const existing = buildPrintifyPlacementData({
    printArea: PRINT_AREA,
    product: { blueprintTitle: "Unisex Heavy Cotton T-Shirt" },
  });
  assert.ok(existing);

  const withBack: PlacementData = {
    ...existing,
    variants: {
      ...existing.variants,
      _default: {
        ...existing.variants._default,
        back: {
          xMm: 10,
          yMm: 20,
          widthMm: 100,
          heightMm: 100,
          rotationDeg: 0,
          lockAspect: true,
          placementMode: "preserve",
          mirrored: false,
        },
      },
    },
  };

  const replaced = buildPrintifyPlacementData({
    printArea: PRINT_AREA,
    product: { blueprintTitle: "Unisex Heavy Cotton T-Shirt" },
    basePlacementData: withBack,
  });
  assert.ok(replaced);
  const back = getPlacementForView(replaced, "back");
  assert.ok(back);
  if (!back) return;
  assert.equal(back.xMm, 10);
  assert.equal(back.yMm, 20);
  assert.equal(back.widthMm, 100);
  assert.equal(back.heightMm, 100);
});

test("returns null for an unknown non-garment instead of applying a T-shirt profile", () => {
  assert.equal(
    buildPrintifyPlacementData({
      printArea: PRINT_AREA,
      product: { blueprintTitle: "Ceramic Mug" },
    }),
    null,
  );
});
