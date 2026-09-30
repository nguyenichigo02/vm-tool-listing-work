import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("src/app/api/shopify/callback/route.ts", "utf8");

describe("Shopify OAuth callback webhook registration", () => {
  it("registers products/create after saving the token and never blocks the connect flow", () => {
    const saveAt = source.indexOf("shopifyTokenEncrypted: tokenEncrypted");
    const registerAt = source.indexOf("registerProductCreateWebhook(shopifyClient");

    assert.ok(saveAt > 0 && registerAt > saveAt);
    assert.match(source, /\[ShopifyCallback\] Webhook registration failed/);
  });

  it("reads the webhook base URL at runtime instead of the build-time inlined value", () => {
    assert.doesNotMatch(source, /process\.env\.NEXT_PUBLIC_APP_URL/);
    assert.match(source, /resolveWebhookBaseUrl\(baseUrl\)/);
  });
});
