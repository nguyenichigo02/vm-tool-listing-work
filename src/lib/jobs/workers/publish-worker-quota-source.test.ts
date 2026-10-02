import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("src/lib/jobs/workers/publish-worker.ts", "utf8");

describe("publish worker quota schedule", () => {
  it("clears the quota schedule marker when an attempt starts running", () => {
    const start = source.indexOf("async function preparePublishAttemptForRun");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    assert.match(body, /reasonCode: VARIANT_QUOTA_SCHEDULED_REASON/);
    assert.match(body, /data: \{ reasonCode: null, nextRetryAt: null \}/);
  });
});
