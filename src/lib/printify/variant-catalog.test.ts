import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { PlacementPosition } from "@prisma/client";
import type { Variant } from "./types";
import {
  buildDummyPrintAreas,
  buildShopifyVariantInputs,
  computeEnabledVariantSelection,
  ensureVariantCostCache,
  PRINTIFY_POSITION_TO_ENUM,
  readVariantCatalogForSelection,
  type CachedVariant,
  type VariantCatalogCommercialRow,
  type VariantCatalogDependencies,
} from "./variant-catalog";
import type { PrintifyClient } from "./client";

const variant: Variant = {
  id: 1,
  title: "Black / S",
  options: { color: "Black", size: "S" },
  placeholders: [{ position: "front", width: 1000, height: 1200 }],
};

const secondVariant: Variant = {
  id: 2,
  title: "Black / M",
  options: { color: "Black", size: "M" },
  placeholders: [{ position: "front", width: 1000, height: 1200 }],
};

test("dummy print areas prefer raw front_dtg and fall back per variant", () => {
  const printAreas = buildDummyPrintAreas(
    [
      {
        id: 1,
        placeholders: [
          { position: "back_dtg", width: 1000, height: 1200 },
          { position: "front", width: 1000, height: 1200 },
          { position: "front_dtg", width: 1000, height: 1200 },
        ],
      },
      {
        id: 2,
        placeholders: [{ position: "front", width: 1000, height: 1200 }],
      },
      {
        id: 3,
        placeholders: [{ position: "front_dtf", width: 1000, height: 1200 }],
      },
      {
        id: 4,
        placeholders: [{ position: "sleeve", width: 500, height: 800 }],
      },
    ],
    "image-1",
  );

  assert.deepEqual(
    printAreas.map((area) => ({
      position: area.placeholders[0]?.position,
      variantIds: area.variant_ids,
    })),
    [
      { position: "front_dtg", variantIds: [1] },
      { position: "front", variantIds: [2] },
      { position: "front_dtf", variantIds: [3] },
      { position: "sleeve", variantIds: [4] },
    ],
  );
});

test("dummy print areas reject variants without a catalog placeholder", () => {
  assert.throws(
    () => buildDummyPrintAreas([{ id: 9, placeholders: [] }], "image-1"),
    /No Printify placeholder found for variant IDs: 9/,
  );
});

function freshRow(shopId: string, costCents: number): VariantCatalogCommercialRow {
  return {
    printifyShopId: shopId,
    blueprintId: 706,
    printProviderId: 99,
    variantId: 1,
    sku: `SKU-${shopId}`,
    costCents,
    isAvailable: true,
    fetchedAt: new Date(),
  };
}

function fakeClient(input: { createProductCalls: number[] }): PrintifyClient {
  return {
    uploadImageBase64: async () => ({ id: "image-1" }),
    createProduct: async () => {
      input.createProductCalls.push(1);
      return {
        id: "dummy-1",
        title: "dummy",
        blueprint_id: 706,
        print_provider_id: 99,
        options: [
          {
            name: "Colors",
            type: "color",
            values: [{ id: 10, title: "Black", colors: ["#111111"] }],
          },
        ],
        variants: [
          {
            id: 1,
            sku: "SKU-current-shop",
            cost: 700,
            is_available: true,
            options: [10],
          },
          {
            id: 2,
            sku: "SKU-current-shop-m",
            cost: 700,
            is_available: false,
            options: [10],
          },
        ],
      };
    },
    deleteProduct: async () => undefined,
  } as unknown as PrintifyClient;
}

function dependencies(
  rows: VariantCatalogCommercialRow[],
  _calls: number[],
  catalogVariants: Variant[] = [variant],
) {
  const storedRows = [...rows];
  const deps: VariantCatalogDependencies = {
    readCatalog: async () => ({
      variants: catalogVariants,
      freshness: "fresh",
      fetchedAt: new Date(),
      snapshotHash: "catalog-hash",
    }),
    readCommercialRows: async ({ printifyShopId, blueprintId, printProviderId }) =>
      storedRows.filter(
        (row) =>
          row.printifyShopId === printifyShopId &&
          row.blueprintId === blueprintId &&
          row.printProviderId === printProviderId,
      ),
    replaceCommercialRows: async ({ printifyShopId, blueprintId, printProviderId, rows: next }) => {
      for (let index = storedRows.length - 1; index >= 0; index -= 1) {
        const row = storedRows[index];
        if (
          row.printifyShopId === printifyShopId &&
          row.blueprintId === blueprintId &&
          row.printProviderId === printProviderId
        ) {
          storedRows.splice(index, 1);
        }
      }
      storedRows.push(...next);
    },
    acquireCommercialLease: async () => ({
      key: "commercial-lock",
      token: "token",
      release: async () => undefined,
    }),
  };
  return { deps, storedRows };
}

function input(client: PrintifyClient, printifyShopId: string, preferredAccountId = "account-1") {
  return {
    client,
    printifyShopId,
    externalShopId: printifyShopId === "shop-a" ? 101 : 202,
    tenantId: "tenant-1",
    blueprintId: 706,
    printProviderId: 99,
    preferredAccountId,
  };
}

test("selection catalog reads existing data without creating a dummy product", async () => {
  const { deps } = dependencies([freshRow("shop-a", 725)], []);

  const result = await readVariantCatalogForSelection(
    {
      printifyShopId: "shop-a",
      tenantId: "tenant-1",
      blueprintId: 706,
      printProviderId: 99,
      preferredAccountId: "account-1",
    },
    deps,
  );

  assert.equal(result[0]?.costCents, 725);
});

test("selection catalog fails closed when exact availability is missing", async () => {
  const { deps } = dependencies([], []);

  await assert.rejects(
    readVariantCatalogForSelection(
      {
        printifyShopId: "shop-a",
        tenantId: "tenant-1",
        blueprintId: 706,
        printProviderId: 99,
        preferredAccountId: "account-1",
      },
      deps,
    ),
    /Fresh Printify variant availability is unavailable/,
  );
});

test("selection catalog returns stale commercial rows for a non-publishing preflight", async () => {
  const stale = freshRow("shop-a", 725);
  stale.fetchedAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const { deps } = dependencies([stale], []);

  const result = await readVariantCatalogForSelection(
    {
      printifyShopId: "shop-a",
      tenantId: "tenant-1",
      blueprintId: 706,
      printProviderId: 99,
      preferredAccountId: "account-1",
    },
    deps,
    { allowStaleCommercialRows: true, assumeAvailableWhenCommercialCacheStale: true },
  );

  assert.equal(result[0]?.costCents, 725);
  assert.equal(result[0]?.isAvailable, true);
});

test("selection catalog assumes missing commercial rows are available for a non-publishing preflight", async () => {
  const { deps } = dependencies([freshRow("shop-a", 500)], [], [variant, secondVariant]);

  const result = await readVariantCatalogForSelection(
    {
      printifyShopId: "shop-a",
      tenantId: "tenant-1",
      blueprintId: 706,
      printProviderId: 99,
      preferredAccountId: "account-1",
    },
    deps,
    { allowStaleCommercialRows: true, assumeAvailableWhenCommercialCacheStale: true },
  );

  assert.equal(result.length, 2);
  assert.equal(result.find((item) => item.variantId === 2)?.isAvailable, true);
});

test("commercial rows are never reused across shops", async () => {
  const createProductCalls: number[] = [];
  const { deps, storedRows } = dependencies([freshRow("shop-a", 500)], createProductCalls);

  const result = await ensureVariantCostCache(
    input(fakeClient({ createProductCalls }), "shop-b"),
    deps,
  );

  assert.equal(createProductCalls.length, 1);
  assert.equal(result[0]?.costCents, 700);
  assert.equal(storedRows.find((row) => row.printifyShopId === "shop-a")?.costCents, 500);
  assert.equal(storedRows.find((row) => row.printifyShopId === "shop-b")?.costCents, 700);
});

test("fresh rows for the same shop avoid dummy products", async () => {
  const createProductCalls: number[] = [];
  const { deps } = dependencies([freshRow("shop-a", 500)], createProductCalls);

  const result = await ensureVariantCostCache(
    input(fakeClient({ createProductCalls }), "shop-a"),
    deps,
  );

  assert.equal(createProductCalls.length, 0);
  assert.equal(result[0]?.costCents, 500);
  assert.equal(result[0]?.sku, "SKU-shop-a");
});

test("fresh commercial rows are rebuilt when they do not cover the full catalog", async () => {
  const createProductCalls: number[] = [];
  const { deps } = dependencies([freshRow("shop-a", 500)], createProductCalls, [
    variant,
    secondVariant,
  ]);

  const result = await ensureVariantCostCache(
    input(fakeClient({ createProductCalls }), "shop-a"),
    deps,
  );

  assert.equal(createProductCalls.length, 1);
  assert.equal(result.length, 2);
  assert.equal(result.find((item) => item.variantId === 2)?.isAvailable, false);
});

test("missing commercial availability is fail-safe unavailable while retaining the size", async () => {
  const { deps } = dependencies([freshRow("shop-a", 500)], [], [variant, secondVariant]);

  const result = await readVariantCatalogForSelection(
    {
      printifyShopId: "shop-a",
      tenantId: "tenant-1",
      blueprintId: 706,
      printProviderId: 99,
      preferredAccountId: "account-1",
    },
    deps,
    { allowStaleCommercialRows: true },
  );

  assert.equal(result.length, 2);
  assert.equal(result.find((item) => item.variantId === 2)?.size, "M");
  assert.equal(result.find((item) => item.variantId === 2)?.isAvailable, false);
});

const variants: CachedVariant[] = [
  {
    variantId: 1,
    colorName: "Black",
    colorHex: "#000",
    size: "S",
    sku: "BLK-S",
    costCents: 800,
    isAvailable: true,
  },
  {
    variantId: 2,
    colorName: "Black",
    colorHex: "#000",
    size: "M",
    sku: "BLK-M",
    costCents: 800,
    isAvailable: true,
  },
  {
    variantId: 3,
    colorName: "White",
    colorHex: "#fff",
    size: "S",
    sku: "WHT-S",
    costCents: 900,
    isAvailable: true,
  },
  {
    variantId: 4,
    colorName: "White",
    colorHex: "#fff",
    size: "M",
    sku: "WHT-M",
    costCents: 900,
    isAvailable: false,
  },
];

describe("computeEnabledVariantSelection", () => {
  it("uses per-color size map when provided", () => {
    const { effectiveVariantIds, effectiveSizesForPayload } = computeEnabledVariantSelection(
      variants,
      ["Black", "White"],
      { Black: ["S"], White: ["S"] },
      [],
    );
    assert.deepEqual(effectiveVariantIds.sort(), [1, 3]);
    assert.deepEqual(effectiveSizesForPayload.sort(), ["S"]);
  });

  it("falls back to the global size list, excluding unavailable variants", () => {
    const { effectiveVariantIds } = computeEnabledVariantSelection(
      variants,
      ["Black", "White"],
      null,
      ["S", "M"],
    );
    assert.deepEqual(effectiveVariantIds.sort(), [1, 2, 3]);
  });
});

describe("buildShopifyVariantInputs", () => {
  it("builds Color+Size+SKU+price ordered by color order, price in USD", () => {
    const payload = [
      { id: 1, price: 2000, sku: "BLK-S" },
      { id: 2, price: 2200, sku: "BLK-M" },
      { id: 3, price: 2100, sku: "WHT-S" },
    ];
    const plan = buildShopifyVariantInputs(variants, payload, [3, 1, 2], ["Black", "White"]);
    assert.deepEqual(
      plan.map((v) => `${v.colorName}/${v.size}@${v.priceUsd}/${v.sku}`),
      ["Black/S@20/BLK-S", "Black/M@22/BLK-M", "White/S@21/WHT-S"],
    );
  });

  it("falls back to cached SKU and zero price when payload missing", () => {
    const plan = buildShopifyVariantInputs(variants, [], [1], ["Black"]);
    assert.deepEqual(plan, [
      {
        printifyVariantId: 1,
        colorName: "Black",
        colorHex: "#000",
        size: "S",
        sku: "BLK-S",
        priceUsd: 0,
      },
    ]);
  });
});

describe("PRINTIFY_POSITION_TO_ENUM", () => {
  const cases: [string, PlacementPosition][] = [
    ["neck", PlacementPosition.NECK_LABEL],
    ["left_sleeve", PlacementPosition.SLEEVE_LEFT],
    ["right_sleeve", PlacementPosition.SLEEVE_RIGHT],
    ["front", PlacementPosition.FRONT],
    ["front_dtg", PlacementPosition.FRONT],
    ["front_dtf", PlacementPosition.FRONT],
    ["back", PlacementPosition.BACK],
    ["back_dtg", PlacementPosition.BACK],
    ["back_dtf", PlacementPosition.BACK],
    ["hem", PlacementPosition.HEM],
  ];

  for (const [printify, expected] of cases) {
    it(`maps Printify position '${printify}' → PlacementPosition.${expected}`, () => {
      assert.equal(PRINTIFY_POSITION_TO_ENUM[printify], expected);
    });
  }

  it("returns undefined for unknown position", () => {
    assert.equal(PRINTIFY_POSITION_TO_ENUM["chest"], undefined);
  });
});
