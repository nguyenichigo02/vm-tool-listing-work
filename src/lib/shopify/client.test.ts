import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ShopifyApiError, ShopifyAuthError, ShopifyClient } from "./client";

describe("ShopifyClient GraphQL metadata", () => {
  it("keeps graphql compatible by returning only the data payload", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ data: { shop: { name: "ThreadsMuse" } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    try {
      const client = new ShopifyClient("example.myshopify.com", "secret-token");
      const data = await client.graphql<{ shop: { name: string } }>("query Test { shop { name } }");
      assert.deepEqual(data, { shop: { name: "ThreadsMuse" } });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns Shopify cost and throttle status", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: { shop: { name: "ThreadsMuse" } },
          extensions: {
            cost: {
              requestedQueryCost: 29,
              actualQueryCost: 29,
              throttleStatus: {
                maximumAvailable: 2000,
                currentlyAvailable: 1971,
                restoreRate: 100,
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    try {
      const client = new ShopifyClient("example.myshopify.com", "secret-token");
      const result = await client.graphqlWithMetadata<{ shop: { name: string } }>(
        "query Test { shop { name } }",
      );

      assert.equal(result.data.shop.name, "ThreadsMuse");
      assert.deepEqual(result.cost, {
        requestedQueryCost: 29,
        actualQueryCost: 29,
        throttleStatus: {
          maximumAvailable: 2000,
          currentlyAvailable: 1971,
          restoreRate: 100,
        },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("classifies a GraphQL THROTTLED body returned with HTTP 200", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          errors: [
            {
              message: "Throttled",
              extensions: { code: "THROTTLED" },
            },
          ],
          extensions: {
            cost: {
              requestedQueryCost: 29,
              actualQueryCost: null,
              throttleStatus: {
                maximumAvailable: 2000,
                currentlyAvailable: 4,
                restoreRate: 100,
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    try {
      const client = new ShopifyClient("example.myshopify.com", "secret-token");
      await assert.rejects(
        client.graphqlWithMetadata("query Test { shop { name } }"),
        (error: unknown) =>
          error instanceof ShopifyApiError &&
          error.code === "THROTTLED" &&
          error.cost?.throttleStatus.currentlyAvailable === 4,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves auth error classification for 401 and 403 responses", async () => {
    const originalFetch = globalThis.fetch;

    try {
      for (const status of [401, 403] as const) {
        globalThis.fetch = async () => new Response("denied", { status });
        const client = new ShopifyClient("example.myshopify.com", "secret-token");
        await assert.rejects(
          client.graphqlWithMetadata("query Test { shop { name } }"),
          (error: unknown) => error instanceof ShopifyAuthError && error.status === status,
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps non-2xx responses as ShopifyApiError without fabricated cost metadata", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("upstream unavailable", { status: 502 });

    try {
      const client = new ShopifyClient("example.myshopify.com", "secret-token");
      await assert.rejects(
        client.graphqlWithMetadata("query Test { shop { name } }"),
        (error: unknown) =>
          error instanceof ShopifyApiError &&
          error.message.includes("502") &&
          error.cost === undefined,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
