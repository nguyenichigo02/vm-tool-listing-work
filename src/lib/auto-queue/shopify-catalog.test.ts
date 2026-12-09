import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptDescriptionHtmlForCatalog,
  adaptTitleForCatalog,
  aggregateOrdersToSalesByBase,
  classifyGarmentKind,
  extractCatalogDesignBase,
  matchShopifyTitleToTemplateIds,
  normalizeCatalogDisplayName,
} from "./shopify-catalog";

const STORE_TEMPLATES = [
  { id: "tpl-tshirt", name: "T-shirt" },
  { id: "tpl-womens", name: "Women's T-shirt" },
  { id: "tpl-long", name: "Long Sleeve" },
  { id: "tpl-sweat", name: "Sweatshirt" },
  { id: "tpl-vneck", name: "Lady V-neck" },
];

test("classifyGarmentKind separates T-shirt, Women's T-shirt, and Lady V-neck cleanly", () => {
  assert.equal(classifyGarmentKind("T-shirt"), "tshirt");
  assert.equal(classifyGarmentKind("Women's T-shirt"), "womens_tshirt");
  assert.equal(classifyGarmentKind("Lady V-neck"), "vneck");
  assert.equal(classifyGarmentKind("Long Sleeve"), "long_sleeve");
  assert.equal(classifyGarmentKind("Sweatshirt"), "sweatshirt");
});

test("matchShopifyTitleToTemplateIds does not falsely match T-shirt to Women's T-shirt", () => {
  assert.deepEqual(
    matchShopifyTitleToTemplateIds("Desert Wildlife T-shirt", STORE_TEMPLATES),
    ["tpl-tshirt"],
  );
  assert.deepEqual(
    matchShopifyTitleToTemplateIds("Desert Wildlife Women's T-shirt", STORE_TEMPLATES),
    ["tpl-womens"],
  );
  assert.deepEqual(
    matchShopifyTitleToTemplateIds("Desert Wildlife Lady V-neck", STORE_TEMPLATES),
    ["tpl-vneck"],
  );
  assert.deepEqual(
    matchShopifyTitleToTemplateIds("Desert Wildlife Sweatshirt", STORE_TEMPLATES),
    ["tpl-sweat"],
  );
});

test("extractCatalogDesignBase groups all catalog variants under the same base key", () => {
  assert.equal(extractCatalogDesignBase("Desert Wildlife T-shirt"), "desert wildlife");
  assert.equal(extractCatalogDesignBase("Desert Wildlife Women's T-shirt"), "desert wildlife");
  assert.equal(extractCatalogDesignBase("Desert Wildlife Long Sleeve"), "desert wildlife");
  assert.equal(extractCatalogDesignBase("Desert Wildlife Sweatshirt"), "desert wildlife");
  assert.equal(extractCatalogDesignBase("Desert Wildlife Lady V-neck"), "desert wildlife");
});

test("normalizeCatalogDisplayName strips trailing Tee from Lady V-neck Tee", () => {
  assert.equal(normalizeCatalogDisplayName("Lady V-neck Tee"), "Lady V-neck");
  assert.equal(normalizeCatalogDisplayName("Lady V-neck"), "Lady V-neck");
  assert.equal(normalizeCatalogDisplayName("Long Sleeve Tee"), "Long Sleeve Tee");
  assert.equal(normalizeCatalogDisplayName("Sweatshirt"), "Sweatshirt");
});

test("adaptTitleForCatalog and adaptDescriptionHtmlForCatalog replace garment terms cleanly", () => {
  assert.equal(
    adaptTitleForCatalog("Desert Wildlife T-shirt", "Sweatshirt"),
    "Desert Wildlife Sweatshirt",
  );
  assert.equal(
    adaptTitleForCatalog("Desert Wildlife T-shirt", "Women's T-shirt"),
    "Desert Wildlife Women's T-shirt",
  );
  assert.equal(
    adaptTitleForCatalog("Patchwork Santa Claus T-shirt", "Lady V-neck Tee"),
    "Patchwork Santa Claus Lady V-neck",
  );
  assert.equal(
    adaptTitleForCatalog("Desert Wildlife", "Long Sleeve"),
    "Desert Wildlife Long Sleeve",
  );

  // Exact Shopify description example for Lady V-neck: keep "Graphic Tee", drop "Tee" from "Lady V-neck Tee"
  const santaHtml =
    "<p>🎅🧵✨ <strong>Patchwork Santa Claus Quilt Block T-Shirt – Festive Quilter &amp; Christmas Sewing Graphic Tee</strong></p>" +
    "<p>Celebrate the season with our <strong>Patchwork Santa Claus T-Shirt</strong>! Printed on a soft light heather gray unisex tee, this shirt offers a comfy fit.</p>";
  assert.equal(
    adaptDescriptionHtmlForCatalog(santaHtml, "Lady V-neck Tee"),
    "<p>🎅🧵✨ <strong>Patchwork Santa Claus Quilt Block Lady V-neck – Festive Quilter &amp; Christmas Sewing Graphic Tee</strong></p>" +
      "<p>Celebrate the season with our <strong>Patchwork Santa Claus Lady V-neck</strong>! Printed on a soft light heather gray lady v-neck, this lady v-neck offers a comfy fit.</p>",
  );

  // Outerwear (Sweatshirt / Hoodie) adapts Graphic Tee -> Graphic Sweatshirt
  const srcHtml =
    "<p><strong>Desert Wildlife T-Shirt – Vintage Graphic Tee</strong></p><p>Wear this soft tee every day.</p>";
  const adapted = adaptDescriptionHtmlForCatalog(srcHtml, "Sweatshirt");
  assert.equal(
    adapted,
    "<p><strong>Desert Wildlife Sweatshirt – Vintage Graphic Sweatshirt</strong></p><p>Wear this soft sweatshirt every day.</p>",
  );
});

test("aggregateOrdersToSalesByBase groups multi-catalog sales and excludes cancelled/test/refunded orders", () => {
  const { salesByDesignBase, validOrdersCount } = aggregateOrdersToSalesByBase([
    {
      id: "ord-1",
      test: false,
      cancelledAt: null,
      displayFinancialStatus: "PAID",
      lineItems: {
        nodes: [
          { title: "Patchwork Santa Claus T-shirt", quantity: 10, currentQuantity: 10 },
          { title: "Patchwork Santa Claus Hoodie", quantity: 6, currentQuantity: 5 },
        ],
      },
    },
    {
      id: "ord-2",
      test: false,
      cancelledAt: null,
      displayFinancialStatus: "PARTIALLY_REFUNDED",
      lineItems: {
        nodes: [
          {
            title: "Patchwork Santa Claus Long Sleeve",
            quantity: 3,
            currentQuantity: 2,
          },
        ],
      },
    },
    {
      id: "ord-cancelled",
      test: false,
      cancelledAt: "2026-12-01T00:00:00Z",
      displayFinancialStatus: "REFUNDED",
      lineItems: {
        nodes: [{ title: "Patchwork Santa Claus T-shirt", quantity: 20, currentQuantity: 20 }],
      },
    },
    {
      id: "ord-test",
      test: true,
      cancelledAt: null,
      displayFinancialStatus: "PAID",
      lineItems: {
        nodes: [{ title: "Patchwork Santa Claus T-shirt", quantity: 50, currentQuantity: 50 }],
      },
    },
  ]);

  assert.equal(validOrdersCount, 2);
  const santaKey = extractCatalogDesignBase("Patchwork Santa Claus T-shirt");
  assert.deepEqual(salesByDesignBase.get(santaKey), {
    unitsSold: 17,
    ordersCount: 2,
  });
});
