import assert from "node:assert/strict";
import test from "node:test";
import { buildPrintifySafePublishFlags, isListingDesignOutdated } from "./design-sync";

test("buildPrintifySafePublishFlags blocks Printify auto-generated mockups by default", () => {
  const blocked = buildPrintifySafePublishFlags(true);
  assert.equal(blocked.images, false);
  assert.equal(blocked.variants, true);

  const allowed = buildPrintifySafePublishFlags(false);
  assert.equal(allowed.images, true);
});

test("isListingDesignOutdated detects version lag cleanly", () => {
  assert.equal(isListingDesignOutdated(1, 2), true);
  assert.equal(isListingDesignOutdated(2, 2), false);
  assert.equal(isListingDesignOutdated(1, null), false);
});
