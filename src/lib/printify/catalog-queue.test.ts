import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CATALOG_REFRESH_JOB_OPTIONS,
  catalogRefreshJobId,
  shouldRequeueCatalogRefreshJob,
} from "./catalog-queue";

test("catalog refresh jobs are deduplicated by blueprint/provider snapshot", () => {
  assert.equal(
    catalogRefreshJobId({
      tenantId: "tenant-1",
      blueprintId: 706,
      printProviderId: 99,
      includeOutOfStock: true,
      preferredAccountId: "account-1",
    }),
    "printify-catalog-706-99-oos",
  );
});

test("catalog refresh retries transient failures without immediately requeueing terminal jobs", () => {
  const nowMs = Date.UTC(2026, 7, 24, 2, 0, 0);

  assert.equal(CATALOG_REFRESH_JOB_OPTIONS.attempts, 3);
  assert.deepEqual(CATALOG_REFRESH_JOB_OPTIONS.backoff, {
    type: "exponential",
    delay: 30_000,
  });
  assert.deepEqual(CATALOG_REFRESH_JOB_OPTIONS.removeOnComplete, { age: 300 });
  assert.deepEqual(CATALOG_REFRESH_JOB_OPTIONS.removeOnFail, { age: 300 });
  assert.equal(shouldRequeueCatalogRefreshJob("failed", nowMs - 299_999, nowMs), false);
  assert.equal(shouldRequeueCatalogRefreshJob("completed", nowMs - 299_999, nowMs), false);
  assert.equal(shouldRequeueCatalogRefreshJob("failed", nowMs - 300_000, nowMs), true);
  assert.equal(shouldRequeueCatalogRefreshJob("completed", nowMs - 300_000, nowMs), true);
  assert.equal(shouldRequeueCatalogRefreshJob("completed", undefined, nowMs), false);
  assert.equal(shouldRequeueCatalogRefreshJob("waiting", nowMs - 300_000, nowMs), false);
  assert.equal(shouldRequeueCatalogRefreshJob("active", nowMs - 300_000, nowMs), false);
});
