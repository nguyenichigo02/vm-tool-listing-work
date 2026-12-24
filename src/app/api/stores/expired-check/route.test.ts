import { beforeEach, describe, expect, it, vi } from "vitest";

const validateSession = vi.hoisted(() => vi.fn());
const storeFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth/session", () => ({
  validateSession,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    store: {
      findMany: storeFindMany,
    },
  },
}));

import { GET } from "./route";

describe("GET /api/stores/expired-check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    validateSession.mockResolvedValue({
      tenantId: "tenant-1",
      userId: "user-1",
      role: "ADMIN",
    });
    storeFindMany.mockResolvedValue([]);
  });

  it("excludes soft-deleted stores from expired token banner", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(storeFindMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", status: "TOKEN_EXPIRED", deletedAt: null },
      select: { id: true, name: true, shopifyDomain: true },
    });
  });
});
