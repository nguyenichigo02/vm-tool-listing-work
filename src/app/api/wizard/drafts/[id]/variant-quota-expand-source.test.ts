import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const route = readFileSync("src/app/api/wizard/drafts/[id]/route.ts", "utf8");
const layout = readFileSync("src/app/(authed)/wizard/[draftId]/layout.tsx", "utf8");

describe("draft GET variant quota", () => {
  it("computes quota only when expand=quota", () => {
    assert.match(route, /expandSet\.has\("quota"\)/);
    assert.match(route, /response\.variantQuota = variantQuota/);
  });

  it("step-5 layout requests sizes and quota", () => {
    assert.match(layout, /isStep5 \? "sizes,quota" : undefined/);
  });
});
