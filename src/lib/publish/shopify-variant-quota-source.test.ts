import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateStoreVariantQuota,
  fetchShopifyVariantCreations,
  fetchShopifyVariantTotal,
  loadStoreVariantReservations,
} from "./shopify-variant-quota-source";
import { VARIANT_QUOTA_SCHEDULED_REASON } from "./shopify-variant-quota";

describe("fetchShopifyVariantTotal", () => {
  it("requests an uncapped exact count", async () => {
    const queries: string[] = [];
    const total = await fetchShopifyVariantTotal({
      graphql: async (query: string) => {
        queries.push(query);
        return { productVariantsCount: { count: 54_779, precision: "EXACT" } } as never;
      },
    });
    assert.equal(total, 54_779);
    assert.match(queries[0], /productVariantsCount\(limit: null\)/);
  });
});

describe("fetchShopifyVariantCreations", () => {
  it("paginates products created since the lookback and maps variant counts", async () => {
    const pages = [
      {
        products: {
          pageInfo: { hasNextPage: true, endCursor: "c1" },
          nodes: [{ createdAt: "2026-09-29T12:41:01Z", variantsCount: { count: 60 } }],
        },
      },
      {
        products: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ createdAt: "2026-09-29T13:56:57Z", variantsCount: { count: 32 } }],
        },
      },
    ];
    const variables: unknown[] = [];
    const events = await fetchShopifyVariantCreations(
      {
        graphql: async (_query: string, vars?: Record<string, unknown>) => {
          variables.push(vars);
          return pages.shift() as never;
        },
      },
      new Date("2026-09-28T16:00:00Z"),
    );
    assert.deepEqual(
      events.map((event) => [event.at.toISOString(), event.variants]),
      [
        ["2026-09-29T12:41:01.000Z", 60],
        ["2026-09-29T13:56:57.000Z", 32],
      ],
    );
    assert.deepEqual(variables[1], {
      after: "c1",
      query: "created_at:>='2026-09-28T16:00:00.000Z'",
    });
  });
});

describe("loadStoreVariantReservations", () => {
  it("splits scheduled reservations from in-flight attempts", async () => {
    const scheduledAt = new Date("2026-09-30T12:51:00Z");
    const result = await loadStoreVariantReservations(
      {
        publishJob: {
          findMany: async () => [
            {
              reasonCode: VARIANT_QUOTA_SCHEDULED_REASON,
              nextRetryAt: scheduledAt,
              progressData: { selectedVariantCount: 56 },
            },
            { reasonCode: null, nextRetryAt: null, progressData: { selectedVariantCount: 42 } },
            { reasonCode: null, nextRetryAt: null, progressData: null },
          ],
        },
      } as never,
      "store-1",
    );
    assert.equal(result.inFlightVariants, 42);
    assert.deepEqual(result.scheduled, [{ at: scheduledAt, variants: 56 }]);
  });
});

describe("evaluateStoreVariantQuota", () => {
  it("returns an unrestricted NOW view when the store is under the threshold", async () => {
    const view = await evaluateStoreVariantQuota({
      db: { publishJob: { findMany: async () => [] } } as never,
      storeId: "store-1",
      needed: 552,
      now: new Date("2026-09-29T17:00:00Z"),
      snapshot: { applies: false, checkFailed: false, totalVariants: 12_000, creations: [] },
    });
    assert.equal(view.applies, false);
    assert.equal(view.decision, "NOW");
  });

  it("schedules when the store is over the threshold and the window is exhausted", async () => {
    const view = await evaluateStoreVariantQuota({
      db: { publishJob: { findMany: async () => [] } } as never,
      storeId: "store-1",
      needed: 552,
      now: new Date("2026-09-29T17:00:00Z"),
      snapshot: {
        applies: true,
        checkFailed: false,
        totalVariants: 54_779,
        creations: [{ at: new Date("2026-09-29T12:41:01Z"), variants: 2_619 }],
      },
    });
    assert.equal(view.decision, "SCHEDULE");
    assert.equal(view.scheduledFor, "2026-09-30T12:51:01.000Z");
  });
});
