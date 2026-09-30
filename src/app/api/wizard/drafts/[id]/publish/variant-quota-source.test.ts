import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { variantQuotaRejectedBody } from "./variant-limit-response";

const routeSource = readFileSync("src/app/api/wizard/drafts/[id]/publish/route.ts", "utf8");

const view = {
  applies: true,
  checkFailed: false,
  totalVariants: 54_779,
  budget: 900,
  needed: 552,
  used: 900,
  remaining: 0,
  resetAt: "2026-09-30T12:41:01.000Z",
  decision: "SCHEDULE" as const,
  scheduledFor: "2026-09-30T12:51:01.000Z",
};

describe("variantQuotaRejectedBody", () => {
  it("explains the schedule slot for exhausted quota", () => {
    const body = variantQuotaRejectedBody(view);
    assert.equal(body.code, "SHOPIFY_VARIANT_QUOTA_EXCEEDED");
    assert.match(body.error, /còn ~0\/900/);
    assert.match(body.error, /cần 552/);
    assert.match(body.error, /19:51 30\/09/);
  });

  it("asks to split drafts larger than the budget", () => {
    const body = variantQuotaRejectedBody({
      ...view,
      decision: "TOO_LARGE",
      needed: 1_200,
      scheduledFor: null,
    });
    assert.equal(body.code, "SHOPIFY_VARIANT_QUOTA_TOO_LARGE");
    assert.match(body.error, /1200/);
  });
});

describe("publish route quota contract", () => {
  it("serializes quota decisions per store inside the publish transaction", () => {
    assert.match(routeSource, /hashtext\('shopify-variant-quota'\)/);
    assert.match(routeSource, /evaluateStoreVariantQuota\(\{\s*db: tx/);
  });

  it("only schedules when the client accepted the schedule", () => {
    assert.match(routeSource, /quota\.decision === "SCHEDULE" && !body\.acceptSchedule/);
  });

  it("writes the schedule to jobs and the outbox", () => {
    assert.match(routeSource, /reasonCode: VARIANT_QUOTA_SCHEDULED_REASON/);
    assert.match(routeSource, /nextAttemptAt: input\.scheduledFor \?\? new Date\(\)/);
  });
});
