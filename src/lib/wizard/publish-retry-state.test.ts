import assert from "node:assert/strict";
import test from "node:test";
import { hasActivePublishRetry } from "./publish-retry-state";

test("only runnable jobs in the active attempt constitute a retry", () => {
  for (const status of ["FAILED", "PARTIAL_FAILURE"]) {
    const listing = { status, activePublishAttemptId: "current" };
    for (const jobStatus of ["PENDING", "RUNNING", "WAITING_EXTERNAL", "RETRY_SCHEDULED"]) {
      assert.equal(hasActivePublishRetry(listing, [
        { status: jobStatus, publishAttemptId: "current" },
      ]), true);
      assert.equal(hasActivePublishRetry(listing, [
        { status: jobStatus, publishAttemptId: "old" },
      ]), false);
    }
    for (const jobStatus of ["FAILED", "SUCCEEDED"]) {
      assert.equal(hasActivePublishRetry(listing, [
        { status: jobStatus, publishAttemptId: "current" },
      ]), false);
    }
    assert.equal(hasActivePublishRetry(listing, []), false);
    assert.equal(hasActivePublishRetry({ status }, [{ status: "RUNNING" }]), false);
  }
});
