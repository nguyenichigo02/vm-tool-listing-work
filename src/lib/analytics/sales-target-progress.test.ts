import { Prisma, SalesTargetPeriodType, SalesTargetScope } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { normalizeSalesTargetPeriod } from "./sales-target-period";
import {
  getSalesTargetProgress,
  type SalesTargetProgressDependencies,
} from "./sales-target-progress";
import type { SalesTargetOwner, SalesTargetRecord } from "./sales-target-repository";

const workspaceOwner: SalesTargetOwner = {
  scope: SalesTargetScope.WORKSPACE,
  scopeKey: "workspace",
  shopId: null,
  storeId: null,
  label: "All shops",
  currencyCode: "USD",
};

function target(input: Partial<SalesTargetRecord> = {}): SalesTargetRecord {
  return {
    id: "target-1",
    tenantId: "tenant-a",
    scope: SalesTargetScope.WORKSPACE,
    scopeKey: "workspace",
    storeId: null,
    periodType: SalesTargetPeriodType.MONTH,
    periodStart: new Date("2026-08-01T00:00:00.000Z"),
    periodEnd: new Date("2026-08-31T00:00:00.000Z"),
    currencyCode: "USD",
    targetAmount: new Prisma.Decimal("100.00"),
    createdBy: "user-a",
    updatedBy: "user-a",
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    updatedAt: new Date("2026-08-01T00:00:00.000Z"),
    ...input,
  };
}

function report(input: {
  currencies: Record<string, string>;
  stores: Array<{
    storeId: string | null;
    storeName: string;
    shopId: string;
    status: "ok" | "missing_scope" | "failed";
    message?: string;
  }>;
  partial?: boolean;
}) {
  return {
    from: "2026-08-01",
    to: "2026-08-07",
    selectedShopId: null,
    rows: [
      {
        storeId: "store-a",
        storeName: "Store A",
        productTitle: "Visible row",
        netItemsSold: 1,
        totalSales: "999999.99",
        currencyCode: "USD",
      },
    ],
    summary: { netItemsSold: 1, totalSalesByCurrency: input.currencies },
    stores: input.stores,
    partial: input.partial ?? input.stores.some((store) => store.status !== "ok"),
  };
}

function dependencies(
  loadShopifySales: SalesTargetProgressDependencies["loadShopifySales"],
  savedTarget: SalesTargetRecord | null,
): SalesTargetProgressDependencies {
  return {
    loadShopifySales,
    getSalesTarget: async () => savedTarget,
  };
}

describe("Shopify sales target progress", () => {
  it("uses Shopify summary total sales and the current period end", async () => {
    const loadShopifySales = vi.fn(async () =>
      report({
        currencies: { USD: "12.34" },
        stores: [{ storeId: "store-a", storeName: "Store A", shopId: "shop-a", status: "ok" }],
      }),
    );
    const period = normalizeSalesTargetPeriod({
      periodType: "MONTH",
      period: "2026-08",
      today: "2026-08-07",
    });

    const result = await getSalesTargetProgress(
      { tenantId: "tenant-a", shopId: null, owner: workspaceOwner, period },
      dependencies(loadShopifySales, target({ targetAmount: new Prisma.Decimal("10.00") })),
    );

    expect(loadShopifySales).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      from: "2026-08-01",
      to: "2026-08-07",
      shopId: null,
    });
    expect(result.current).toMatchObject({
      amount: "12.34",
      currencyCode: "USD",
      loadedStores: 1,
      totalStores: 1,
    });
    expect(result.progress).toEqual({ percentage: 123.4, visualPercentage: 100 });
  });

  it("uses the completed period end and leaves future periods at a real zero", async () => {
    const loadShopifySales = vi.fn(async () =>
      report({
        currencies: { USD: "240.00" },
        stores: [{ storeId: "store-a", storeName: "Store A", shopId: "shop-a", status: "ok" }],
      }),
    );
    const completed = normalizeSalesTargetPeriod({
      periodType: "MONTH",
      period: "2026-07",
      today: "2026-08-07",
    });
    const future = normalizeSalesTargetPeriod({
      periodType: "MONTH",
      period: "2026-09",
      today: "2026-08-07",
    });

    await getSalesTargetProgress(
      { tenantId: "tenant-a", shopId: null, owner: workspaceOwner, period: completed },
      dependencies(loadShopifySales, null),
    );
    expect(loadShopifySales).toHaveBeenCalledWith({
      tenantId: "tenant-a",
      from: "2026-07-01",
      to: "2026-07-31",
      shopId: null,
    });

    loadShopifySales.mockClear();
    const futureResult = await getSalesTargetProgress(
      { tenantId: "tenant-a", shopId: null, owner: workspaceOwner, period: future },
      dependencies(loadShopifySales, null),
    );
    expect(loadShopifySales).not.toHaveBeenCalled();
    expect(futureResult.current).toMatchObject({
      amount: "0",
      currencyCode: "USD",
      partial: false,
    });
    expect(futureResult.progress).toBeNull();
  });

  it("keeps partial and fully unavailable stores distinct from zero", async () => {
    const partialResult = await getSalesTargetProgress(
      {
        tenantId: "tenant-a",
        shopId: null,
        owner: workspaceOwner,
        period: normalizeSalesTargetPeriod({
          periodType: "MONTH",
          period: "2026-08",
          today: "2026-08-07",
        }),
      },
      dependencies(
        async () =>
          report({
            currencies: { USD: "10.00" },
            stores: [
              { storeId: "store-a", storeName: "Store A", shopId: "shop-a", status: "ok" },
              {
                storeId: "store-b",
                storeName: "Store B",
                shopId: "shop-b",
                status: "missing_scope",
                message: "read_reports required",
              },
            ],
          }),
        target(),
      ),
    );
    expect(partialResult.current).toMatchObject({
      amount: "10.00",
      partial: true,
      loadedStores: 1,
      totalStores: 2,
    });
    expect(partialResult.current.stores[1]).toMatchObject({ status: "missing_scope" });

    const unavailableResult = await getSalesTargetProgress(
      {
        tenantId: "tenant-a",
        shopId: null,
        owner: workspaceOwner,
        period: normalizeSalesTargetPeriod({
          periodType: "MONTH",
          period: "2026-08",
          today: "2026-08-07",
        }),
      },
      dependencies(
        async () =>
          report({
            currencies: {},
            stores: [
              { storeId: "store-a", storeName: "Store A", shopId: "shop-a", status: "failed" },
            ],
          }),
        target(),
      ),
    );
    expect(unavailableResult.current.amount).toBeNull();
    expect(unavailableResult.progress).toBeNull();
  });

  it("refuses mixed-currency workspace aggregation", async () => {
    const result = await getSalesTargetProgress(
      {
        tenantId: "tenant-a",
        shopId: null,
        owner: workspaceOwner,
        period: normalizeSalesTargetPeriod({
          periodType: "MONTH",
          period: "2026-08",
          today: "2026-08-07",
        }),
      },
      dependencies(
        async () =>
          report({
            currencies: { USD: "10.00", CAD: "20.00" },
            stores: [
              { storeId: "store-a", storeName: "Store A", shopId: "shop-a", status: "ok" },
              { storeId: "store-b", storeName: "Store B", shopId: "shop-b", status: "ok" },
            ],
          }),
        target(),
      ),
    );

    expect(result.current.amount).toBeNull();
    expect(result.current.issue).toMatchObject({
      code: "currency_conflict",
      currencies: ["CAD", "USD"],
    });
    expect(result.progress).toBeNull();
  });
});
