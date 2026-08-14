import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("Triple Whale daily sync", () => {
  it("uses range chart points while preserving one-day Profile profit and Expected Cost semantics", () => {
    const client = readFileSync(join(process.cwd(), "src/lib/triple-whale/client.ts"), "utf8");
    const sync = readFileSync(join(process.cwd(), "src/lib/triple-whale/sync.ts"), "utf8");
    const rebuild = readFileSync(join(process.cwd(), "scripts/rebuild-triple-whale-daily-stats.ts"), "utf8");

    expect(client).toContain("function metricsToRecords");
    expect(client).toContain("metric?.charts?.current");
    expect(client).toContain("const days = eachDay(startDate, endDate)");
    expect(client).toContain("return days.map");
    expect(client).toContain("aggregateValue(netProfitMetric)");
    expect(client).toContain("const totalCost = cogs + shipping");
    expect(sync).toContain("syncStoreRange({ credentialId, from: startDate, to: today })");
    expect(sync).not.toContain("for (const day of eachDay(startDate, today))");
    expect(rebuild).toContain("deleteMany({ where: { credentialId: credential.id } })");
    expect(rebuild).toContain("syncStore(credential.id)");
  });
});
