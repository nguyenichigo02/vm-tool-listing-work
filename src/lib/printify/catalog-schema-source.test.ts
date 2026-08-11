import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
const migration = readFileSync(
  new URL(
    "../../../prisma/migrations/20260811150000_printify_catalog_cache_v2/migration.sql",
    import.meta.url,
  ),
  "utf8",
);

test("catalog metadata is global while commercial data is scoped by Printify shop", () => {
  assert.match(schema, /model PrintifyCatalogSnapshot/);
  assert.match(schema, /@@id\(\[blueprintId, printProviderId, includeOutOfStock\]\)/);
  assert.match(schema, /model PrintifyShopVariantCache/);
  assert.match(schema, /@@id\(\[printifyShopId, blueprintId, printProviderId, variantId\]\)/);
  assert.match(migration, /HAVING COUNT\(DISTINCT ps\."id"\) = 1/);
  assert.doesNotMatch(migration, /DROP TABLE.*printify_variant_cache/i);
});
