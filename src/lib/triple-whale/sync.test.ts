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

import { syncStore, syncStoreRange } from "./sync";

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
        totalCost: 2,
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
        totalCost: 0,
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

  it("refreshes yesterday from the provider today period before refreshing today", async () => {
    vi.setSystemTime(new Date("2026-08-10T08:00:00.000Z"));
    fetchSummaryData
      .mockResolvedValueOnce([
        {
          date: "2026-08-10",
          orderRevenue: 1710.46,
          netProfit: 608,
          netMargin: 608 / 1710.46,
          orders: 27,
          paymentGateways: 35.59,
          shipping: 185.13,
          blendedAdSpend: 331.19,
          cogs: 545.77,
          totalCost: 730.9,
        },
      ])
      .mockResolvedValueOnce([
        {
          date: "2026-08-11",
          orderRevenue: 116.98,
          netProfit: 0,
          netMargin: 0,
          orders: 2,
          paymentGateways: 0,
          shipping: 0,
          blendedAdSpend: 19.08,
          cogs: 0,
          totalCost: 0,
        },
      ]);

    await syncStoreRange({ credentialId: "shop", from: "2026-08-09", to: "2026-08-10" });

    expect(fetchSummaryData).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ startDate: "2026-08-10", endDate: "2026-08-10", todayHour: 25 }),
    );
    expect(fetchSummaryData).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ startDate: "2026-08-11", endDate: "2026-08-11", todayHour: 25 }),
    );
    expect(upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          credentialId_date: {
            credentialId: "shop",
            date: new Date("2026-08-09T00:00:00.000Z"),
          },
        },
        create: expect.objectContaining({
          netProfit: 608,
          cogs: 545.77,
          shipping: 185.13,
          totalCost: 730.9,
        }),
        update: expect.objectContaining({
          netProfit: 608,
          cogs: 545.77,
          shipping: 185.13,
          totalCost: 730.9,
        }),
      }),
    );
    expect(upsert).toHaveBeenNthCalledWith(
      2,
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

  it("moves the scheduled cursor back one local day to reconcile yesterday", async () => {
    vi.setSystemTime(new Date("2026-08-10T08:00:00.000Z"));
    const credential = {
      id: "shop",
      apiKeyEncrypted: Buffer.from("encrypted"),
      shopDomain: "a.myshopify.com",
      tenant: { twTimezone: "Etc/GMT+7" },
      lastSyncedAt: new Date("2026-08-10T08:00:00.000Z"),
      syncFromDate: new Date("2026-05-09T00:00:00.000Z"),
    };
    findUnique.mockReset();
    findUnique.mockResolvedValueOnce(credential).mockResolvedValueOnce(credential);
    fetchSummaryData.mockResolvedValue([
      {
        date: "2026-08-10",
        orderRevenue: 5906.56,
        netProfit: 0,
        netMargin: 0,
        orders: 91,
        paymentGateways: 0,
        shipping: 0,
        blendedAdSpend: 2422.32,
        cogs: 0,
        totalCost: 0,
      },
    ]);

    await syncStore("shop");

    expect(fetchSummaryData).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ startDate: "2026-08-10", endDate: "2026-08-10" }),
    );
    expect(fetchSummaryData).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ startDate: "2026-08-11", endDate: "2026-08-11" }),
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "shop" },
        data: expect.objectContaining({ syncError: null }),
      }),
    );
  });
});
