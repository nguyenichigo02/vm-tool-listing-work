import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const routeSource = readFileSync(new URL("./route.ts", import.meta.url), "utf8");
const stepThreeSource = readFileSync(
  new URL("../../../../../(authed)/wizard/[draftId]/step-3/page.tsx", import.meta.url),
  "utf8",
);
const colorPickerSource = readFileSync(
  new URL("../../../../../../components/wizard/step3/ColorPicker.tsx", import.meta.url),
  "utf8",
);

describe("wizard available colors contract", () => {
  it("does not cache mutable draft mockup coverage", () => {
    assert.match(routeSource, /Cache-Control["']:\s*["']private, no-store["']/);
  });

  it("uses an idempotent StoreColor upsert", () => {
    assert.match(routeSource, /tx\.storeColor\.upsert\(/);
    assert.match(routeSource, /storeId_name:/);
  });

  it("keeps registration errors distinct from catalog refresh errors", () => {
    assert.match(routeSource, /COLOR_REGISTRATION_FAILED/);
    assert.match(routeSource, /CatalogUnavailableError/);
  });

  it("marks local wizard state stale after a color is added", () => {
    assert.match(stepThreeSource, /mockupsStale:\s*true/);
    assert.match(stepThreeSource, /mockupsStaleReason:\s*["']colors_changed["']/);
  });

  it("adds catalog colors to the active publish unit only", () => {
    assert.match(stepThreeSource, /publishUnitColorSelection/);
    assert.match(stepThreeSource, /unitType:\s*activePublishUnit\.type/);
    assert.match(stepThreeSource, /unitId:\s*activePublishUnit\.id/);
    assert.match(routeSource, /if \(unitType === "PAIR"\)/);
    assert.match(routeSource, /else if \(unitType === "DESIGN"\)/);
    assert.match(routeSource, /getPublishUnitColorUnion/);
  });

  it("shows a retryable catalog error instead of an empty catalog message", () => {
    assert.match(stepThreeSource, /setAvailableColorsError\(availableColorResult\.error\)/);
    assert.match(colorPickerSource, /catalogError/);
    assert.match(colorPickerSource, /onRetryCatalog/);
    assert.match(colorPickerSource, /!catalogError\s*&&\s*addableColors\.length === 0/);
  });
});
