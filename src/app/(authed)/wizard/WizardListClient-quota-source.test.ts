import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("src/app/(authed)/wizard/WizardListClient.tsx", "utf8");

describe("wizard list quota schedule", () => {
  it("shows a scheduled badge for quota-scheduled drafts", () => {
    assert.match(source, /SCHEDULED_PUBLISH: \{ label: "Hẹn publish"/);
    assert.match(source, /job\.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON/);
    assert.match(source, /subLabel: `Lúc \$\{formatQuotaTime\(/);
  });
});
