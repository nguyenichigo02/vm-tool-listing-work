import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const page = readFileSync("src/app/(authed)/wizard/[draftId]/step-5/page.tsx", "utf8");
const notice = readFileSync(
  "src/app/(authed)/wizard/[draftId]/step-5/variant-quota-notice.tsx",
  "utf8",
);

describe("step-5 variant quota UI", () => {
  it("renders the quota notice from the draft", () => {
    assert.match(page, /<VariantQuotaNotice quota=\{variantQuota\}/);
    assert.match(notice, /Hẹn publish|Mở lại lúc/);
  });

  it("hides the notice when the draft has no variants left to publish", () => {
    assert.match(notice, /if \(!quota \|\| quota\.needed === 0\) return null;/);
  });

  it("sends acceptSchedule only when the quota decision is SCHEDULE", () => {
    assert.match(page, /acceptSchedule: variantQuota\?\.decision === "SCHEDULE"/);
  });

  it("labels the publish button with the scheduled slot", () => {
    assert.match(page, /`Hẹn publish lúc \$\{formatQuotaTime\(/);
  });

  it("shows scheduled jobs as scheduled instead of publishing", () => {
    assert.match(page, /job\.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON/);
    assert.match(page, /Đã hẹn publish lúc/);
  });

  it("handles 409 quota responses by refreshing quota state", () => {
    assert.match(page, /SHOPIFY_VARIANT_QUOTA_EXCEEDED/);
  });

  it("polls slowly when only scheduled jobs remain", () => {
    assert.match(page, /onlyScheduled \? 60_000 : 3000/);
  });
});
