import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PrintifyRateLimitError } from "@/lib/printify/client";
import { PrintifyCooldownActiveError } from "@/lib/printify/request-gate";
import type { EnabledPrintifyVariantMatrixRow } from "@/lib/printify/product-matrix";
import type { ShopifyGraphqlCost } from "@/lib/shopify/client";
import { ShopifyApiError } from "@/lib/shopify/client";
import {
  buildTargetedVariantSearchQuery,
  computeTargetedSearchJitterMs,
  computeThrottleBackoffMs,
  extractExternalProductIds,
  fetchTargetedShopifyProductCandidates,
  isTargetedSearchDue,
  ShopifySyncTimeoutError,
  selectSentinelSku,
  selectShopifyProductCandidate,
  toShopifyProductGid,
  waitForPrintifyShopifySync,
  waitForShopifyProductSync,
} from "./shopify-sync";

const printifyRows: EnabledPrintifyVariantMatrixRow[] = [
  {
    printifyVariantId: 101,
    sku: "BLACK-S",
    title: "Black / S",
    colorName: "Black",
    colorHex: "#111",
    size: "S",
    priceCents: 3199,
  },
  {
    printifyVariantId: 102,
    sku: "BLACK-M",
    title: "Black / M",
    colorName: "Black",
    colorHex: "#111",
    size: "M",
    priceCents: 3299,
  },
];

describe("Printify cooldown during Shopify reconciliation", () => {
  const endpoint = "/shops/1/products/p1.json";
  const errors = [
    new PrintifyCooldownActiveError({
      retryAt: new Date(Date.now() + 60_000),
      merchantAccountId: "account-1",
      endpoint,
      method: "GET",
    }),
    new PrintifyRateLimitError("rate limited", {
      status: 429,
      endpoint,
      method: "GET",
      responseBody: "",
      retryAfterMs: 120_000,
      requestId: null,
    }),
  ];
  for (const error of errors) {
    it("preserves " + error.name + " for the worker retry scheduler", async () => {
      await assert.rejects(
        waitForPrintifyShopifySync({
          listingId: "listing-1",
          printifyRows,
          printifyShopId: 1,
          printifyProductId: "p1",
          printifyClient: {
            getProduct: async () => {
              throw error;
            },
          },
          shopifyClient: {
            graphql: async () => {
              throw new Error("unexpected Shopify call");
            },
            graphqlWithMetadata: async () => {
              throw new Error("unexpected Shopify call");
            },
          },
          syncWindowStartedAt: new Date().toISOString(),
          timeoutMs: 0,
          intervalMs: 0,
          singleAttempt: true,
        }),
        (caught) => caught === error,
      );
    });
  }
});

describe("targeted Shopify sync policy", () => {
  it("selects the first stable non-empty SKU", () => {
    const rows = [
      { sku: "", printifyVariantId: 1 },
      { sku: "APP-XS-WHITE", printifyVariantId: 2 },
      { sku: "APP-S-WHITE", printifyVariantId: 3 },
    ] as EnabledPrintifyVariantMatrixRow[];

    assert.equal(selectSentinelSku(rows), "APP-XS-WHITE");
  });

  it("builds an exact escaped SKU and sync-window query", () => {
    assert.equal(
      buildTargetedVariantSearchQuery("APP-XS-WHITE", "2026-08-27T08:15:40.185Z"),
      "sku:\"APP-XS-WHITE\" AND updated_at:>='2026-08-27T08:15:40.185Z'",
    );
    assert.equal(
      buildTargetedVariantSearchQuery('APP"XS\\WHITE', "2026-08-27T08:15:40.185Z"),
      'sku:"APP\\"XS\\\\WHITE" AND updated_at:>=\'2026-08-27T08:15:40.185Z\'',
    );
  });

  it("waits one minute between targeted searches with stable jitter", () => {
    const jitterMs = computeTargetedSearchJitterMs("listing-a");

    assert.ok(jitterMs >= 0 && jitterMs <= 10_000);
    assert.equal(computeTargetedSearchJitterMs("listing-a"), jitterMs);
    assert.equal(isTargetedSearchDue(59_999 + jitterMs, 0, null, jitterMs), false);
    assert.equal(isTargetedSearchDue(60_000 + jitterMs, 0, null, jitterMs), true);
    assert.equal(isTargetedSearchDue(119_999 + jitterMs, 0, 60_000 + jitterMs, jitterMs), false);
    assert.equal(isTargetedSearchDue(120_000 + jitterMs, 0, 60_000 + jitterMs, jitterMs), true);
  });

  it("computes bounded throttle backoff from available capacity", () => {
    const floorCost: ShopifyGraphqlCost = {
      requestedQueryCost: 29,
      actualQueryCost: null,
      throttleStatus: {
        maximumAvailable: 2000,
        currentlyAvailable: 4,
        restoreRate: 100,
      },
    };
    const ceilingCost: ShopifyGraphqlCost = {
      requestedQueryCost: 200,
      actualQueryCost: null,
      throttleStatus: {
        maximumAvailable: 2000,
        currentlyAvailable: 0,
        restoreRate: 1,
      },
    };

    assert.equal(computeThrottleBackoffMs(floorCost), 15_000);
    assert.equal(computeThrottleBackoffMs(ceilingCost), 120_000);
    assert.equal(computeThrottleBackoffMs(null), 0);
  });

  it("uses one page and an exact SKU/time filter for targeted discovery", async () => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    const queries: string[] = [];
    const client = {
      graphqlWithMetadata: async <T>(query: string, variables?: Record<string, unknown>) => {
        queries.push(query);
        calls.push(variables);
        return {
          data: {
            products: {
              nodes: [
                {
                  id: "gid://shopify/Product/1",
                  title: "Example T-shirt",
                  handle: "example-t-shirt",
                  createdAt: "2026-08-27T08:44:51Z",
                  updatedAt: "2026-08-27T08:44:56Z",
                },
              ],
            },
          },
          cost: null,
        } as { data: T; cost: null };
      },
    };

    const result = await fetchTargetedShopifyProductCandidates({
      client,
      sentinelSku: "APP-XS-WHITE",
      syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
    });

    assert.equal(result.products.length, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      first: 3,
      query: "sku:\"APP-XS-WHITE\" AND updated_at:>='2026-08-27T08:15:40.185Z'",
    });
    assert.match(
      queries[0],
      /products\(first: \$first, query: \$query, sortKey: UPDATED_AT, reverse: true\)/,
    );
  });

  it("caps targeted discovery at three ranked product IDs", async () => {
    const nodes = Array.from({ length: 4 }, (_, index) => ({
      id: `gid://shopify/Product/${index + 1}`,
      title: index === 2 ? "Target listing" : "Other listing",
      updatedAt: `2026-08-27T08:4${index}:00Z`,
    }));
    const client = {
      graphqlWithMetadata: async <T>() =>
        ({
          data: {
            products: {
              nodes,
            },
          },
          cost: null,
        }) as { data: T; cost: null },
    };

    const result = await fetchTargetedShopifyProductCandidates({
      client,
      sentinelSku: "APP-XS-WHITE",
      syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
      listingTitle: "Target listing",
    });

    assert.deepEqual(
      result.products.map((product) => product.id),
      ["gid://shopify/Product/3", "gid://shopify/Product/2", "gid://shopify/Product/1"],
    );
  });

  it("propagates a structured Shopify throttle error", async () => {
    const cost: ShopifyGraphqlCost = {
      requestedQueryCost: 29,
      actualQueryCost: null,
      throttleStatus: {
        maximumAvailable: 2000,
        currentlyAvailable: 4,
        restoreRate: 100,
      },
    };
    const client = {
      graphqlWithMetadata: async () => {
        throw new ShopifyApiError("Throttled", "THROTTLED", cost);
      },
    };

    await assert.rejects(
      fetchTargetedShopifyProductCandidates({
        client,
        sentinelSku: "APP-XS-WHITE",
        syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
      }),
      (error: unknown) =>
        error instanceof ShopifyApiError && error.code === "THROTTLED" && error.cost === cost,
    );
  });
});

describe("selectShopifyProductCandidate", () => {
  it("matches one Shopify product by exact SKU set", () => {
    const match = selectShopifyProductCandidate(printifyRows, [
      {
        id: "gid://shopify/ProductVariant/1",
        sku: "BLACK-S",
        selectedOptions: [
          { name: "Color", value: "Black" },
          { name: "Size", value: "S" },
        ],
        product: {
          id: "gid://shopify/Product/10",
          title: "Product",
          updatedAt: "2026-07-07T00:00:00Z",
        },
      },
      {
        id: "gid://shopify/ProductVariant/2",
        sku: "BLACK-M",
        selectedOptions: [
          { name: "Color", value: "Black" },
          { name: "Size", value: "M" },
        ],
        product: {
          id: "gid://shopify/Product/10",
          title: "Product",
          updatedAt: "2026-07-07T00:00:00Z",
        },
      },
    ]);

    assert.equal(match?.shopifyProductId, "gid://shopify/Product/10");
    assert.deepEqual(
      match?.variantsBySku.get("BLACK-S")?.shopifyVariantId,
      "gid://shopify/ProductVariant/1",
    );
  });

  it("rejects partial or extra SKU sets", () => {
    assert.equal(
      selectShopifyProductCandidate(printifyRows, [
        {
          id: "gid://shopify/ProductVariant/1",
          sku: "BLACK-S",
          selectedOptions: [],
          product: {
            id: "gid://shopify/Product/10",
            title: "Product",
            updatedAt: "2026-07-07T00:00:00Z",
          },
        },
      ]),
      null,
    );

    assert.equal(
      selectShopifyProductCandidate(printifyRows, [
        {
          id: "gid://shopify/ProductVariant/1",
          sku: "BLACK-S",
          selectedOptions: [],
          product: {
            id: "gid://shopify/Product/10",
            title: "Product",
            updatedAt: "2026-07-07T00:00:00Z",
          },
        },
        {
          id: "gid://shopify/ProductVariant/2",
          sku: "BLACK-M",
          selectedOptions: [],
          product: {
            id: "gid://shopify/Product/10",
            title: "Product",
            updatedAt: "2026-07-07T00:00:00Z",
          },
        },
        {
          id: "gid://shopify/ProductVariant/3",
          sku: "EXTRA",
          selectedOptions: [],
          product: {
            id: "gid://shopify/Product/10",
            title: "Product",
            updatedAt: "2026-07-07T00:00:00Z",
          },
        },
      ]),
      null,
    );
  });

  it("rejects duplicate or empty SKU sets", () => {
    assert.equal(
      selectShopifyProductCandidate(
        [...printifyRows, { ...printifyRows[0] }],
        [
          {
            id: "gid://shopify/ProductVariant/1",
            sku: "BLACK-S",
            selectedOptions: [],
            product: {
              id: "gid://shopify/Product/10",
              title: "Product",
              updatedAt: "2026-07-07T00:00:00Z",
            },
          },
          {
            id: "gid://shopify/ProductVariant/2",
            sku: "BLACK-M",
            selectedOptions: [],
            product: {
              id: "gid://shopify/Product/10",
              title: "Product",
              updatedAt: "2026-07-07T00:00:00Z",
            },
          },
        ],
      ),
      null,
    );

    assert.equal(
      selectShopifyProductCandidate(printifyRows, [
        {
          id: "gid://shopify/ProductVariant/1",
          sku: "BLACK-S",
          selectedOptions: [],
          product: {
            id: "gid://shopify/Product/10",
            title: "Product",
            updatedAt: "2026-07-07T00:00:00Z",
          },
        },
        {
          id: "gid://shopify/ProductVariant/2",
          sku: "BLACK-S",
          selectedOptions: [],
          product: {
            id: "gid://shopify/Product/10",
            title: "Product",
            updatedAt: "2026-07-07T00:00:00Z",
          },
        },
        {
          id: "gid://shopify/ProductVariant/3",
          sku: "BLACK-M",
          selectedOptions: [],
          product: {
            id: "gid://shopify/Product/10",
            title: "Product",
            updatedAt: "2026-07-07T00:00:00Z",
          },
        },
      ]),
      null,
    );
  });
});

describe("waitForShopifyProductSync", () => {
  it("polls until a matching product appears", async () => {
    let calls = 0;
    const result = await waitForShopifyProductSync({
      printifyRows,
      updatedAfterIso: "2026-07-07T00:00:00Z",
      timeoutMs: 100,
      intervalMs: 1,
      now: () => calls,
      sleep: async () => {
        calls += 10;
      },
      fetchCandidates: async () => {
        calls += 1;
        return calls < 2
          ? []
          : [
              {
                id: "gid://shopify/ProductVariant/1",
                sku: "BLACK-S",
                selectedOptions: [],
                product: {
                  id: "gid://shopify/Product/10",
                  title: "Product",
                  updatedAt: "2026-07-07T00:00:01Z",
                },
              },
              {
                id: "gid://shopify/ProductVariant/2",
                sku: "BLACK-M",
                selectedOptions: [],
                product: {
                  id: "gid://shopify/Product/10",
                  title: "Product",
                  updatedAt: "2026-07-07T00:00:01Z",
                },
              },
            ];
      },
    });

    assert.equal(result.shopifyProductId, "gid://shopify/Product/10");
  });

  it("throws a timeout when no matching product appears", async () => {
    let currentTime = 0;
    await assert.rejects(
      waitForShopifyProductSync({
        printifyRows,
        updatedAfterIso: "2026-07-07T00:00:00Z",
        timeoutMs: 5,
        intervalMs: 2,
        now: () => currentTime,
        sleep: async (ms) => {
          currentTime += ms;
        },
        fetchCandidates: async () => [],
      }),
      ShopifySyncTimeoutError,
    );
  });
});

describe("Printify external Shopify sync", () => {
  it("keeps ten-minute fallback discovery bounded and filtered", async () => {
    let nowMs = 0;
    const graphqlVariables: Array<Record<string, unknown> | undefined> = [];
    const printifyClient = {
      getProduct: async () => ({ external: null, variants: [] }) as any,
    };
    const shopifyClient = {
      graphql: async <T>(_query: string, variables?: Record<string, unknown>) => {
        graphqlVariables.push(variables);
        return {
          productVariants: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        } as T;
      },
      graphqlWithMetadata: async <T>(_query: string, variables?: Record<string, unknown>) => {
        graphqlVariables.push(variables);
        return {
          data: {
            products: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
          cost: null,
        } as { data: T; cost: null };
      },
    };

    await assert.rejects(
      waitForPrintifyShopifySync({
        listingId: "listing-budget",
        printifyRows: [
          {
            printifyVariantId: 1,
            sku: "APP-XS-WHITE",
            colorName: "White",
            size: "XS",
          },
        ] as EnabledPrintifyVariantMatrixRow[],
        printifyShopId: 19_831_287,
        printifyProductId: "printify-1",
        printifyClient,
        shopifyClient,
        syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
        timeoutMs: 600_000,
        intervalMs: 5_000,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
      }),
      ShopifySyncTimeoutError,
    );

    assert.ok(graphqlVariables.length <= 10);
    assert.ok(graphqlVariables.every((value) => value?.first === 3));
    assert.ok(
      graphqlVariables.every((value) => typeof value?.query === "string" && value.query.length > 0),
    );
  });

  it("returns from a complete Printify external product without targeted search", async () => {
    const graphqlCalls: Array<Record<string, unknown> | undefined> = [];
    const result = await waitForPrintifyShopifySync({
      listingId: "listing-external",
      printifyRows,
      printifyShopId: 1,
      printifyProductId: "printify-product",
      printifyClient: {
        getProduct: async () => ({ external: [{ id: "10" }], variants: [] }) as any,
      },
      shopifyClient: {
        graphql: async <T>(_query: string, variables?: Record<string, unknown>) => {
          graphqlCalls.push(variables);
          return {
            product: {
              id: "gid://shopify/Product/10",
              title: "Product",
              updatedAt: "2026-08-27T08:15:45Z",
              variants: {
                nodes: printifyRows.map((row, index) => ({
                  id: `gid://shopify/ProductVariant/${index + 1}`,
                  sku: row.sku,
                  selectedOptions: [],
                })),
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          } as T;
        },
        graphqlWithMetadata: async <T>() =>
          ({
            data: {
              products: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
            cost: null,
          }) as { data: T; cost: null },
      },
      syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
      timeoutMs: 60_000,
      intervalMs: 5_000,
      now: () => 0,
      sleep: async () => {},
    });

    assert.equal(result.shopifyProductId, "gid://shopify/Product/10");
    assert.deepEqual(graphqlCalls, [{ id: "gid://shopify/Product/10", first: 100, after: null }]);
  });

  it("revalidates an unchanged incomplete external ID no more often than 15 seconds", async () => {
    let nowMs = 0;
    const validationTimes: number[] = [];
    const foundProducts: string[] = [];

    await assert.rejects(
      waitForPrintifyShopifySync({
        listingId: "listing-incomplete",
        printifyRows,
        printifyShopId: 1,
        printifyProductId: "printify-product",
        printifyClient: {
          getProduct: async () => ({ external: [{ id: "10" }], variants: [] }) as any,
        },
        shopifyClient: {
          graphql: async <T>(_query: string, variables?: Record<string, unknown>) => {
            if (variables?.id) validationTimes.push(nowMs);
            return {
              product: {
                id: "gid://shopify/Product/10",
                title: "Product",
                updatedAt: "2026-08-27T08:15:45Z",
                variants: {
                  nodes: [
                    {
                      id: "gid://shopify/ProductVariant/1",
                      sku: "BLACK-S",
                      selectedOptions: [],
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            } as T;
          },
          graphqlWithMetadata: async <T>() =>
            ({
              data: {
                products: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
              cost: null,
            }) as { data: T; cost: null },
        },
        syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
        timeoutMs: 45_000,
        intervalMs: 5_000,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
        onShopifyProductFound: async ({ shopifyProductId }) => {
          foundProducts.push(shopifyProductId);
        },
      }),
      ShopifySyncTimeoutError,
    );

    assert.deepEqual(foundProducts, []);
    assert.ok(validationTimes.length >= 2);
    for (let index = 1; index < validationTimes.length; index += 1) {
      assert.ok(validationTimes[index] - validationTimes[index - 1] >= 15_000);
    }
  });

  it("validates a changed external ID immediately", async () => {
    let nowMs = 0;
    let printifyPolls = 0;
    const validatedIds: string[] = [];
    const externalIdLogs: string[][] = [];

    await assert.rejects(
      waitForPrintifyShopifySync({
        listingId: "listing-changed-external",
        printifyRows,
        printifyShopId: 1,
        printifyProductId: "printify-product",
        printifyClient: {
          getProduct: async () => {
            printifyPolls += 1;
            return {
              external: [{ id: printifyPolls === 1 ? "10" : "11" }],
              variants: [],
            } as any;
          },
        },
        shopifyClient: {
          graphql: async <T>(_query: string, variables?: Record<string, unknown>) => {
            if (variables?.id) validatedIds.push(String(variables.id));
            return {
              product: null,
            } as T;
          },
          graphqlWithMetadata: async <T>() =>
            ({
              data: {
                products: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
              cost: null,
            }) as { data: T; cost: null },
        },
        syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
        timeoutMs: 20_000,
        intervalMs: 5_000,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
        log: (message, data) => {
          if (message.includes("external IDs changed")) {
            externalIdLogs.push((data?.externalIds as string[]) ?? []);
          }
        },
      }),
      ShopifySyncTimeoutError,
    );

    assert.deepEqual(validatedIds.slice(0, 2), [
      "gid://shopify/Product/10",
      "gid://shopify/Product/11",
    ]);
    assert.deepEqual(externalIdLogs, [["10"], ["11"]]);
  });

  it("checks a persisted Shopify product before targeted discovery", async () => {
    let targetedSearches = 0;
    const result = await waitForPrintifyShopifySync({
      listingId: "listing-persisted",
      printifyRows,
      printifyShopId: 1,
      printifyProductId: "printify-product",
      existingShopifyProductId: "gid://shopify/Product/99",
      printifyClient: {
        getProduct: async () => ({ external: [], variants: [] }) as any,
      },
      shopifyClient: {
        graphql: async <T>(_query: string, variables?: Record<string, unknown>) =>
          ({
            product: variables?.id
              ? {
                  id: "gid://shopify/Product/99",
                  title: "Product",
                  updatedAt: "2026-08-27T08:15:45Z",
                  variants: {
                    nodes: printifyRows.map((row, index) => ({
                      id: `gid://shopify/ProductVariant/${index + 1}`,
                      sku: row.sku,
                      selectedOptions: [],
                    })),
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                }
              : null,
          }) as T,
        graphqlWithMetadata: async <T>() => {
          targetedSearches += 1;
          return {
            data: {
              products: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
            cost: null,
          } as { data: T; cost: null };
        },
      },
      syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
      timeoutMs: 60_000,
      intervalMs: 5_000,
      now: () => 0,
      sleep: async () => {},
    });

    assert.equal(result.shopifyProductId, "gid://shopify/Product/99");
    assert.equal(targetedSearches, 0);
  });

  it("requires complete exact SKU matching for targeted candidates", async () => {
    let nowMs = 0;
    let targetedSearches = 0;
    const result = await waitForPrintifyShopifySync({
      listingId: "listing-targeted-match",
      printifyRows,
      printifyShopId: 1,
      printifyProductId: "printify-product",
      printifyClient: {
        getProduct: async () => ({ external: [], variants: [] }) as any,
      },
      shopifyClient: {
        graphql: async <T>(_query: string, variables?: Record<string, unknown>) => {
          assert.ok(variables?.id);
          return {
            product: {
              id: "gid://shopify/Product/42",
              title: "Product",
              updatedAt: "2026-08-27T08:15:45Z",
              variants: {
                nodes: printifyRows.map((row, index) => ({
                  id: `gid://shopify/ProductVariant/${index + 10}`,
                  sku: row.sku,
                  selectedOptions: [],
                })),
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          } as T;
        },
        graphqlWithMetadata: async <T>() => {
          targetedSearches += 1;
          return {
            data: {
              products: {
                nodes: [
                  {
                    id: "gid://shopify/Product/42",
                    title: "Product",
                    updatedAt: "2026-08-27T08:15:45Z",
                  },
                ],
              },
            },
            cost: null,
          } as { data: T; cost: null };
        },
      },
      syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
      timeoutMs: 180_000,
      intervalMs: 5_000,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });

    assert.equal(result.shopifyProductId, "gid://shopify/Product/42");
    assert.equal(targetedSearches, 1);
  });

  it("does not choose between multiple exact targeted candidates", async () => {
    let nowMs = 0;
    const foundProducts: string[] = [];

    await assert.rejects(
      waitForPrintifyShopifySync({
        listingId: "listing-targeted-ambiguous",
        printifyRows,
        printifyShopId: 1,
        printifyProductId: "printify-product",
        printifyClient: {
          getProduct: async () => ({ external: [], variants: [] }) as any,
        },
        shopifyClient: {
          graphql: async <T>(_query: string, variables?: Record<string, unknown>) =>
            ({
              product: {
                id: String(variables?.id),
                title: "Product",
                updatedAt: "2026-08-27T08:15:45Z",
                variants: {
                  nodes: printifyRows.map((row, index) => ({
                    id: `${String(variables?.id)}-variant-${index}`,
                    sku: row.sku,
                    selectedOptions: [],
                  })),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            }) as T,
          graphqlWithMetadata: async <T>() =>
            ({
              data: {
                products: {
                  nodes: [
                    {
                      id: "gid://shopify/Product/42",
                      title: "Product",
                      updatedAt: "2026-08-27T08:15:45Z",
                    },
                    {
                      id: "gid://shopify/Product/43",
                      title: "Product",
                      updatedAt: "2026-08-27T08:15:44Z",
                    },
                  ],
                },
              },
              cost: null,
            }) as { data: T; cost: null },
        },
        syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
        timeoutMs: 180_000,
        intervalMs: 5_000,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
        onShopifyProductFound: async ({ shopifyProductId }) => {
          foundProducts.push(shopifyProductId);
        },
      }),
      ShopifySyncTimeoutError,
    );

    assert.deepEqual(foundProducts, []);
  });

  it("reports bounded Shopify discovery counters in poll snapshots", async () => {
    let nowMs = 0;
    const snapshots: Array<Record<string, unknown>> = [];

    await assert.rejects(
      waitForPrintifyShopifySync({
        listingId: "listing-progress",
        printifyRows,
        printifyShopId: 1,
        printifyProductId: "printify-product",
        printifyClient: {
          getProduct: async () => ({ external: [], variants: [] }) as any,
        },
        shopifyClient: {
          graphql: async <T>() => ({ product: null }) as T,
          graphqlWithMetadata: async <T>() =>
            ({
              data: {
                products: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
              cost: null,
            }) as { data: T; cost: null },
        },
        syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
        timeoutMs: 20_000,
        intervalMs: 1_000,
        targetedSearchIntervalMs: 1_000,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
        onPoll: async (snapshot) => {
          snapshots.push(snapshot as unknown as Record<string, unknown>);
        },
      }),
      ShopifySyncTimeoutError,
    );

    const targetedSnapshot = snapshots.find(
      (snapshot) => snapshot.shopifyDiscoveryMode === "targeted_sku",
    );
    assert.ok(targetedSnapshot);
    assert.equal(typeof targetedSnapshot.shopifyRequestCount, "number");
    assert.equal(typeof targetedSnapshot.targetedSearchCount, "number");
    assert.equal(typeof targetedSnapshot.externalValidationCount, "number");
    assert.equal(typeof targetedSnapshot.nextTargetedSearchAt, "string");
  });

  it("continues Printify polling while targeted search is throttled", async () => {
    let nowMs = 0;
    let printifyPolls = 0;
    const targetedTimes: number[] = [];
    const throttleLogs: Array<Record<string, unknown>> = [];
    const throttleCost: ShopifyGraphqlCost = {
      requestedQueryCost: 200,
      actualQueryCost: null,
      throttleStatus: {
        maximumAvailable: 2000,
        currentlyAvailable: 0,
        restoreRate: 1,
      },
    };

    await assert.rejects(
      waitForPrintifyShopifySync({
        listingId: "listing-throttled",
        printifyRows,
        printifyShopId: 1,
        printifyProductId: "printify-product",
        printifyClient: {
          getProduct: async () => {
            printifyPolls += 1;
            return { external: [], variants: [] } as any;
          },
        },
        shopifyClient: {
          graphql: async <T>() => ({ product: null }) as T,
          graphqlWithMetadata: async <T>() => {
            targetedTimes.push(nowMs);
            if (targetedTimes.length === 1) {
              throw new ShopifyApiError("Throttled", "THROTTLED", throttleCost);
            }
            return {
              data: {
                products: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
              cost: null,
            } as { data: T; cost: null };
          },
        },
        syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
        timeoutMs: 150_000,
        intervalMs: 1_000,
        targetedSearchIntervalMs: 1_000,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
        log: (_message, data) => {
          if (data?.throttleBackoffMs) throttleLogs.push(data);
        },
      }),
      ShopifySyncTimeoutError,
    );

    assert.ok(targetedTimes.length >= 2);
    assert.ok(targetedTimes[1] - targetedTimes[0] >= 120_000);
    assert.ok(printifyPolls > targetedTimes.length);
    assert.equal(throttleLogs[0]?.currentlyAvailable, 0);
    assert.equal(throttleLogs[0]?.restoreRate, 1);
    assert.equal(throttleLogs[0]?.throttleBackoffMs, 120_000);
  });

  it("normalizes Printify external product references", () => {
    assert.deepEqual(
      extractExternalProductIds({ external: { id: "123", handle: "/products/a" } }),
      ["123"],
    );
    assert.deepEqual(
      extractExternalProductIds({
        external: [
          { id: "123", handle: "/products/a" },
          { id: "456", handle: "/products/b" },
        ],
      }),
      ["123", "456"],
    );
    assert.equal(toShopifyProductGid("123"), "gid://shopify/Product/123");
    assert.equal(toShopifyProductGid("gid://shopify/Product/123"), "gid://shopify/Product/123");
  });

  it("runs one reconciliation check without sleeping and includes targeted SKU fallback", async () => {
    let printifyChecks = 0;
    let targetedChecks = 0;
    let sleeps = 0;

    await assert.rejects(
      waitForPrintifyShopifySync({
        listingId: "listing-single-reconcile",
        printifyRows,
        printifyShopId: 1,
        printifyProductId: "printify-product",
        syncWindowStartedAt: "2026-07-07T00:00:00Z",
        timeoutMs: 0,
        intervalMs: 0,
        targetedSearchIntervalMs: 0,
        singleAttempt: true,
        sleep: async () => {
          sleeps += 1;
        },
        printifyClient: {
          getProduct: async () => {
            printifyChecks += 1;
            return { id: "printify-product", external: [] } as any;
          },
        },
        shopifyClient: {
          graphql: async () => ({ product: null }) as any,
          graphqlWithMetadata: async <T>() => {
            targetedChecks += 1;
            return {
              data: { products: { nodes: [] } } as T,
              cost: null,
            };
          },
        },
      }),
      ShopifySyncTimeoutError,
    );

    assert.equal(printifyChecks, 1);
    assert.equal(targetedChecks, 1);
    assert.equal(sleeps, 0);
  });

  it("polls Printify external before falling back to Shopify search", async () => {
    let now = 0;
    let productPolls = 0;
    const foundProducts: Array<{ shopifyProductId: string; source: string }> = [];
    const result = await waitForPrintifyShopifySync({
      listingId: "listing-external-fallback",
      printifyRows,
      printifyShopId: 1,
      printifyProductId: "printify-product",
      syncWindowStartedAt: "2026-07-07T00:00:00Z",
      timeoutMs: 100,
      intervalMs: 5,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      printifyClient: {
        getProduct: async () => {
          productPolls += 1;
          return productPolls === 1
            ? ({ id: "printify-product", external: [] } as any)
            : ({ id: "printify-product", external: [{ id: "10" }] } as any);
        },
      },
      shopifyClient: {
        graphql: async (_query: string, variables?: Record<string, unknown>) => {
          if (!variables?.id) {
            return {
              productVariants: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            } as any;
          }
          assert.equal(variables?.id, "gid://shopify/Product/10");
          return {
            product: {
              id: "gid://shopify/Product/10",
              title: "Product",
              updatedAt: "2026-07-07T00:00:05Z",
              variants: {
                nodes: [
                  { id: "gid://shopify/ProductVariant/1", sku: "BLACK-S", selectedOptions: [] },
                  { id: "gid://shopify/ProductVariant/2", sku: "BLACK-M", selectedOptions: [] },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          } as any;
        },
        graphqlWithMetadata: async <T>() =>
          ({
            data: {
              products: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
            cost: null,
          }) as { data: T; cost: null },
      },
      onShopifyProductFound: async (product) => {
        foundProducts.push(product);
      },
    });

    assert.equal(result.shopifyProductId, "gid://shopify/Product/10");
    assert.equal(productPolls, 2);
    assert.deepEqual(foundProducts, [
      { shopifyProductId: "gid://shopify/Product/10", source: "printify_external" },
    ]);
  });

  it("notifies product found only after full SKU sync", async () => {
    let now = 0;
    let productPolls = 0;
    let shopifyProductFetches = 0;
    const foundProducts: Array<{ shopifyProductId: string; source: string }> = [];
    const foundAtFetchCounts: number[] = [];

    const result = await waitForPrintifyShopifySync({
      listingId: "listing-incomplete-notification",
      printifyRows,
      printifyShopId: 1,
      printifyProductId: "printify-product",
      syncWindowStartedAt: "2026-07-07T00:00:00Z",
      timeoutMs: 100,
      intervalMs: 5,
      externalValidationIntervalMs: 5,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      printifyClient: {
        getProduct: async () => {
          productPolls += 1;
          return { id: "printify-product", external: [{ id: "10" }] } as any;
        },
      },
      shopifyClient: {
        graphql: async (_query: string, variables?: Record<string, unknown>) => {
          if (!variables?.id) {
            return {
              productVariants: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            } as any;
          }
          shopifyProductFetches += 1;
          return {
            product: {
              id: "gid://shopify/Product/10",
              title: "Product",
              updatedAt: "2026-07-07T00:00:05Z",
              variants: {
                nodes:
                  shopifyProductFetches < 3
                    ? [
                        {
                          id: "gid://shopify/ProductVariant/1",
                          sku: "BLACK-S",
                          selectedOptions: [],
                        },
                      ]
                    : [
                        {
                          id: "gid://shopify/ProductVariant/1",
                          sku: "BLACK-S",
                          selectedOptions: [],
                        },
                        {
                          id: "gid://shopify/ProductVariant/2",
                          sku: "BLACK-M",
                          selectedOptions: [],
                        },
                      ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          } as any;
        },
        graphqlWithMetadata: async <T>() =>
          ({
            data: {
              products: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
            cost: null,
          }) as { data: T; cost: null },
      },
      onShopifyProductFound: async (product) => {
        foundProducts.push(product);
        foundAtFetchCounts.push(shopifyProductFetches);
      },
    });

    assert.equal(result.shopifyProductId, "gid://shopify/Product/10");
    assert.equal(productPolls, 3);
    assert.deepEqual(foundProducts, [
      { shopifyProductId: "gid://shopify/Product/10", source: "printify_external" },
    ]);
    assert.deepEqual(foundAtFetchCounts, [3]);
  });
});

describe("strict discovery before manual Printify republish", () => {
  function input() {
    return {
      listingId: "manual-retry",
      printifyRows,
      printifyShopId: 1,
      printifyProductId: "existing",
      syncWindowStartedAt: new Date(0).toISOString(),
      timeoutMs: 0,
      intervalMs: 0,
      singleAttempt: true,
      strictDiscovery: true,
      printifyClient: { getProduct: async () => ({ id: "existing", external: [] }) as any },
      shopifyClient: {
        graphql: async <T>() => ({ product: null }) as T,
        graphqlWithMetadata: async <T>() => ({
          data: { products: { nodes: [] } } as T,
          cost: null,
        }),
      },
    };
  }
  it("propagates a failed Printify read instead of authorizing republish", async () => {
    const args = input();
    args.printifyClient.getProduct = async () => {
      throw new Error("Printify unavailable");
    };
    await assert.rejects(waitForPrintifyShopifySync(args), /Printify unavailable/);
  });
  it("propagates a failed Shopify search instead of returning ordinary sync timeout", async () => {
    const args = input();
    args.shopifyClient.graphqlWithMetadata = async () => {
      throw new Error("search unavailable");
    };
    await assert.rejects(waitForPrintifyShopifySync(args), /search unavailable/);
  });
  it("always executes a single check even if the clock advances beyond timeout zero", async () => {
    const args = input();
    let clock = 0;
    let reads = 0;
    args.printifyClient.getProduct = async () => {
      reads++;
      return { id: "existing", external: [] } as any;
    };
    await assert.rejects(
      waitForPrintifyShopifySync({ ...args, now: () => ++clock }),
      ShopifySyncTimeoutError,
    );
    assert.equal(reads, 1);
  });
});
