import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const globalRoute = readFileSync("src/app/api/mockups/[mockupId]/route.ts", "utf8");
const templateItemRoute = readFileSync(
  "src/app/api/stores/[id]/mockup-templates/[templateId]/mockups/[itemId]/route.ts",
  "utf8",
);
const picker = readFileSync("src/components/mockup/TemplateMockupPicker.tsx", "utf8");
const mockupsClient = readFileSync("src/app/(authed)/mockups/MockupsClient.tsx", "utf8");

test("deleting a global mockup archives the asset and its template links", () => {
  assert.match(globalRoute, /templateMockupItem\.updateMany/);
  assert.match(globalRoute, /mockupLibraryItem\.update/);
  assert.match(globalRoute, /isActive:\s*false/);
  assert.match(globalRoute, /deletedAt:\s*archivedAt/);
  assert.doesNotMatch(globalRoute, /deleteMockupStorageObjects/);
  assert.doesNotMatch(globalRoute, /mockupLibraryItem\.delete/);
});

test("deleting a template attachment archives it even when drafts reference it", () => {
  assert.match(templateItemRoute, /archivedAt:\s*new Date\(\)/);
  assert.doesNotMatch(templateItemRoute, /references.*status:\s*409/);
  assert.doesNotMatch(templateItemRoute, /templateMockupItem\.delete/);
  assert.doesNotMatch(picker, /res\.status === 409/);
  assert.doesNotMatch(mockupsClient, /disabled=\{item\.templateAttachmentCount\s*>\s*0\}/);
});
