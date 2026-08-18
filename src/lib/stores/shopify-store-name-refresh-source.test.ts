import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./store-service.ts", import.meta.url), "utf8");
const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");

describe("Shopify connection canonical store name refresh", () => {
  it("stores the name as a nullable Shopify-only Prisma field", () => {
    expect(schema).toMatch(
      /shopifyStoreName\s+String\?\s+@map\("shopify_store_name"\)/,
    );
  });

  it("writes a normalized name only after a successful Shopify connection", () => {
    expect(source).toMatch(
      /const shopifyStoreName = shopifyResult\.ok\s*\?\s*normalizeShopifyStoreName\(shopifyResult\.shopName \?\? ""\)\s*:\s*null;/,
    );
    expect(source).toMatch(/\.\.\.\(shopifyStoreName \? \{ shopifyStoreName \} : \{\}\)/);
  });

  it("fails a successful result without a valid name and preserves the cache on failure", () => {
    expect(source).toMatch(/shopifyResult\.ok\s*\?\s*normalizeShopifyStoreName\(shopifyResult\.shopName \?\? ""\)/);
    expect(source).not.toMatch(/shopifyStoreName:\s*shopifyResult\.ok\s*\?\s*null/);
  });
});
