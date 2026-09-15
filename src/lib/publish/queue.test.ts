import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it, test } from "node:test";
import {
  getPublishExternalReconcileJobId,
  getPublishJobId,
  PUBLISH_LISTING_JOB_NAME,
  PUBLISH_SHOPIFY_EXTERNAL_RECONCILE_JOB_NAME,
} from "./queue";

const source = readFileSync(new URL("./queue.ts", import.meta.url), "utf8");
const input = {
  listingId: "listing-1",
  publishAttemptId: "attempt-1",
};

describe("publish queue contract", () => {
  it("uses publishAttemptId in payload and job id", () => {
    assert.match(source, /publishAttemptId: string/);
    assert.match(source, /getPublishJobId\(input\)/);
    assert.doesNotMatch(source, /jobId:\s*`publish-\$\{input\.listingId\}`/);
  });

  it("uses BullMQ retry ownership", () => {
    assert.match(source, /attempts:\s*5/);
    assert.match(source, /type:\s*"exponential"/);
    assert.match(source, /delay:\s*60_000/);
    assert.match(source, /removeOnComplete:\s*\{/);
    assert.match(source, /age:\s*24\s*\*\s*60\s*\*\s*60/);
    assert.match(source, /removeOnFail:\s*\{/);
  });
});

test("uses one stable id for the initial publish job", () => {
  assert.equal(getPublishJobId(input), "publish-listing-1-attempt-1");
  assert.equal(PUBLISH_LISTING_JOB_NAME, "publish-listing");
});

test("scopes each Shopify external reconcile job to its scheduled check", () => {
  const retryAt = new Date("2026-09-15T00:10:00.000Z");

  assert.equal(
    getPublishExternalReconcileJobId(input, retryAt),
    "publish-listing-1-attempt-1-shopify-external-1789431000000",
  );
  assert.equal(
    getPublishExternalReconcileJobId(input, new Date(retryAt.getTime() + 60_000)),
    "publish-listing-1-attempt-1-shopify-external-1789431060000",
  );
  assert.equal(PUBLISH_SHOPIFY_EXTERNAL_RECONCILE_JOB_NAME, "publish-shopify-external-reconcile");
});
