import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildVariantColorLookup,
  type CatalogVariantLookupDependencies,
} from "./catalog-variant-lookup";

test("variant color lookup filters a global snapshot by draft variants and colors", async () => {
  let requestedPreferredAccount: string | null = null;
  const dependencies: CatalogVariantLookupDependencies = {
    readDraft: async () => ({
      tenantId: "tenant-1",
      enabledVariantIdsOverride: [1],
      enabledColorIds: ["black-color"],
      template: {
        printifyBlueprintId: 706,
        printifyPrintProviderId: 99,
        enabledVariantIds: [1, 2],
      },
      colors: [
        { id: "black-color", name: "Black", printifyColorId: "black" },
        { id: "white-color", name: "White", printifyColorId: "white" },
      ],
    }),
    readCatalog: async (input) => {
      requestedPreferredAccount = input.preferredAccountId;
      return {
        freshness: "fresh",
        fetchedAt: new Date(),
        snapshotHash: "hash",
        variants: [
          {
            id: 1,
            title: "Black / S",
            options: { color: "Black", size: "S" },
            placeholders: [],
          },
          {
            id: 2,
            title: "White / S",
            options: { color: "White", size: "S" },
            placeholders: [],
          },
        ],
      };
    },
  };

  const lookup = await buildVariantColorLookup(
    { draftId: "draft-1", preferredAccountId: "account-1" },
    dependencies,
  );

  assert.deepEqual([...lookup], [[1, { colorName: "Black" }]]);
  assert.equal(requestedPreferredAccount, "account-1");
});

test("missing draft returns an empty lookup without a Catalog read", async () => {
  let catalogReads = 0;
  const dependencies: CatalogVariantLookupDependencies = {
    readDraft: async () => null,
    readCatalog: async () => {
      catalogReads += 1;
      throw new Error("should not read catalog");
    },
  };

  const lookup = await buildVariantColorLookup(
    { draftId: "missing", preferredAccountId: null },
    dependencies,
  );

  assert.equal(lookup.size, 0);
  assert.equal(catalogReads, 0);
});

test("lookup includes catalog variants for a color added outside the template", async () => {
  const dependencies: CatalogVariantLookupDependencies = {
    readDraft: async () => ({
      tenantId: "tenant-1",
      enabledVariantIdsOverride: [1],
      enabledColorIds: ["black-color", "sage-color"],
      template: {
        printifyBlueprintId: 706,
        printifyPrintProviderId: 99,
        enabledVariantIds: [1],
        templateColorIds: ["black-color"],
      },
      colors: [
        { id: "black-color", name: "Black", printifyColorId: "black" },
        { id: "sage-color", name: "Sage", printifyColorId: "sage" },
      ],
    }),
    readCatalog: async () => ({
      freshness: "fresh",
      fetchedAt: new Date(),
      snapshotHash: "hash",
      variants: [
        { id: 1, title: "Black / S", options: { color: "Black", size: "S" }, placeholders: [] },
        { id: 2, title: "Sage / S", options: { color: "Sage", size: "S" }, placeholders: [] },
      ],
    }),
  };

  const lookup = await buildVariantColorLookup(
    { draftId: "draft-1", preferredAccountId: null },
    dependencies,
  );

  assert.deepEqual(
    [...lookup],
    [
      [1, { colorName: "Black" }],
      [2, { colorName: "Sage" }],
    ],
  );
});
