import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptDescriptionHtmlForCatalog,
  adaptTitleForCatalog,
  classifyGarmentKind,
  extractCatalogDesignBase,
  matchShopifyTitleToTemplateIds,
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
    adaptTitleForCatalog("Desert Wildlife", "Long Sleeve"),
    "Desert Wildlife Long Sleeve",
  );

  const srcHtml =
    '<p><strong>Desert Wildlife T-Shirt – Vintage Graphic Tee</strong></p><p>Wear this soft tee every day.</p>';
  const adapted = adaptDescriptionHtmlForCatalog(srcHtml, "Sweatshirt");
  assert.equal(
    adapted,
    '<p><strong>Desert Wildlife Sweatshirt – Vintage Sweatshirt</strong></p><p>Wear this soft sweatshirt every day.</p>',
  );
});
