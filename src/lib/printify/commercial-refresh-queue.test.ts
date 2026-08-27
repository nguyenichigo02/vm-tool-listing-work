import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMMERCIAL_REFRESH_JOB_OPTIONS,
  commercialRefreshJobId,
  shouldRequeueCommercialRefreshJob,
} from "./commercial-refresh-queue";

const payload = {
  storeId: "store-1",
  blueprintId: 706,
  printProviderId: 99,
};

test("commercial refresh jobs are scoped to the store and product template", () => {
  assert.equal(commercialRefreshJobId(payload), "printify-commercial-store-1-706-99");
  assert.notEqual(
    commercialRefreshJobId(payload),
    commercialRefreshJobId({ ...payload, storeId: "store-2" }),
  );
});

test("commercial refresh retries transient failures without immediately requeueing terminal jobs", () => {
  const nowMs = Date.UTC(2026, 7, 24, 2, 0, 0);

  assert.equal(COMMERCIAL_REFRESH_JOB_OPTIONS.attempts, 3);
  assert.deepEqual(COMMERCIAL_REFRESH_JOB_OPTIONS.backoff, {
    type: "exponential",
    delay: 30_000,
  });
  assert.deepEqual(COMMERCIAL_REFRESH_JOB_OPTIONS.removeOnComplete, { age: 300 });
  assert.deepEqual(COMMERCIAL_REFRESH_JOB_OPTIONS.removeOnFail, { age: 300 });
  assert.equal(shouldRequeueCommercialRefreshJob("failed", nowMs - 299_999, nowMs), false);
  assert.equal(shouldRequeueCommercialRefreshJob("completed", nowMs - 299_999, nowMs), false);
  assert.equal(shouldRequeueCommercialRefreshJob("failed", nowMs - 300_000, nowMs), true);
  assert.equal(shouldRequeueCommercialRefreshJob("completed", nowMs - 300_000, nowMs), true);
  assert.equal(shouldRequeueCommercialRefreshJob("completed", undefined, nowMs), false);
  assert.equal(shouldRequeueCommercialRefreshJob("waiting", nowMs - 300_000, nowMs), false);
  assert.equal(shouldRequeueCommercialRefreshJob("active", nowMs - 300_000, nowMs), false);
});
