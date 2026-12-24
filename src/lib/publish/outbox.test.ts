import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync(new URL("./outbox.ts", import.meta.url), "utf8");

describe("publish outbox contract", () => {
  it("claims pending rows atomically with SKIP LOCKED and UTC timestamp parameter", () => {
    assert.match(source, /FOR UPDATE SKIP LOCKED/);
    assert.match(source, /attempts = attempts \+ 1/);
    assert.match(source, /locked_at = \$\{now\}/);
    assert.match(source, /next_attempt_at <= \$\{now\}/);
    assert.doesNotMatch(source, /next_attempt_at <= now\(\)/);
    assert.match(
      source,
      /RETURNING id, listing_id, wizard_draft_id, tenant_id, publish_attempt_id, attempts/,
    );
  });

  it("does not double-increment attempts when enqueue fails", () => {
    const rescheduleIndex = source.indexOf("export async function reschedulePublishOutbox");
    const rescheduleSource = source.slice(rescheduleIndex, rescheduleIndex + 900);
    assert.doesNotMatch(rescheduleSource, /attempts:\s*\{\s*increment/);
    assert.doesNotMatch(rescheduleSource, /attempts\s*=/);
  });

  it("uses attempt scoped BullMQ job id and terminal finalizer", () => {
    assert.match(source, /enqueuePublishJob/);
    assert.match(source, /enqueuePublishExternalReconcileJob/);
    assert.match(source, /getPublishExternalReconcileJobId/);
    assert.match(source, /publishAttemptId:\s*row\.publish_attempt_id/);
    assert.match(source, /markPublishOutboxDead/);
    assert.match(source, /finalizeFailedPublishAttemptInTransaction/);
    assert.match(source, /errorCode:\s*"PUBLISH_ENQUEUE_FAILED"/);
  });

  it("finalizes the attempt and marks the outbox row dead atomically", () => {
    const terminalBranchIndex = source.indexOf("row.attempts >= PUBLISH_OUTBOX_MAX_ATTEMPTS");
    const terminalBranch = source.slice(terminalBranchIndex, terminalBranchIndex + 600);
    assert.match(terminalBranch, /prisma\.\$transaction\(async \(tx\) =>/);
    const finalizeIndex = terminalBranch.indexOf("finalizeFailedPublishAttemptIdempotently");
    const inTxFinalizeIndex = terminalBranch.indexOf("finalizeFailedPublishAttemptInTransaction");
    const deadIndex = terminalBranch.indexOf("tx.publishOutbox.update");
    assert.equal(finalizeIndex, -1, "terminal branch should not call non-transactional finalizer");
    assert.ok(inTxFinalizeIndex >= 0, "terminal branch should call transactional finalizer");
    assert.ok(deadIndex >= 0, "terminal branch should mark outbox dead");
    assert.ok(inTxFinalizeIndex < deadIndex, "finalizer must run before marking outbox dead");
  });

  it("uses hostname pid and worker instance uuid for lockedBy", () => {
    assert.match(source, /hostname\(\)/);
    assert.match(source, /process\.pid/);
    assert.match(source, /WORKER_INSTANCE_ID/);
  });

  it("exports dispatcher lifecycle", () => {
    assert.match(source, /export function startPublishOutboxDispatcher/);
    assert.match(source, /close\(\)/);
    assert.match(source, /rescueStaleDispatchingPublishOutbox/);
    assert.match(source, /rescueWaitingExternalPublishJobs/);
  });

  it("rescues due WAITING_EXTERNAL jobs without duplicating live BullMQ jobs", () => {
    assert.match(source, /status:\s*"WAITING_EXTERNAL"/);
    assert.match(source, /nextRetryAt:\s*\{ lte: new Date\(\) \}/);
    assert.match(source, /existingJob\.getState\(\)/);
    assert.match(source, /\["completed", "failed", "unknown"\]\.includes\(state\)/);
    assert.match(source, /getPublishJobId\(jobInput\)/);
    assert.match(source, /getPublishExternalReconcileJobId\(jobInput, dueJob\.nextRetryAt\)/);
    assert.match(source, /nextRetryAt: true/);
    assert.match(source, /activePublishAttemptId !== publishAttemptId/);
  });
});
