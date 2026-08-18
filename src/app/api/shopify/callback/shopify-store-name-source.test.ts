import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./route.ts", import.meta.url), "utf8");

describe("Shopify OAuth callback canonical store name", () => {
  it("normalizes and persists the Shopify-provided name", () => {
    expect(source).toMatch(
      /import\s*\{\s*normalizeShopifyStoreName\s*\}\s*from\s*["']@\/lib\/shopify\/store-name["']/,
    );
    expect(source).toMatch(
      /shopifyStoreName:\s*normalizeShopifyStoreName\(shopInfo\.name\)/,
    );
  });
});
