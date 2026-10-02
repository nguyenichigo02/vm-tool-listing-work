import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  registerOrderWebhooks,
  registerProductCreateWebhook,
  resolveWebhookBaseUrl,
} from "./registration";

function fakeShopifyClient(userErrors: Array<{ field: string[]; message: string }> = []) {
  const calls: Array<{ variables: Record<string, unknown> }> = [];
  return {
    calls,
    client: {
      graphql: async (_query: string, variables: Record<string, unknown>) => {
        calls.push({ variables });
        return {
          webhookSubscriptionCreate: {
            webhookSubscription:
              userErrors.length === 0
                ? { id: "gid://shopify/Webhook/1", topic: variables.topic }
                : null,
            userErrors,
          },
        };
      },
    } as never,
  };
}

describe("Shopify webhook registration", () => {
  it("registers products/create with the current webhook uri input", async () => {
    const { client, calls } = fakeShopifyClient();
    const result = await registerProductCreateWebhook(client, "https://app.example.com");

    assert.deepEqual(result, { registered: ["PRODUCTS_CREATE"], errors: [] });
    assert.equal(calls[0]?.variables.topic, "PRODUCTS_CREATE");
    assert.deepEqual(calls[0]?.variables.webhookSubscription, {
      uri: "https://app.example.com/api/webhooks/shopify/products",
      format: "JSON",
    });
  });

  it("keeps order webhook topics and treats duplicate subscriptions as registered", async () => {
    const { client, calls } = fakeShopifyClient([
      { field: ["topic"], message: "Webhook subscription has already been taken" },
    ]);
    const result = await registerOrderWebhooks(client, "https://app.example.com");

    assert.deepEqual(result, {
      registered: ["ORDERS_CREATE", "ORDERS_UPDATED"],
      errors: [],
    });
    assert.deepEqual(
      calls.map(({ variables }) => variables.topic),
      ["ORDERS_CREATE", "ORDERS_UPDATED"],
    );
    assert.deepEqual(calls[0]?.variables.webhookSubscription, {
      uri: "https://app.example.com/api/webhooks/shopify/orders",
      format: "JSON",
    });
  });
});

describe("resolveWebhookBaseUrl", () => {
  const original = process.env.NEXT_PUBLIC_APP_URL;
  const restore = () => {
    if (original === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = original;
  };

  it("uses the runtime NEXT_PUBLIC_APP_URL and trims trailing slashes", () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://app.vmgfashion.online/";
    try {
      assert.equal(
        resolveWebhookBaseUrl("https://fallback.example.com"),
        "https://app.vmgfashion.online",
      );
    } finally {
      restore();
    }
  });

  it("ignores non-https app URLs and falls back to the request origin", () => {
    process.env.NEXT_PUBLIC_APP_URL = "http://127.0.0.1:3000";
    try {
      assert.equal(
        resolveWebhookBaseUrl("https://app.vmgfashion.online"),
        "https://app.vmgfashion.online",
      );
    } finally {
      restore();
    }
  });

  it("returns null when no https origin is available", () => {
    process.env.NEXT_PUBLIC_APP_URL = "http://127.0.0.1:3000";
    try {
      assert.equal(resolveWebhookBaseUrl("http://localhost:3000"), null);
      assert.equal(resolveWebhookBaseUrl(), null);
    } finally {
      restore();
    }
  });
});
