import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const source = readFileSync("scripts/backfill-inkhub-order-costs.ts", "utf8");

describe("InkHub actual-cost backfill CLI", () => {
  it("uses the separate backfill queue path instead of Triple Whale Sync All", () => {
    expect(source).toContain("parseInkhubCostBackfillArgs");
    expect(source).toContain("enqueueInkhubBackfillSync");
    expect(source).toContain("inkhubShopId: true");
    expect(source).not.toContain("enqueueTripleWhaleSync");
    expect(source).not.toContain("sync-all");
  });

  it("supports a dry-run before any job is enqueued", () => {
    expect(source).toContain("dryRun");
    expect(source).toContain("enqueueInkhubCostBackfill");
    expect(source).toContain('const mode = result.dryRun ? "dry-run" : "enqueue"');
  });
});
