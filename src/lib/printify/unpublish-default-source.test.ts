import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
const migrationPath = new URL(
  "../../../prisma/migrations/20260827090000_printify_unpublish_default_on/migration.sql",
  import.meta.url,
);
const migration = existsSync(migrationPath) ? readFileSync(migrationPath, "utf8") : "";

test("new Printify shops default post-sync unpublish to enabled", () => {
  assert.match(
    schema,
    /model PrintifyShop[\s\S]*unpublishAfterShopifySync\s+Boolean\s+@default\(true\)/,
  );
  assert.match(
    migration,
    /ALTER TABLE\s+"printify_shops"[\s\S]*ALTER COLUMN\s+"unpublish_after_shopify_sync"\s+SET DEFAULT true/i,
  );
  assert.doesNotMatch(migration, /UPDATE\s+"printify_shops"/i);
});
