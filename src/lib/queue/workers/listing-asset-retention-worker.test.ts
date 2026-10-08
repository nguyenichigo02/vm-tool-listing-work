import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nextSundayAtThreeAmHcm } from "./listing-asset-retention-worker";

describe("listing asset retention scheduler", () => {
  it("sets the first scheduler run to the next upcoming 03:00 in Ho Chi Minh City", () => {
    expect(nextSundayAtThreeAmHcm(new Date("2026-10-10T19:30:00.000Z")).toISOString()).toBe(
      "2026-10-10T20:00:00.000Z",
    );
  });

  it("does not schedule an immediate run when worker startup is after the weekly slot", () => {
    expect(nextSundayAtThreeAmHcm(new Date("2026-10-10T20:30:00.000Z")).toISOString()).toBe(
      "2026-10-17T20:00:00.000Z",
    );
  });

  it("keeps deletion opt-in and schedules bounded continuation passes", () => {
    const source = readFileSync(
      new URL("./listing-asset-retention-worker.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('process.env.LISTING_ASSET_RETENTION_DELETE_ENABLED === "true"');
    expect(source).toContain("result.continuationAfterId");
    expect(source).toContain('"listing-asset-retention-continuation"');
  });
});
