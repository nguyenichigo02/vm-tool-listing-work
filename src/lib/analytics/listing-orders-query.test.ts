import { describe, expect, it, vi } from "vitest";

const queryRaw = vi.hoisted(() => vi.fn().mockResolvedValue([]));

vi.mock("@/lib/db", () => ({
  prisma: { $queryRaw: queryRaw },
}));

import { getAggregateListingOrderStats, getListingOrderStats } from "./listing-orders";

describe("listing order stats query", () => {
  it("groups by the effective listing id expression", async () => {
    await getListingOrderStats(
      "tenant-1",
      ["listing-1"],
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
    );

    const query = queryRaw.mock.calls.at(-1)?.[0] as { sql?: string } | undefined;
    expect(query?.sql).toContain(
      "GROUP BY COALESCE(oli.listing_id, o.listing_id), DATE_TRUNC('day', o.created_at)::date",
    );
  });

  it("casts ListingStatus enum to text when filtering aggregate stats by status", async () => {
    await getAggregateListingOrderStats(
      "tenant-1",
      null,
      "ACTIVE",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
    );

    const query = queryRaw.mock.calls.at(-1)?.[0] as { sql?: string } | undefined;
    expect(query?.sql).toContain("l.status::text =");
  });
});
