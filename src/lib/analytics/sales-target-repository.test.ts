import { Prisma, SalesTargetPeriodType, SalesTargetScope } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import {
  createSalesTargetRepository,
  resolveSalesTargetOwner,
  type SalesTargetRecord,
  type SalesTargetStoreCandidate,
} from "./sales-target-repository";

const targetRow: SalesTargetRecord = {
  id: "target-1",
  tenantId: "tenant-a",
  scope: SalesTargetScope.WORKSPACE,
  scopeKey: "workspace",
  storeId: null,
  periodType: SalesTargetPeriodType.MONTH,
  periodStart: new Date("2026-08-01T00:00:00.000Z"),
  periodEnd: new Date("2026-08-31T00:00:00.000Z"),
  currencyCode: "USD",
  targetAmount: new Prisma.Decimal("240000.00"),
  createdBy: "user-a",
  updatedBy: "user-a",
  createdAt: new Date("2026-08-01T00:00:00.000Z"),
  updatedAt: new Date("2026-08-01T00:00:00.000Z"),
};

function ownerStore(
  input: Partial<SalesTargetStoreCandidate> &
    Pick<SalesTargetStoreCandidate, "id" | "name" | "shopifyDomain">,
): SalesTargetStoreCandidate {
  return { shopifyCurrencyCode: "USD", ...input };
}

describe("sales target owner resolution", () => {
  it("keeps workspace ownership independent from store ownership", async () => {
    const stores = [
      ownerStore({ id: "store-a", name: "Store A", shopifyDomain: "a.myshopify.com" }),
      ownerStore({ id: "store-b", name: "Store B", shopifyDomain: "b.myshopify.com" }),
    ];
    const dependencies = {
      listCredentials: vi.fn(async () => [
        { id: "shop-a", shopDomain: "a.myshopify.com" },
        { id: "shop-b", shopDomain: "b.myshopify.com" },
      ]),
      listStores: vi.fn(async (): Promise<SalesTargetStoreCandidate[]> => stores),
    };

    const workspace = await resolveSalesTargetOwner(
      { tenantId: "tenant-a", shopId: null },
      dependencies,
    );
    const store = await resolveSalesTargetOwner(
      { tenantId: "tenant-a", shopId: "shop-a" },
      dependencies,
    );

    expect(workspace).toMatchObject({
      scope: SalesTargetScope.WORKSPACE,
      scopeKey: "workspace",
      shopId: null,
      storeId: null,
      label: "All shops",
      currencyCode: "USD",
    });
    expect(store).toMatchObject({
      scope: SalesTargetScope.STORE,
      scopeKey: "store:store-a",
      shopId: "shop-a",
      storeId: "store-a",
      label: "Store A",
      currencyCode: "USD",
    });
  });

  it("rejects an unknown or unmapped tenant-owned shop", async () => {
    const dependencies = {
      listCredentials: vi.fn(async ({ shopId }: { shopId: string | null }) =>
        shopId === "foreign" ? [] : [{ id: "unmapped", shopDomain: "missing.myshopify.com" }],
      ),
      listStores: vi.fn(async (): Promise<SalesTargetStoreCandidate[]> => []),
    };

    await expect(
      resolveSalesTargetOwner({ tenantId: "tenant-a", shopId: "foreign" }, dependencies),
    ).rejects.toThrow("Unknown Triple Whale shop");
    await expect(
      resolveSalesTargetOwner({ tenantId: "tenant-a", shopId: "unmapped" }, dependencies),
    ).rejects.toThrow("not mapped");
  });

  it("rejects mixed workspace currencies before a target can be saved", async () => {
    const dependencies = {
      listCredentials: vi.fn(async () => [
        { id: "shop-a", shopDomain: "a.myshopify.com" },
        { id: "shop-b", shopDomain: "b.myshopify.com" },
      ]),
      listStores: vi.fn(
        async (): Promise<SalesTargetStoreCandidate[]> => [
          ownerStore({
            id: "store-a",
            name: "Store A",
            shopifyDomain: "a.myshopify.com",
            shopifyCurrencyCode: "USD",
          }),
          ownerStore({
            id: "store-b",
            name: "Store B",
            shopifyDomain: "b.myshopify.com",
            shopifyCurrencyCode: "CAD",
          }),
        ],
      ),
    };

    await expect(
      resolveSalesTargetOwner({ tenantId: "tenant-a", shopId: null }, dependencies),
    ).resolves.toMatchObject({
      currencyCode: null,
      currencyConflict: ["CAD", "USD"],
    });
  });
});

describe("sales target persistence", () => {
  it("upserts by tenant, owner, period type, and period start", async () => {
    const findUnique = vi.fn(async () => targetRow);
    const upsert = vi.fn(async () => targetRow);
    const repository = createSalesTargetRepository({
      storage: { findUnique, upsert },
      ownerDependencies: {
        listCredentials: async () => [],
        listStores: async () => [],
      },
    });
    const owner = {
      scope: SalesTargetScope.WORKSPACE,
      scopeKey: "workspace",
      shopId: null,
      storeId: null,
      label: "All shops",
      currencyCode: "USD",
    } as const;
    const identity = {
      tenantId: "tenant-a",
      owner,
      periodType: SalesTargetPeriodType.MONTH,
      periodStart: new Date("2026-08-01T00:00:00.000Z"),
      periodEnd: new Date("2026-08-31T00:00:00.000Z"),
    };

    await repository.getSalesTarget(identity);
    await repository.upsertSalesTarget({
      ...identity,
      currencyCode: "USD",
      targetAmount: new Prisma.Decimal("240000.00"),
      userId: "user-a",
    });
    await repository.upsertSalesTarget({
      ...identity,
      periodType: SalesTargetPeriodType.QUARTER,
      periodEnd: new Date("2026-09-30T00:00:00.000Z"),
      currencyCode: "USD",
      targetAmount: new Prisma.Decimal("720000.00"),
      userId: "user-a",
    });

    expect(findUnique).toHaveBeenCalledWith({
      where: {
        tenantId_scopeKey_periodType_periodStart: {
          tenantId: "tenant-a",
          scopeKey: "workspace",
          periodType: SalesTargetPeriodType.MONTH,
          periodStart: new Date("2026-08-01T00:00:00.000Z"),
        },
      },
    });
    expect(upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          tenantId_scopeKey_periodType_periodStart: {
            tenantId: "tenant-a",
            scopeKey: "workspace",
            periodType: SalesTargetPeriodType.MONTH,
            periodStart: new Date("2026-08-01T00:00:00.000Z"),
          },
        },
        create: expect.objectContaining({
          scope: SalesTargetScope.WORKSPACE,
          scopeKey: "workspace",
          storeId: null,
          periodEnd: new Date("2026-08-31T00:00:00.000Z"),
          currencyCode: "USD",
          targetAmount: new Prisma.Decimal("240000.00"),
          createdBy: "user-a",
          updatedBy: "user-a",
        }),
        update: expect.objectContaining({
          targetAmount: new Prisma.Decimal("240000.00"),
          updatedBy: "user-a",
        }),
      }),
    );
    expect(upsert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId_scopeKey_periodType_periodStart: expect.objectContaining({
            periodType: SalesTargetPeriodType.QUARTER,
          }),
        }),
      }),
    );
  });
});
