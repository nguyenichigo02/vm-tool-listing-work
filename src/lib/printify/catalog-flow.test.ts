import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrintifyClient } from "./client";
import { PrintifyRateLimitError } from "./client";
import { CatalogUnavailableError } from "./catalog-types";
import { getCatalogVariants, type CatalogServiceDependencies } from "./catalog-service";
import { refreshCatalogSnapshot, type CatalogRefreshDependencies } from "./catalog-refresh";
import {
  ensureVariantCostCache,
  type VariantCatalogCommercialRow,
  type VariantCatalogDependencies,
} from "./variant-catalog";

const catalogVariant = {
  id: 1,
  title: "Black / S",
  options: { color: "Black", size: "S" },
  placeholders: [],
};

const catalogInput = {
  tenantId: "tenant-1",
  blueprintId: 706,
  printProviderId: 99,
  preferredAccountId: "account-1",
};

function snapshot(fetchedAt: Date) {
  return {
    variants: [catalogVariant],
    fetchedAt,
    snapshotHash: "hash",
  };
}

function commercialRow(shopId: string, costCents: number): VariantCatalogCommercialRow {
  return {
    printifyShopId: shopId,
    blueprintId: 706,
    printProviderId: 99,
    variantId: 1,
    sku: `${shopId}-sku`,
    costCents,
    isAvailable: true,
    fetchedAt: new Date("2026-08-11T07:30:00.000Z"),
  };
}

test("two stores share one global catalog read but keep distinct commercial rows", async () => {
  let catalogRefreshCalls = 0;
  let globalSnapshot = null as ReturnType<typeof snapshot> | null;
  const serviceDependencies: CatalogServiceDependencies = {
    readSnapshot: async () => globalSnapshot,
    enqueueRefresh: async () => undefined,
    refresh: async () => {
      catalogRefreshCalls += 1;
      globalSnapshot = snapshot(new Date("2026-08-11T08:00:00.000Z"));
      return { ...globalSnapshot, freshness: "fresh" as const };
    },
    now: () => new Date("2026-08-11T08:00:00.000Z"),
  };

  const storeARead = await getCatalogVariants(catalogInput, serviceDependencies);
  const storeBRead = await getCatalogVariants(catalogInput, serviceDependencies);

  assert.equal(catalogRefreshCalls, 1);
  assert.equal(storeARead.freshness, "fresh");
  assert.equal(storeBRead.freshness, "fresh");

  const rows = [commercialRow("shop-a", 500), commercialRow("shop-b", 700)];
  const commercialDependencies: VariantCatalogDependencies = {
    readCatalog: async () => storeARead,
    readCommercialRows: async ({ printifyShopId }) =>
      rows.filter((row) => row.printifyShopId === printifyShopId),
    replaceCommercialRows: async () => undefined,
    acquireCommercialLease: async () => ({
      key: "lock",
      token: "token",
      release: async () => undefined,
    }),
  };
  const client = {} as PrintifyClient;

  const [shopA, shopB] = await Promise.all([
    ensureVariantCostCache(
      { ...catalogInput, client, printifyShopId: "shop-a", externalShopId: 101 },
      commercialDependencies,
    ),
    ensureVariantCostCache(
      { ...catalogInput, client, printifyShopId: "shop-b", externalShopId: 202 },
      commercialDependencies,
    ),
  ]);

  assert.equal(shopA[0]?.costCents, 500);
  assert.equal(shopB[0]?.costCents, 700);
});

test("Catalog 429 tries one alternate account and preserves stale metadata", async () => {
  const calls: string[] = [];
  const payload = {
    ...catalogInput,
    includeOutOfStock: true as const,
  };
  const rateLimit = new PrintifyRateLimitError("rate limited", {
    status: 429,
    endpoint: "/catalog/blueprints/706/print_providers/99/variants.json",
    method: "GET",
    responseBody: "{}",
    retryAfterMs: 120_000,
    requestId: "request-1",
  });
  const dependencies: CatalogRefreshDependencies = {
    acquireLease: async () => ({ key: "lock", token: "token", release: async () => undefined }),
    listAccounts: async () => ["account-1", "account-2"],
    createClient: async ({ accountId }) => ({
      client: {
        getBlueprintVariants: async () => {
          calls.push(accountId);
          if (accountId === "account-1") throw rateLimit;
          return { variants: [catalogVariant] };
        },
      },
      close: () => undefined,
    }),
    reserveBudget: async () => ({ allowed: true, retryAt: null }),
    markAccountUsed: async () => undefined,
    readSnapshot: async () => null,
    replaceSnapshot: async ({ variants, sourceAccountId }) => ({
      variants,
      sourceAccountId,
      fetchedAt: new Date("2026-08-11T08:00:00.000Z"),
      snapshotHash: "hash",
    }),
  };

  const refreshed = await refreshCatalogSnapshot(payload, dependencies);
  assert.deepEqual(calls, ["account-1", "account-2"]);
  assert.equal(refreshed.variants.length, 1);

  const stale = snapshot(new Date("2026-07-01T00:00:00.000Z"));
  const staleServiceDependencies: CatalogServiceDependencies = {
    readSnapshot: async () => stale,
    enqueueRefresh: async () => undefined,
    refresh: async () => {
      throw new CatalogUnavailableError(new Date("2026-08-11T08:20:00.000Z"));
    },
    now: () => new Date("2026-08-11T08:00:00.000Z"),
  };
  const emergency = await getCatalogVariants(catalogInput, staleServiceDependencies);
  assert.equal(emergency.freshness, "emergency-stale");
  assert.equal(emergency.variants[0]?.id, 1);
});
