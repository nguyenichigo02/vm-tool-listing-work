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

test("catalog refresh retries transient failures and requeues terminal jobs", () => {
  assert.equal(CATALOG_REFRESH_JOB_OPTIONS.attempts, 3);
  assert.deepEqual(CATALOG_REFRESH_JOB_OPTIONS.backoff, {
    type: "exponential",
    delay: 30_000,
  });
  assert.equal(shouldRequeueCatalogRefreshJob("failed"), true);
  assert.equal(shouldRequeueCatalogRefreshJob("completed"), true);
  assert.equal(shouldRequeueCatalogRefreshJob("waiting"), false);
  assert.equal(shouldRequeueCatalogRefreshJob("active"), false);
});
