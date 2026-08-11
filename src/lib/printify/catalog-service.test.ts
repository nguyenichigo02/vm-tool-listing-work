import assert from "node:assert/strict";
import { test } from "node:test";
import { CatalogUnavailableError } from "./catalog-types";
import { getCatalogVariants, type CatalogServiceDependencies } from "./catalog-service";

const input = {
  tenantId: "tenant-1",
  blueprintId: 706,
  printProviderId: 99,
  preferredAccountId: "account-1",
};

function snapshot(fetchedAt: Date) {
  return { variants: [], fetchedAt, snapshotHash: "hash", freshness: "fresh" as const };
}

function deps(overrides: Partial<CatalogServiceDependencies>): CatalogServiceDependencies {
  return {
    readSnapshot: async () => null,
    enqueueRefresh: async () => undefined,
    refresh: async () => snapshot(new Date("2026-08-11T08:00:00.000Z")),
    now: () => new Date("2026-08-11T08:00:00.000Z"),
    ...overrides,
  };
}

test("fresh snapshot performs zero external work", async () => {
  let enqueued = 0;
  let refreshed = 0;
  const result = await getCatalogVariants(
    input,
    deps({
      readSnapshot: async () => snapshot(new Date("2026-08-11T07:00:00.000Z")),
      enqueueRefresh: async () => {
        enqueued += 1;
      },
      refresh: async () => {
        refreshed += 1;
        return snapshot(new Date());
      },
    }),
  );
  assert.equal(result.freshness, "fresh");
  assert.equal(enqueued, 0);
  assert.equal(refreshed, 0);
});

test("stale snapshot returns immediately and enqueues one refresh", async () => {
  let enqueued = 0;
  const result = await getCatalogVariants(
    input,
    deps({
      readSnapshot: async () => snapshot(new Date("2026-08-10T00:00:00.000Z")),
      enqueueRefresh: async (payload) => {
        enqueued += 1;
        assert.equal(payload.blueprintId, 706);
      },
    }),
  );
  assert.equal(result.freshness, "stale");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(enqueued, 1);
});

test("emergency snapshot is returned only after refresh fails", async () => {
  let refreshed = 0;
  const result = await getCatalogVariants(
    input,
    deps({
      readSnapshot: async () => snapshot(new Date("2026-07-01T00:00:00.000Z")),
      refresh: async () => {
        refreshed += 1;
        throw new CatalogUnavailableError(new Date("2026-08-11T09:00:00.000Z"));
      },
    }),
  );
  assert.equal(result.freshness, "emergency-stale");
  assert.equal(refreshed, 1);
});
