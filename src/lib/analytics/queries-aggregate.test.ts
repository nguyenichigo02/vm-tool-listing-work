import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryRaw, orderFindMany, listingFindMany, draftFindMany, designFindMany } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  orderFindMany: vi.fn(),
  listingFindMany: vi.fn(),
  draftFindMany: vi.fn(),
  designFindMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: queryRaw,
    order: { findMany: orderFindMany },
    listing: { findMany: listingFindMany },
    wizardDraft: { findMany: draftFindMany },
    design: { findMany: designFindMany },
  },
}));

import { getOrdersByDay, getTopDesigns } from "./queries";

describe("analytics aggregate queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("aggregates orders by day in PostgreSQL instead of loading every order", async () => {
    queryRaw.mockResolvedValue([
      { date: "2026-08-01", count: 2, revenue: 12.5 },
    ]);

    const result = await getOrdersByDay(
      "tenant-1",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-01T23:59:59.999Z"),
    );

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(orderFindMany).not.toHaveBeenCalled();
    expect(result).toEqual([{ date: "2026-08-01", count: 2, revenue: 12.5 }]);
  });

  it("limits top listing statistics in the database before returning details", async () => {
    queryRaw.mockResolvedValue([
      {
        listingId: "listing-1",
        listingTitle: "Listing",
        designName: "Design",
        previewPath: null,
        orderCount: 3,
        revenue: 30,
      },
    ]);

    const result = await getTopDesigns("tenant-1", 10);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(orderFindMany).not.toHaveBeenCalled();
    expect(listingFindMany).not.toHaveBeenCalled();
    expect(draftFindMany).not.toHaveBeenCalled();
    expect(designFindMany).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        listingId: "listing-1",
        listingTitle: "Listing",
        designName: "Design",
        previewPath: null,
        orderCount: 3,
        revenue: 30,
      },
    ]);
  });
});
