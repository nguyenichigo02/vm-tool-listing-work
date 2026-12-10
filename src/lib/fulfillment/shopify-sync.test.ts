import { describe, expect, it } from "vitest";
import { computeSafeShopifySinceDate } from "./shopify-sync";

describe("computeSafeShopifySinceDate", () => {
  const now = new Date("2026-12-10T15:00:00.000Z");

  it("falls back to now - 14 days when no real Shopify order exists yet", () => {
    const since = computeSafeShopifySinceDate({ latestShopifyOrderDate: null, now });
    expect(since.toISOString()).toBe("2026-11-26T15:00:00.000Z");
  });

  it("ignores future dates (e.g. legacy 2026-12-15 fallback) and falls back safely", () => {
    const futureDate = new Date("2026-12-15T12:00:00.000Z");
    const since = computeSafeShopifySinceDate({ latestShopifyOrderDate: futureDate, now });
    expect(since.getTime()).toBeLessThan(now.getTime());
    expect(since.toISOString()).toBe("2026-11-26T15:00:00.000Z");
  });

  it("looks back 48 hours from the latest valid Shopify order date", () => {
    const latest = new Date("2026-12-10T10:00:00.000Z");
    const since = computeSafeShopifySinceDate({ latestShopifyOrderDate: latest, now });
    expect(since.toISOString()).toBe("2026-12-08T10:00:00.000Z");
  });

  it("caps lookback at 30 days when the last Shopify order is very old", () => {
    const veryOld = new Date("2026-09-01T00:00:00.000Z");
    const since = computeSafeShopifySinceDate({ latestShopifyOrderDate: veryOld, now });
    expect(since.toISOString()).toBe("2026-11-10T15:00:00.000Z");
  });
});
