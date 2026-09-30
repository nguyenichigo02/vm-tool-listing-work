import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { registerOrderWebhooks, registerProductCreateWebhook } from "./registration";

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
