import { describe, expect, it, vi } from "vitest";

const { queryRaw, eventFindMany } = vi.hoisted(() => ({
  queryRaw: vi.fn().mockResolvedValue([]),
  eventFindMany: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: queryRaw,
    aiUsageEvent: { findMany: eventFindMany },
  },
}));

import { getAiUsageSummary } from "./usage";

describe("AI usage aggregate query", () => {
  it("aggregates usage in PostgreSQL instead of loading the seven-day event set", async () => {
    await getAiUsageSummary("tenant-1");

    expect(queryRaw).toHaveBeenCalled();
    expect(eventFindMany).not.toHaveBeenCalled();
  });
});
