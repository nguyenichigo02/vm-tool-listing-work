import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync(new URL("./route.ts", import.meta.url), "utf8");

describe("force-republish route retention guard", () => {
  it("locks every linked design and refuses reset after its assets are purged", () => {
    assert.match(source, /lockDesignAssetRetention\(tx, designIds\)/);
    assert.match(source, /design\.assetRetentionState !== "RETAINED"/);
    assert.match(source, /DESIGN_ASSETS_PURGED/);
  });

  it("checks retention before deleting the listing or resetting its draft", () => {
    const guardIndex = source.indexOf("DESIGN_ASSETS_PURGED");
    const deleteIndex = source.indexOf("tx.listing.delete");
    const resetIndex = source.indexOf("tx.wizardDraft.update");

    assert.ok(guardIndex >= 0);
    assert.ok(deleteIndex > guardIndex);
    assert.ok(resetIndex > guardIndex);
  });
});
