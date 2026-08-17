import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("response metrics use cycle source links and the effective-start policy", () => {
  const source = readFileSync("src/lib/mailboxes/response-metrics.ts", "utf8");

  assert.match(source, /findCycleByCustomerMessageLinkId/);
  assert.match(source, /findCycleByAdminReplyMessageLinkId/);
  assert.match(source, /effectiveResponseStartAt\(input\.messageAt\)/);
  assert.match(source, /resetPendingCycle/);
  assert.match(source, /completePendingCycle/);
  assert.match(source, /saveCurrentSnapshot/);
  assert.match(source, /elapsedResponseMs\(current\.responseStartedAt, input\.repliedAt\)/);
});
