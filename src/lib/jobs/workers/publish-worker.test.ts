import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("./publish-worker.ts", import.meta.url), "utf8");
const startWorkerSource = readFileSync(
  new URL("../../../../start-worker.ts", import.meta.url),
  "utf8",
);

test("publish worker rethrows retryable errors so BullMQ owns retries", () => {
  assert.match(source, /throw error/);
  assert.match(source, /UnrecoverableError/);
  assert.match(source, /attemptsMade/);
  assert.match(source, /opts\.attempts/);
  assert.match(source, /reconcilePublishAttemptAfterRun/);
  assert.match(source, /PublishAttemptDidNotCompleteError/);
});

test("publish worker enqueues unresolved Printify Shopify sync as a new reconcile job", () => {
  assert.match(source, /ShopifyExternalPendingError/);
  assert.match(source, /enqueuePublishExternalReconcileJob/);
  assert.match(source, /Failed to enqueue Shopify external reconcile/);
  assert.doesNotMatch(source, /delayShopifyExternalReconcile/);
});

test("publish worker terminalizes Shopify sync timeout before BullMQ retries", () => {
  assert.match(
    source,
    /select:\s*\{\s*stage:\s*true,\s*status:\s*true,\s*lastError:\s*true,\s*lastErrorCode:\s*true\s*\}/,
  );
  assert.match(
    source,
    /if \(failedJob\.lastErrorCode === "SHOPIFY_SYNC_TIMEOUT"\) \{[\s\S]*?finalizeFailedPublishAttemptIdempotently\(\{[\s\S]*?errorCode:\s*"SHOPIFY_SYNC_TIMEOUT"[\s\S]*?userMessage:\s*failedJob\.lastError[\s\S]*?throw new UnrecoverableError\(/,
  );
});

test("publish worker terminalizes deterministic Printify validation before BullMQ retries", () => {
  assert.match(source, /isNonRetryablePrintifyPublishError/);
  assert.match(
    source,
    /if \(isNonRetryablePrintifyPublishError\(error\)\) \{[\s\S]*?finalizeFailedPublishAttemptIdempotently\([\s\S]*?errorCode:\s*"PRINTIFY_VALIDATION_FAILED"[\s\S]*?throw new UnrecoverableError\(/,
  );
});

test("publish worker terminal finalizer is idempotent and failed event is caught", () => {
  assert.match(source, /finalizeFailedPublishAttemptIdempotently/);
  assert.match(source, /finalizeFailedPublishAttemptInTransaction/);
  assert.match(source, /finalizeSucceededPublishAttemptInTransaction/);
  assert.match(
    source,
    /prisma\.\$transaction\(\(tx\) => finalizeFailedPublishAttemptInTransaction/,
  );
  assert.match(
    source,
    /prisma\.\$transaction\(\(tx\) => finalizeSucceededPublishAttemptInTransaction/,
  );
  assert.match(source, /activePublishAttemptId:\s*input\.publishAttemptId/);
  assert.match(source, /finalizeSucceededPublishAttemptIdempotently/);
  assert.match(source, /prisma\.\$transaction\(async \(tx\) =>/);
  assert.match(source, /status:\s*"SUCCEEDED"/);
  assert.match(source, /worker\.on\("failed"/);
  assert.match(source, /\.catch\(\(finalizeError\)/);
});

test("publish worker marks attempts running and clears active pointer on success", () => {
  assert.match(source, /preparePublishAttemptForRun/);
  assert.match(source, /status:\s*"RUNNING"/);
  assert.match(source, /startedAt:\s*new Date\(\)/);
  assert.match(source, /activePublishAttemptId:\s*null/);
});

test("publish worker does not run business flow for inactive or terminal attempts", () => {
  assert.match(source, /listing\.activePublishAttemptId !== input\.publishAttemptId/);
  assert.match(source, /attempt\.status === "SUCCEEDED"/);
  assert.match(source, /attempt\.status === "FAILED"/);
  assert.match(source, /haveRequiredPublishStagesSucceeded\(jobs\)/);
  assert.match(source, /if \(!shouldRun\) return/);
});

test("publish worker heals completed BullMQ jobs that left a stale active attempt", () => {
  assert.match(source, /worker\.on\("completed"/);
  assert.match(source, /finalizeSucceededPublishAttemptIdempotently\(\{/);
  assert.match(source, /Publish completed-event finalizer failed/);
  assert.match(source, /startedAt = attempt\.startedAt/);
});

test("publish worker resolves final status from store strategy instead of stage guessing", () => {
  assert.match(source, /resolvePublishStrategy\(listing\.store\)/);
  assert.doesNotMatch(source, /shopifyStatus === "SUCCEEDED" && printifyStatus !== "SUCCEEDED"/);
});

test("publish worker uses durable first external write marker for final status", () => {
  assert.match(source, /firstExternalWriteStartedAt/);
  assert.match(
    source,
    /const hasStartedExternalStage = input\.firstExternalWriteStartedAt !== null/,
  );
});

test("publish worker starts with maxStartedAttempts and lifecycle logging", () => {
  assert.match(source, /export function startPublishWorker/);
  assert.match(source, /maxStartedAttempts/);
  assert.match(source, /Publish worker is ready and listening to queue/);
  assert.match(source, /worker\.on\("error"/);
  assert.match(source, /worker\.on\("stalled"/);
});

test("publish worker refuses attempts whose design assets entered retention purge", () => {
  assert.match(source, /await assertListingDesignAssetsRetained\(/);
  assert.match(source, /async function assertListingDesignAssetsRetained/);
  assert.match(source, /design\.assetRetentionState !== "RETAINED"/);
  assert.match(source, /new UnrecoverableError\(/);
});

test("standalone worker starts publish worker and outbox dispatcher", () => {
  assert.match(startWorkerSource, /startPublishWorker/);
  assert.match(startWorkerSource, /startPublishOutboxDispatcher/);
  assert.match(startWorkerSource, /publishWorker\?\.close\(\)/);
  assert.match(startWorkerSource, /publishOutboxDispatcher\?\.close\(\)/);
  assert.match(startWorkerSource, /Publish worker is ready and listening to queue/);
  assert.match(startWorkerSource, /Publish outbox dispatcher is ready/);
  assert.match(startWorkerSource, /publishWorker\.on\("error"/);
  assert.match(startWorkerSource, /publishWorker\.on\("failed"/);
});
