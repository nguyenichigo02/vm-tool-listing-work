import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchSummaryData, findUnique, update, upsert } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
  update: vi.fn(),
  fetchSummaryData: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    tripleWhaleCredential: { findUnique, update },
    tripleWhaleDailyStat: { upsert },
  },
}));
vi.mock("@/lib/crypto/envelope", () => ({ decrypt: () => "api-key" }));
vi.mock("./client", () => ({ fetchSummaryData }));

import { syncStoreRange } from "./sync";

describe("Triple Whale explicit range sync", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    findUnique.mockResolvedValue({
      id: "shop",
      apiKeyEncrypted: Buffer.from("encrypted"),
      shopDomain: "a.myshopify.com",
      tenant: { twTimezone: "UTC" },
    });
    fetchSummaryData.mockResolvedValue([
      {
        date: "2026-01-01",
        orderRevenue: 10,
        netProfit: 5,
        netMargin: 0.5,
        orders: 1,
        paymentGateways: 1,
        shipping: 1,
        blendedAdSpend: 2,
        cogs: 1,
        totalCost: 5,
      },
    ]);
  });

  it("syncs exactly the requested historical range without advancing the scheduled cursor", async () => {
    await syncStoreRange({ credentialId: "shop", from: "2026-01-01", to: "2026-01-31" });

    expect(fetchSummaryData).toHaveBeenCalledWith(
      expect.objectContaining({
        shopDomain: "a.myshopify.com",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
        todayHour: 25,
      }),
    );
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          credentialId_date: {
            credentialId: "shop",
            date: new Date("2026-01-01T00:00:00.000Z"),
          },
        },
      }),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("requests the provider current-day date and stores it under the tenant local date", async () => {
    vi.setSystemTime(new Date("2026-08-10T07:36:00.000Z"));
    fetchSummaryData.mockResolvedValueOnce([
      {
        date: "2026-08-11",
        orderRevenue: 37.43,
        netProfit: 0,
        netMargin: 0,
        orders: 1,
        paymentGateways: 0,
        shipping: 0,
        blendedAdSpend: 7.02,
        cogs: 0,
        totalCost: 7.02,
      },
    ]);
    findUnique.mockResolvedValueOnce({
      id: "shop",
      apiKeyEncrypted: Buffer.from("encrypted"),
      shopDomain: "a.myshopify.com",
      tenant: { twTimezone: "Etc/GMT+7" },
    });

    await syncStoreRange({ credentialId: "shop", from: "2026-08-10", to: "2026-08-10" });

    expect(fetchSummaryData).toHaveBeenCalledWith(
      expect.objectContaining({
        startDate: "2026-08-11",
        endDate: "2026-08-11",
        todayHour: 25,
      }),
    );
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          credentialId_date: {
            credentialId: "shop",
            date: new Date("2026-08-10T00:00:00.000Z"),
          },
        },
      }),
    );
  });
});
