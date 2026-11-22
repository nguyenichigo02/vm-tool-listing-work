import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PLACEMENT } from "../placement/types";
import {
  PrintifyAuthenticationError,
  PrintifyBillingError,
  type PrintifyClient,
  type PrintifyErrorMetadata,
  PrintifyPermissionError,
  PrintifyRateLimitError,
  PrintifyServerError,
  PrintifyValidationError,
} from "./client";
import {
  buildPrintifyProductPayload,
  createOrUpdatePrintifyProduct,
  ensurePrintifyImage,
  getAndVerifyPrintifyProductImageGroups,
  PrintifyMockupTimeoutError,
  parsePrintifyMockupImages,
  pollPrintifyMockups,
  repairPrintifyProductVariantAssignments,
  resolvePrintifyUploadUrl,
} from "./product";
import { PrintifyVariantLimitError } from "./variant-limit";

const placementData = {
  version: "2.1" as const,
  variants: {
    _default: {
      front: { ...DEFAULT_PLACEMENT, xMm: 120 },
      back: { ...DEFAULT_PLACEMENT, xMm: 130 },
    },
  },
};

const frontPlacementData = {
  version: "2.1" as const,
  variants: {
    _default: {
      front: { ...DEFAULT_PLACEMENT, xMm: 120 },
    },
  },
};

test("parsePrintifyMockupImages keeps real image urls and camera metadata", () => {
  const images = parsePrintifyMockupImages("product-1", [
    {
      id: "img-front",
      src: "https://images.printify.com/front.png",
      variant_ids: [101, 102],
      position: "front",
      is_default: true,
    },
    {
      id: "img-person-1",
      src: "https://images.printify.com/person.png",
      variant_ids: [101],
      position: "front",
      is_default: false,
    },
  ]);

  assert.equal(images.length, 2);
  assert.equal(images[0].printifyMockupId, "img-front");
  assert.equal(images[0].mockupType, "front");
  assert.equal(images[0].cameraLabel, "Front");
  assert.equal(images[0].isDefault, true);
  assert.deepEqual(images[0].variantIds, [101, 102]);
});

test("buildPrintifyProductPayload includes one placeholder per enabled placement view", () => {
  const payload = buildPrintifyProductPayload({
    title: "[DRAFT] Test",
    description: "Draft product",
    blueprintId: 384,
    printProviderId: 99,
    variantIds: [101, 102],
    imageId: "design-image-id",
    placementData,
  }) as {
    print_areas: Array<{ placeholders: Array<{ position: string }> }>;
    variants: Array<{ id: number }>;
    visible?: boolean;
    is_locked?: boolean;
  };

  assert.deepEqual(
    payload.print_areas.map((area) => area.placeholders.map((p) => p.position)),
    [["front", "back"]],
  );
  assert.deepEqual(
    payload.variants.map((v) => v.id),
    [101, 102],
  );
  assert.equal("visible" in payload, false);
  assert.equal("is_locked" in payload, false);
});

test("buildPrintifyProductPayload makes the dark image default and isolates light colors", () => {
  const payload = buildPrintifyProductPayload({
    title: "Paired product",
    description: "Description",
    blueprintId: 12,
    printProviderId: 99,
    variantIds: [11, 12, 21, 22, 31],
    variants: [
      { id: 11, price: 2000, is_enabled: true },
      { id: 12, price: 2000, is_enabled: true },
      { id: 21, price: 2000, is_enabled: true },
      { id: 22, price: 2000, is_enabled: true },
      { id: 31, price: 2000, is_enabled: true },
    ],
    imageId: "",
    imageGroups: [
      { imageId: "light-image", variantIds: [11, 21, 31] },
      { imageId: "dark-image", variantIds: [12, 22] },
    ],
    defaultImageId: "dark-image",
    catalogVariants: [
      {
        id: 11,
        title: "White / S",
        options: { color: "White" },
        placeholders: [{ position: "front", width: 2681, height: 3051 }],
      },
      {
        id: 12,
        title: "Black / S",
        options: { color: "Black" },
        placeholders: [{ position: "front", width: 2681, height: 3051 }],
      },
      {
        id: 21,
        title: "White / M",
        options: { color: "White" },
        placeholders: [{ position: "front", width: 2681, height: 3051 }],
      },
      {
        id: 22,
        title: "Black / M",
        options: { color: "Black" },
        placeholders: [{ position: "front", width: 2681, height: 3051 }],
      },
      {
        id: 31,
        title: "Athletic Heather / L",
        options: { color: "Athletic Heather" },
        placeholders: [{ position: "front", width: 2681, height: 3051 }],
      },
    ],
    placementData: frontPlacementData,
  }) as {
    print_areas: Array<{
      variant_ids: number[];
      placeholders: Array<{ images: Array<{ id: string }> }>;
    }>;
  };

  assert.deepEqual(
    payload.print_areas.map((area) => ({
      variantIds: area.variant_ids,
      imageId: area.placeholders[0]?.images[0]?.id,
    })),
    [
      { variantIds: [12, 22], imageId: "dark-image" },
      { variantIds: [11, 21], imageId: "light-image" },
      { variantIds: [31], imageId: "light-image" },
    ],
  );
});

test("createOrUpdatePrintifyProduct rejects overflow instead of silently disabling variants", async () => {
  let createCalls = 0;
  const client = {
    createProduct: async () => {
      createCalls += 1;
      return { id: "unexpected", title: "unexpected", images: [] };
    },
  } as unknown as PrintifyClient;

  await assert.rejects(
    createOrUpdatePrintifyProduct({
      client,
      shopId: 1,
      blueprintId: 1,
      printProviderId: 2,
      variantIds: Array.from({ length: 101 }, (_, index) => index + 1),
      variants: Array.from({ length: 101 }, (_, index) => ({
        id: index + 1,
        price: 2000,
        is_enabled: true,
      })),
      imageId: "image",
      placementData,
      title: "Overflow",
      description: "Overflow",
    }),
    PrintifyVariantLimitError,
  );
  assert.equal(createCalls, 0);
});

test("createOrUpdatePrintifyProduct loads catalog placeholders for new products", async () => {
  let createdPayload: Record<string, unknown> | null = null;
  const client = {
    getBlueprintVariants: async () => ({
      variants: [
        {
          id: 11,
          placeholders: [
            { position: "front", width: 2681, height: 3051 },
            { position: "back", width: 2681, height: 3051 },
          ],
        },
        {
          id: 21,
          placeholders: [
            { position: "front", width: 2835, height: 3225 },
            { position: "back", width: 2835, height: 3225 },
          ],
        },
      ],
    }),
    createProduct: async (_shopId: number, payload: Record<string, unknown>) => {
      createdPayload = payload;
      return { id: "product", title: "Product", images: [] };
    },
  } as unknown as PrintifyClient;

  await createOrUpdatePrintifyProduct({
    client,
    shopId: 1,
    blueprintId: 972,
    printProviderId: 39,
    variantIds: [11, 21],
    variants: [
      { id: 11, price: 2000, is_enabled: true },
      { id: 21, price: 2000, is_enabled: true },
    ],
    imageId: "normalized-image",
    placementData,
    title: "V-neck",
    description: "V-neck",
  });

  assert.ok(createdPayload);
  const printAreas = (createdPayload as { print_areas: Array<{ variant_ids: number[] }> })
    .print_areas;
  assert.deepEqual(
    printAreas.map((area) => area.variant_ids),
    [[11, 21]],
  );
});

test("createOrUpdatePrintifyProduct sends paired colors as separate Printify areas", async () => {
  let createdPayload: Record<string, unknown> | null = null;
  let catalogOptions: { includeOutOfStock?: boolean } | undefined;
  const client = {
    getBlueprintVariants: async (
      _blueprintId: number,
      _printProviderId: number,
      options?: { includeOutOfStock?: boolean },
    ) => {
      catalogOptions = options;
      return {
        variants: [
          {
            id: 11,
            title: "White / S",
            options: { color: "White" },
            placeholders: [{ position: "front", width: 2681, height: 3051 }],
          },
          {
            id: 12,
            title: "Black / S",
            options: { color: "Black" },
            placeholders: [{ position: "front", width: 2681, height: 3051 }],
          },
          {
            id: 21,
            title: "White / M",
            options: { color: "White" },
            placeholders: [{ position: "front", width: 2681, height: 3051 }],
          },
          {
            id: 22,
            title: "Black / M",
            options: { color: "Black" },
            placeholders: [{ position: "front", width: 2681, height: 3051 }],
          },
          {
            id: 31,
            title: "Athletic Heather / L",
            options: { color: "Athletic Heather" },
            placeholders: [{ position: "front", width: 2681, height: 3051 }],
          },
        ],
      };
    },
    createProduct: async (_shopId: number, payload: Record<string, unknown>) => {
      createdPayload = payload;
      return { id: "product", title: "Product", images: [] };
    },
    getProduct: async () => ({
      id: "product",
      title: "Product",
      blueprint_id: 12,
      print_provider_id: 99,
      variants: [
        { id: 11, price: 2000, is_enabled: true },
        { id: 12, price: 2000, is_enabled: true },
        { id: 21, price: 2000, is_enabled: true },
        { id: 22, price: 2000, is_enabled: true },
        { id: 31, price: 2000, is_enabled: true },
      ],
      print_areas: [
        {
          variant_ids: [12, 22],
          placeholders: [{ position: "front", images: [{ id: "dark-image" }] }],
        },
        {
          variant_ids: [11, 21],
          placeholders: [{ position: "front", images: [{ id: "light-image" }] }],
        },
        {
          variant_ids: [31],
          placeholders: [{ position: "front", images: [{ id: "light-image" }] }],
        },
      ],
    }),
  } as unknown as PrintifyClient;

  await createOrUpdatePrintifyProduct({
    client,
    shopId: 1,
    blueprintId: 12,
    printProviderId: 99,
    variantIds: [11, 12, 21, 22, 31],
    variants: [
      { id: 11, price: 2000, is_enabled: true },
      { id: 12, price: 2000, is_enabled: true },
      { id: 21, price: 2000, is_enabled: true },
      { id: 22, price: 2000, is_enabled: true },
      { id: 31, price: 2000, is_enabled: true },
    ],
    imageId: "",
    imageGroups: [
      { imageId: "light-image", variantIds: [11, 21, 31] },
      { imageId: "dark-image", variantIds: [12, 22] },
    ],
    defaultImageId: "dark-image",
    placementData: frontPlacementData,
    title: "Paired product",
    description: "Paired product",
  });

  assert.deepEqual(catalogOptions, { includeOutOfStock: true });
  assert.ok(createdPayload);
  const payload = createdPayload as {
    print_areas: Array<{
      variant_ids: number[];
      placeholders: Array<{ images: Array<{ id: string }> }>;
    }>;
  };
  assert.deepEqual(
    payload.print_areas.map((area) => ({
      variantIds: area.variant_ids,
      imageId: area.placeholders[0]?.images[0]?.id,
    })),
    [
      { variantIds: [12, 22], imageId: "dark-image" },
      { variantIds: [11, 21], imageId: "light-image" },
      { variantIds: [31], imageId: "light-image" },
    ],
  );
});

test("repairPrintifyProductVariantAssignments moves provider-added variants to default", async () => {
  let updatedPayload: Record<string, unknown> | null = null;
  const product = {
    id: "product",
    title: "Product",
    blueprint_id: 12,
    print_provider_id: 99,
    variants: [
      { id: 11, price: 2000, is_enabled: true },
      { id: 12, price: 2000, is_enabled: true },
      { id: 999, price: 2000, is_enabled: false },
    ],
    print_areas: [
      {
        variant_ids: [12],
        placeholders: [{ position: "front", images: [{ id: "dark-image" }] }],
      },
      {
        variant_ids: [11, 999],
        placeholders: [
          { position: "front", images: [{ id: "light-image" }] },
          // Printify-injected neck text layer; echoing it back fails with code 8253.
          { position: "neck", images: [{ id: "printify-text-layer" }] },
        ],
      },
    ],
  };
  const client = {
    getProduct: async () => product,
    updateProduct: async (
      _shopId: number,
      _productId: string,
      payload: Record<string, unknown>,
    ) => {
      updatedPayload = payload;
      return product;
    },
  } as unknown as PrintifyClient;

  await repairPrintifyProductVariantAssignments({
    client,
    shopId: 1,
    productId: "product",
    basePayload: {
      title: "Product",
      description: "Product",
      blueprint_id: 12,
      print_provider_id: 99,
    },
    expectedImageGroups: [
      { imageId: "light-image", variantIds: [11] },
      { imageId: "dark-image", variantIds: [12] },
    ],
    defaultImageId: "dark-image",
  });

  assert.ok(updatedPayload);
  assert.deepEqual(
    (updatedPayload as { print_areas: Array<{ variant_ids: number[] }> }).print_areas.map(
      (area) => area.variant_ids,
    ),
    [[12, 999], [11]],
  );
  assert.deepEqual(
    (
      updatedPayload as { print_areas: Array<{ placeholders: Array<{ position: string }> }> }
    ).print_areas.map((area) => area.placeholders.map((placeholder) => placeholder.position)),
    [["front"], ["front"]],
  );
  assert.deepEqual(
    (updatedPayload as { variants: Array<{ id: number }> }).variants.map((variant) => variant.id),
    [11, 12, 999],
  );
});

test("createOrUpdatePrintifyProduct drops stale disabled variants missing from the live catalog", async () => {
  let createdPayload: Record<string, unknown> | null = null;
  const client = {
    getBlueprintVariants: async () => ({
      variants: [
        { id: 11, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
        { id: 21, placeholders: [{ position: "front", width: 2835, height: 3225 }] },
      ],
    }),
    createProduct: async (_shopId: number, payload: Record<string, unknown>) => {
      createdPayload = payload;
      return { id: "product", title: "Product", images: [] };
    },
  } as unknown as PrintifyClient;

  await createOrUpdatePrintifyProduct({
    client,
    shopId: 1,
    blueprintId: 972,
    printProviderId: 39,
    variantIds: [11, 21],
    variants: [
      { id: 11, price: 2100, is_enabled: true, sku: "SKU-11", is_default: true },
      { id: 21, price: 2200, is_enabled: true, sku: "SKU-21" },
      { id: 999, price: 2300, is_enabled: false, sku: "STALE-999" },
    ],
    imageId: "normalized-image",
    placementData: frontPlacementData,
    title: "V-neck",
    description: "V-neck",
  });

  assert.ok(createdPayload);
  const payload = createdPayload as {
    variants: Array<{ id: number; price: number; is_enabled: boolean; sku?: string }>;
    print_areas: Array<{ variant_ids: number[] }>;
  };
  assert.deepEqual(payload.variants, [
    { id: 11, price: 2100, is_enabled: true, sku: "SKU-11", is_default: true },
    { id: 21, price: 2200, is_enabled: true, sku: "SKU-21" },
  ]);
  assert.deepEqual(
    payload.print_areas.map((area) => area.variant_ids),
    [[11, 21]],
  );
});

test("createOrUpdatePrintifyProduct rejects a selected variant missing from the live catalog", async () => {
  let createCalls = 0;
  const client = {
    getBlueprintVariants: async () => ({
      variants: [{ id: 11, placeholders: [{ position: "front", width: 2681, height: 3051 }] }],
    }),
    createProduct: async () => {
      createCalls += 1;
      return { id: "unexpected", title: "Unexpected", images: [] };
    },
  } as unknown as PrintifyClient;

  await assert.rejects(
    createOrUpdatePrintifyProduct({
      client,
      shopId: 1,
      blueprintId: 972,
      printProviderId: 39,
      variantIds: [11, 999],
      variants: [
        { id: 11, price: 2100, is_enabled: true },
        { id: 999, price: 2300, is_enabled: true },
      ],
      imageId: "normalized-image",
      placementData: frontPlacementData,
      title: "V-neck",
      description: "V-neck",
    }),
    /Selected Printify variants are no longer available in the live catalog: 999/,
  );
  assert.equal(createCalls, 0);
});

test("createOrUpdatePrintifyProduct removes stale IDs from paired image groups", async () => {
  let createdPayload: Record<string, unknown> | null = null;
  const client = {
    getBlueprintVariants: async () => ({
      variants: [
        { id: 11, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
        { id: 21, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
      ],
    }),
    createProduct: async (_shopId: number, payload: Record<string, unknown>) => {
      createdPayload = payload;
      return { id: "product", title: "Product", images: [] };
    },
  } as unknown as PrintifyClient;

  const result = await createOrUpdatePrintifyProduct({
    client,
    shopId: 1,
    blueprintId: 972,
    printProviderId: 39,
    variantIds: [11, 21],
    variants: [
      { id: 11, price: 2100, is_enabled: true },
      { id: 21, price: 2200, is_enabled: true },
      { id: 999, price: 2300, is_enabled: false },
    ],
    imageId: "",
    imageGroups: [
      { imageId: "light-image", variantIds: [11, 999] },
      { imageId: "dark-image", variantIds: [21] },
    ],
    placementData: frontPlacementData,
    title: "Paired V-neck",
    description: "Paired V-neck",
  });

  assert.ok(createdPayload);
  const payload = createdPayload as {
    variants: Array<{ id: number }>;
    print_areas: Array<{
      variant_ids: number[];
      placeholders: Array<{ images: Array<{ id: string }> }>;
    }>;
  };
  assert.deepEqual(
    payload.variants.map((variant) => variant.id),
    [11, 21],
  );
  assert.deepEqual(
    payload.print_areas.map((area) => ({
      variantIds: area.variant_ids,
      imageId: area.placeholders[0]?.images[0]?.id,
    })),
    [
      { variantIds: [11], imageId: "light-image" },
      { variantIds: [21], imageId: "dark-image" },
    ],
  );
  assert.deepEqual(result.imageGroups, [
    { imageId: "light-image", variantIds: [11] },
    { imageId: "dark-image", variantIds: [21] },
  ]);
});

test("createOrUpdatePrintifyProduct parks catalog variants added after grouping on the default design", async () => {
  let createdPayload: Record<string, unknown> | null = null;
  const client = {
    getBlueprintVariants: async () => ({
      variants: [
        [11, "White"],
        [21, "Black"],
        [31, "Heather Navy"],
      ].map(([id, color]) => ({
        id,
        title: `${color} / S`,
        options: { color },
        placeholders: [{ position: "front", width: 2681, height: 3051 }],
      })),
    }),
    createProduct: async (_shopId: number, payload: Record<string, unknown>) => {
      createdPayload = payload;
      return { id: "product", title: "Product", images: [] };
    },
    getProduct: async () => ({ id: "product", title: "Product", images: [] }),
  } as unknown as PrintifyClient;

  const result = await createOrUpdatePrintifyProduct({
    client,
    shopId: 1,
    blueprintId: 12,
    printProviderId: 99,
    variantIds: [11, 21],
    imageId: "",
    imageGroups: [
      { imageId: "light-image", variantIds: [11] },
      { imageId: "dark-image", variantIds: [21] },
    ],
    defaultImageId: "dark-image",
    placementData: frontPlacementData,
    title: "Paired tee",
    description: "Paired tee",
  });

  assert.ok(createdPayload);
  const payload = createdPayload as { variants: Array<{ id: number; is_enabled: boolean }> };
  assert.equal(payload.variants.find((variant) => variant.id === 31)?.is_enabled, false);
  assert.deepEqual(result.imageGroups, [
    { imageId: "light-image", variantIds: [11] },
    { imageId: "dark-image", variantIds: [21, 31] },
  ]);
});

test("createOrUpdatePrintifyProduct still rejects a selected variant outside every image group", async () => {
  const client = {
    getBlueprintVariants: async () => ({
      variants: [11, 21, 31].map((id) => ({
        id,
        placeholders: [{ position: "front", width: 2681, height: 3051 }],
      })),
    }),
    createProduct: async () => assert.fail("must not create"),
  } as unknown as PrintifyClient;

  await assert.rejects(
    createOrUpdatePrintifyProduct({
      client,
      shopId: 1,
      blueprintId: 12,
      printProviderId: 99,
      variantIds: [11, 21, 31],
      imageId: "",
      imageGroups: [
        { imageId: "light-image", variantIds: [11] },
        { imageId: "dark-image", variantIds: [21] },
      ],
      placementData: frontPlacementData,
      title: "Paired tee",
      description: "Paired tee",
    }),
    /missing live catalog variants: 31\./,
  );
});

test("getAndVerifyPrintifyProductImageGroups rejects a variant returned with the wrong design", async () => {
  const client = {
    getProduct: async () => ({
      id: "product-1",
      title: "Paired product",
      blueprint_id: 12,
      print_provider_id: 99,
      print_areas: [
        {
          variant_ids: [11, 21],
          placeholders: [
            {
              position: "front_dtg",
              images: [{ id: "light-image" }],
            },
          ],
        },
      ],
    }),
  } as unknown as PrintifyClient;

  await assert.rejects(
    getAndVerifyPrintifyProductImageGroups({
      client,
      shopId: 1,
      productId: "product-1",
      expectedImageGroups: [
        { imageId: "light-image", variantIds: [11] },
        { imageId: "dark-image", variantIds: [21] },
      ],
    }),
    /variant 21 expected image dark-image but Printify returned light-image/,
  );
});

test("getAndVerifyPrintifyProductImageGroups ignores Printify-added layers and disabled variants Printify moved", async () => {
  const product = {
    id: "product-1",
    title: "Paired product",
    blueprint_id: 49,
    print_provider_id: 39,
    variants: [
      { id: 11, is_enabled: true },
      { id: 21, is_enabled: true },
      { id: 22, is_enabled: false },
    ],
    print_areas: [
      {
        // Printify parked disabled variant 22 on the default design.
        variant_ids: [11, 22],
        placeholders: [
          { position: "front", images: [{ id: "light-image" }] },
          { position: "neck", images: [{ id: "printify-text-layer" }] },
        ],
      },
      {
        variant_ids: [21],
        placeholders: [
          { position: "front", images: [{ id: "dark-image" }] },
          { position: "neck", images: [{ id: "printify-text-layer" }] },
        ],
      },
    ],
  };
  const client = { getProduct: async () => product } as unknown as PrintifyClient;
  const expectedImageGroups = [
    { imageId: "light-image", variantIds: [11] },
    { imageId: "dark-image", variantIds: [21, 22] },
  ];

  await getAndVerifyPrintifyProductImageGroups({
    client,
    shopId: 1,
    productId: "product-1",
    expectedImageGroups,
  });

  // An enabled variant on the wrong design must still fail.
  product.variants[2].is_enabled = true;
  await assert.rejects(
    getAndVerifyPrintifyProductImageGroups({
      client,
      shopId: 1,
      productId: "product-1",
      expectedImageGroups,
    }),
    /variant 22 expected image dark-image but Printify returned light-image\./,
  );
});

test("getAndVerifyPrintifyProductImageGroups accepts native-position splits with exact design mapping", async () => {
  const product = {
    id: "product-1",
    title: "Paired product",
    blueprint_id: 12,
    print_provider_id: 99,
    print_areas: [
      {
        variant_ids: [11],
        placeholders: [
          {
            position: "front_dtg",
            images: [{ id: "light-image" }],
          },
        ],
      },
      {
        variant_ids: [21],
        placeholders: [
          {
            position: "front_dtf",
            images: [{ id: "dark-image" }],
          },
        ],
      },
    ],
  };
  const client = {
    getProduct: async () => product,
  } as unknown as PrintifyClient;

  const verified = await getAndVerifyPrintifyProductImageGroups({
    client,
    shopId: 1,
    productId: "product-1",
    expectedImageGroups: [
      { imageId: "light-image", variantIds: [11] },
      { imageId: "dark-image", variantIds: [21] },
    ],
  });

  assert.equal(verified, product);
});

test("getAndVerifyPrintifyProductImageGroups allows the same design across multiple views", async () => {
  const client = {
    getProduct: async () => ({
      id: "product-1",
      title: "Front and back product",
      blueprint_id: 12,
      print_provider_id: 99,
      print_areas: [
        {
          variant_ids: [11],
          placeholders: [{ position: "front", images: [{ id: "light-image" }] }],
        },
        {
          variant_ids: [11],
          placeholders: [{ position: "back", images: [{ id: "light-image" }] }],
        },
      ],
    }),
  } as unknown as PrintifyClient;

  await getAndVerifyPrintifyProductImageGroups({
    client,
    shopId: 1,
    productId: "product-1",
    expectedImageGroups: [{ imageId: "light-image", variantIds: [11] }],
  });
});

test("buildPrintifyProductPayload normalizes placement with per-view print areas", () => {
  const payload = buildPrintifyProductPayload({
    title: "Per-view placement",
    description: "Description",
    blueprintId: 1,
    printProviderId: 2,
    variantIds: [101],
    imageId: "image",
    placementData: {
      version: "2.1" as const,
      variants: {
        _default: {
          front: {
            ...DEFAULT_PLACEMENT,
            xMm: 10,
            yMm: 20,
            widthMm: 100,
            heightMm: 200,
            rotationDeg: 15,
          },
          back: {
            ...DEFAULT_PLACEMENT,
            xMm: 10,
            yMm: 20,
            widthMm: 100,
            heightMm: 200,
            rotationDeg: 15,
          },
        },
      },
    },
    printAreaByView: {
      front: { widthMm: 200, heightMm: 400, safeMarginMm: 3 },
      back: { widthMm: 400, heightMm: 800, safeMarginMm: 3 },
    },
  });

  const placeholders = (
    payload.print_areas as Array<{
      placeholders: Array<{
        position: string;
        images: Array<{ x: number; y: number; scale: number; angle: number }>;
      }>;
    }>
  )[0].placeholders;

  assert.deepEqual(
    placeholders.map((placeholder) => ({
      position: placeholder.position,
      x: placeholder.images[0].x,
      y: placeholder.images[0].y,
      scale: placeholder.images[0].scale,
      angle: placeholder.images[0].angle,
    })),
    [
      { position: "front", x: 0.3, y: 0.3, scale: 0.5, angle: 15 },
      { position: "back", x: 0.15, y: 0.15, scale: 0.25, angle: 15 },
    ],
  );
});

test("pollPrintifyMockups resolves when product images appear", async () => {
  let calls = 0;
  const client = {
    getProduct: async () => {
      calls += 1;
      return calls === 1
        ? { id: "p1", title: "Draft", images: [] }
        : { id: "p1", title: "Draft", images: [{ src: "https://img", position: "front" }] };
    },
  } as unknown as PrintifyClient;

  const images = await pollPrintifyMockups({
    client,
    shopId: 123,
    productId: "p1",
    maxWaitMs: 10_000,
    intervalMs: 1,
    sleep: async () => undefined,
  });

  assert.equal(images.length, 1);
  assert.equal(images[0].sourceUrl, "https://img");
});

test("pollPrintifyMockups throws a timeout when images never appear", async () => {
  let currentTime = 0;
  const client = {
    getProduct: async () => ({ id: "p1", title: "Draft", images: [] }),
  } as unknown as PrintifyClient;

  await assert.rejects(
    pollPrintifyMockups({
      client,
      shopId: 123,
      productId: "p1",
      maxWaitMs: 5,
      intervalMs: 2,
      now: () => currentTime,
      sleep: async (ms) => {
        currentTime += ms;
      },
    }),
    PrintifyMockupTimeoutError,
  );
});

test("buildPrintifyProductPayload supports separate images by variant group", () => {
  const payload = buildPrintifyProductPayload({
    title: "Pair Product",
    description: "Description",
    blueprintId: 1,
    printProviderId: 2,
    variantIds: [101, 102],
    imageId: "legacy",
    placementData: {
      version: "2.1" as const,
      variants: {
        _default: {
          front: { xMm: 0, yMm: 0, widthMm: 100, heightMm: 100, rotationDeg: 0 },
        },
      },
    },
    imageGroups: [
      { imageId: "light-image", variantIds: [101] },
      { imageId: "dark-image", variantIds: [102] },
    ],
  });

  const printAreas = payload.print_areas as Array<{
    variant_ids: number[];
    placeholders: Array<{ images: Array<{ id: string }> }>;
  }>;
  assert.deepEqual(
    printAreas.map((area) => area.variant_ids),
    [[101], [102]],
  );
  assert.equal(printAreas[0].placeholders[0].images[0].id, "light-image");
  assert.equal(printAreas[1].placeholders[0].images[0].id, "dark-image");
});

test("buildPrintifyProductPayload legacy single image still creates one print_area", () => {
  const payload = buildPrintifyProductPayload({
    title: "Single Design",
    description: "Description",
    blueprintId: 1,
    printProviderId: 2,
    variantIds: [101, 102, 103],
    imageId: "single-image",
    placementData: {
      version: "2.1" as const,
      variants: {
        _default: {
          front: { xMm: 0, yMm: 0, widthMm: 100, heightMm: 100, rotationDeg: 0 },
        },
      },
    },
  });

  const printAreas = payload.print_areas as Array<{
    variant_ids: number[];
    placeholders: Array<{ images: Array<{ id: string }> }>;
  }>;
  assert.equal(printAreas.length, 1);
  assert.deepEqual(printAreas[0].variant_ids, [101, 102, 103]);
  assert.equal(printAreas[0].placeholders[0].images[0].id, "single-image");
});

test("buildPrintifyProductPayload uses the largest placeholder for all size variants", () => {
  const payload = buildPrintifyProductPayload({
    title: "V-neck placement groups",
    description: "Description",
    blueprintId: 972,
    printProviderId: 39,
    variantIds: [11, 12, 21, 31],
    imageId: "normalized-image",
    placementData: {
      version: "2.1" as const,
      variants: {
        _default: {
          front: { xMm: 0, yMm: 0, widthMm: 100, heightMm: 100, rotationDeg: 0 },
        },
      },
    },
    catalogVariants: [
      { id: 11, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
      { id: 12, placeholders: [{ position: "front", width: 2681, height: 3051 }] },
      { id: 21, placeholders: [{ position: "front", width: 2835, height: 3225 }] },
      { id: 31, placeholders: [{ position: "front", width: 3000, height: 3413 }] },
    ],
  });

  const printAreas = payload.print_areas as Array<{
    variant_ids: number[];
    placeholders: Array<{ images: Array<{ id: string }> }>;
  }>;
  assert.deepEqual(
    printAreas.map((area) => area.variant_ids),
    [[11, 12, 21, 31]],
  );
  assert.ok(printAreas.every((area) => area.placeholders[0].images[0].id === "normalized-image"));
});

test("buildPrintifyProductPayload emits native DTG placeholders and reference-size coordinates", () => {
  const payload = buildPrintifyProductPayload({
    title: "Lady V-neck",
    description: "Description",
    blueprintId: 3851,
    printProviderId: 52,
    variantIds: [11, 21, 31],
    imageId: "normalized-image",
    placementData: {
      version: "2.1" as const,
      variants: {
        _default: {
          front: {
            ...DEFAULT_PLACEMENT,
            xMm: 10,
            yMm: 20,
            widthMm: 100,
            heightMm: 100,
            presetKey: "printify-v-neck",
          },
        },
      },
    },
    catalogVariants: [
      { id: 11, placeholders: [{ position: "front_dtg", width: 2681, height: 3051 }] },
      { id: 21, placeholders: [{ position: "front_dtg", width: 2835, height: 3225 }] },
      { id: 31, placeholders: [{ position: "front_dtg", width: 3000, height: 3413 }] },
    ],
  });

  const printAreas = payload.print_areas as Array<{
    variant_ids: number[];
    placeholders: Array<{
      position: string;
      images: Array<{ x: number; y: number; scale: number }>;
    }>;
  }>;
  assert.deepEqual(
    printAreas.map((area) => ({
      variantIds: area.variant_ids,
      position: area.placeholders[0]?.position,
    })),
    [{ variantIds: [11, 21, 31], position: "front_dtg" }],
  );
  assert.deepEqual(printAreas[0]?.placeholders[0]?.images[0], {
    x: 0.5,
    y: 0.4571,
    scale: 0.91,
    angle: 0,
    id: "normalized-image",
  });
});

test("createOrUpdatePrintifyProduct rejects unsupported placement before calling create", async () => {
  let createCalls = 0;
  const client = {
    getBlueprintVariants: async () => ({
      variants: [{ id: 11, placeholders: [{ position: "back_dtg", width: 2681, height: 3051 }] }],
    }),
    createProduct: async () => {
      createCalls += 1;
      return { id: "unexpected", title: "Unexpected", images: [] };
    },
  } as unknown as PrintifyClient;

  await assert.rejects(
    createOrUpdatePrintifyProduct({
      client,
      shopId: 1,
      blueprintId: 3851,
      printProviderId: 52,
      variantIds: [11],
      imageId: "normalized-image",
      placementData: {
        version: "2.1" as const,
        variants: { _default: { front: DEFAULT_PLACEMENT } },
      },
      title: "Lady V-neck",
      description: "Description",
    }),
    /no native placeholder for front/,
  );
  assert.equal(createCalls, 0);
});

test("buildPrintifyProductPayload sends Shopify sales channel collections", () => {
  const payload = buildPrintifyProductPayload({
    title: "Collection Product",
    description: "Description",
    blueprintId: 1,
    printProviderId: 2,
    variantIds: [101],
    imageId: "image",
    placementData: {
      version: "2.1" as const,
      variants: {
        _default: {
          front: { xMm: 0, yMm: 0, widthMm: 100, heightMm: 100, rotationDeg: 0 },
        },
      },
    },
    salesChannelCollections: ["Patriotic", "T-Shirts"],
  });

  assert.deepEqual(payload.sales_channel_properties, {
    collections: ["Patriotic", "T-Shirts"],
  });
});

test("resolvePrintifyUploadUrl builds public /api/files URLs", () => {
  assert.equal(
    resolvePrintifyUploadUrl({
      publicBaseUrl: "https://example.ngrok-free.dev/",
      storagePath: "originals/design one.png",
    }),
    "https://example.ngrok-free.dev/api/files/originals/design%20one.png",
  );
});

test("resolvePrintifyUploadUrl rejects local and private URLs", () => {
  for (const publicBaseUrl of [
    "http://localhost:3001",
    "http://127.0.0.1:3001",
    "http://10.0.0.2",
    "http://172.16.1.5",
    "http://192.168.1.10",
  ]) {
    assert.equal(
      resolvePrintifyUploadUrl({
        publicBaseUrl,
        storagePath: "originals/design.png",
      }),
      null,
    );
  }
});

test("ensurePrintifyImage uploads by URL before reading local file when public base URL is valid", async () => {
  const calls: string[] = [];
  const client = {
    uploadImageUrl: async (input: { fileName: string; url: string }) => {
      calls.push(`url:${input.fileName}:${input.url}`);
      return { id: "url-image-id" };
    },
    uploadImageBase64: async () => {
      calls.push("base64");
      return { id: "base64-image-id" };
    },
  } as unknown as PrintifyClient;

  const id = await ensurePrintifyImage({
    client,
    designStoragePath: "originals/design.png",
    publicBaseUrl: "https://example.ngrok-free.dev",
    storage: {
      getBuffer: async () => {
        throw new Error("base64 fallback should not read storage");
      },
    } as any,
  });

  assert.equal(id, "url-image-id");
  assert.deepEqual(calls, [
    "url:design_design.png:https://example.ngrok-free.dev/api/files/originals/design.png",
  ]);
});

function printifyErrorMetadata(
  overrides: Partial<PrintifyErrorMetadata> = {},
): PrintifyErrorMetadata {
  return {
    status: 500,
    endpoint: "/uploads/images.json",
    method: "POST",
    responseBody: "{}",
    retryAfterMs: null,
    requestId: null,
    ...overrides,
  };
}

test("ensurePrintifyImage does not fallback to base64 for non-download URL upload errors", async () => {
  const errors: Error[] = [
    new PrintifyAuthenticationError("auth", printifyErrorMetadata({ status: 401 })),
    new PrintifyPermissionError("permission", printifyErrorMetadata({ status: 403 })),
    new PrintifyBillingError("billing", printifyErrorMetadata({ status: 402 })),
    new PrintifyRateLimitError("rate limit", printifyErrorMetadata({ status: 429 })),
    new PrintifyValidationError("validation", printifyErrorMetadata({ status: 422 })),
    new PrintifyServerError("server", printifyErrorMetadata({ status: 500 })),
    new Error("network timeout"),
  ];

  for (const error of errors) {
    let base64Called = false;
    const client = {
      uploadImageUrl: async () => {
        throw error;
      },
      uploadImageBase64: async () => {
        base64Called = true;
        return { id: "base64-image-id" };
      },
    } as unknown as PrintifyClient;

    await assert.rejects(
      () =>
        ensurePrintifyImage({
          client,
          designStoragePath: "originals/design.png",
          publicBaseUrl: "https://example.ngrok-free.dev",
          storage: {
            getBuffer: async () => {
              throw new Error("base64 fallback should not read storage");
            },
          } as any,
        }),
      error,
    );
    assert.equal(base64Called, false, `base64 should not be called for ${error.name}`);
  }
});

test("ensurePrintifyImage falls back to base64 for Printify remote URL download failure", async () => {
  const calls: string[] = [];
  const downloadError = new PrintifyValidationError(
    "Printify could not download image",
    printifyErrorMetadata({
      status: 400,
      responseBody: JSON.stringify({ code: 10300 }),
    }),
  );
  const client = {
    uploadImageUrl: async () => {
      calls.push("url");
      throw downloadError;
    },
    uploadImageBase64: async (input: { fileName: string; contentsBase64: string }) => {
      calls.push(`base64:${input.fileName}:${input.contentsBase64}`);
      return { id: "base64-image-id" };
    },
  } as unknown as PrintifyClient;

  const id = await ensurePrintifyImage({
    client,
    designStoragePath: "originals/design.png",
    publicBaseUrl: "https://example.ngrok-free.dev",
    storage: {
      getBuffer: async () => Buffer.from("image-bytes"),
    } as any,
  });

  assert.equal(id, "base64-image-id");
  assert.deepEqual(calls, ["url", "base64:design_design.png:aW1hZ2UtYnl0ZXM="]);
});

test("ensurePrintifyImage falls back to base64 when public base URL is local", async () => {
  const calls: string[] = [];
  const client = {
    uploadImageUrl: async () => {
      calls.push("url");
      return { id: "url-image-id" };
    },
    uploadImageBase64: async (input: { fileName: string; contentsBase64: string }) => {
      calls.push(`base64:${input.fileName}:${input.contentsBase64}`);
      return { id: "base64-image-id" };
    },
  } as unknown as PrintifyClient;

  const id = await ensurePrintifyImage({
    client,
    designStoragePath: "originals/design.png",
    publicBaseUrl: "http://localhost:3001",
    storage: {
      getBuffer: async () => Buffer.from("image-bytes"),
    } as any,
  });

  assert.equal(id, "base64-image-id");
  assert.deepEqual(calls, ["base64:design_design.png:aW1hZ2UtYnl0ZXM="]);
});
