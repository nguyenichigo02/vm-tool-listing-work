import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("scripts/register-shopify-product-webhooks.ts", "utf8");

describe("register Shopify product webhooks script", () => {
  it("requires an https base URL from resolveWebhookBaseUrl", () => {
    assert.match(source, /const baseUrl = resolveWebhookBaseUrl\(\);/);
    assert.match(source, /NEXT_PUBLIC_APP_URL must be an https URL/);
  });
});
