import assert from "node:assert/strict";
import { test } from "node:test";
import { type CatalogServiceDependencies, getCatalogVariants } from "./catalog-service";
import { CatalogUnavailableError } from "./catalog-types";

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

test("concurrent cache misses share one in-flight refresh", async () => {
  let refreshed = 0;
  let resolveRefresh: ((value: ReturnType<typeof snapshot>) => void) | undefined;
  const refreshResult = new Promise<ReturnType<typeof snapshot>>((resolve) => {
    resolveRefresh = resolve;
  });
  const dependencies = deps({
    refresh: async () => {
      refreshed += 1;
      return refreshResult;
    },
  });

  const first = getCatalogVariants(input, dependencies);
  const second = getCatalogVariants(input, dependencies);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshed, 1);
  resolveRefresh?.(snapshot(new Date("2026-08-11T08:00:00.000Z")));
  assert.deepEqual(await first, await second);
});

test("failed cache miss enqueues a deduplicated background refresh", async () => {
  let enqueued = 0;
  const unavailable = new CatalogUnavailableError(new Date("2026-08-11T09:00:00.000Z"));

  await assert.rejects(
    () =>
      getCatalogVariants(
        { ...input, blueprintId: 707 },
        deps({
          enqueueRefresh: async () => {
            enqueued += 1;
          },
          refresh: async () => {
            throw unavailable;
          },
        }),
      ),
    unavailable,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(enqueued, 1);
});
