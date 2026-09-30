import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync("src/lib/publish/worker.ts", "utf8");

describe("Shopify reconcile does not hold the Printify merchant lock", () => {
  it("runs the resume path without acquiring the merchant lock", () => {
    assert.match(
      source,
      /const runPrintifyStep:\s*\(fn: PrintifyStep\) => Promise<void>\s*=\s*resumeExistingPrintify/,
    );
    assert.match(source, /:\s*\(fn\) => withPrintifyMerchantLock\(merchantAccountId, fn\)/);
    assert.match(source, /await runPrintifyStep\(async \(assertLock\) =>/);
  });
});
