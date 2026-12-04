import assert from "node:assert/strict";
import test from "node:test";
import {
  buildListingsForDesignWhere,
  buildPrintifySafePublishFlags,
  isListingDesignOutdated,
  resolveMaxLinkedDesignVersion,
} from "./design-sync";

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

test("buildListingsForDesignWhere matches direct, draft design, and light/dark pair relations", () => {
  const where = buildListingsForDesignWhere("tenant-1", "design-123");
  assert.equal(where.tenantId, "tenant-1");
  assert.equal(where.archivedAt, null);
  assert.ok(Array.isArray(where.OR));
  assert.equal(where.OR.length, 4);
});

test("resolveMaxLinkedDesignVersion picks highest version across paired light/dark designs", () => {
  const vPair = resolveMaxLinkedDesignVersion({
    wizardDraftDesignPair: {
      lightDesign: { design: { currentVersion: 2 } },
      darkDesign: { design: { currentVersion: 1 } },
    },
  });
  assert.equal(vPair, 2);

  const vNone = resolveMaxLinkedDesignVersion({});
  assert.equal(vNone, null);
});
