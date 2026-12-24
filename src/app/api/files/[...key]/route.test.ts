import { beforeEach, describe, expect, it, vi } from "vitest";

const requireFeature = vi.hoisted(() => vi.fn());
const validateSession = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth/guards", () => ({
  requireFeature,
}));

vi.mock("@/lib/auth/session", () => ({
  validateSession,
}));

import { GET } from "./route";

describe("GET /api/files/[...key] private mailbox protection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects cross-tenant mailbox attachment reads with 403", async () => {
    requireFeature.mockResolvedValue({
      session: { tenantId: "tenant-A", userId: "user-1", role: "OPERATOR" },
      response: null,
    });

    const res = await GET(new Request("http://localhost/api/files/mailboxes/tenant-B/mb1/att.png"), {
      params: Promise.resolve({ key: ["mailboxes", "tenant-B", "mb1", "att.png"] }),
    });

    expect(requireFeature).toHaveBeenCalledWith("mailboxes");
    expect(res.status).toBe(403);
  });

  it("returns 403 when user lacks mailboxes feature", async () => {
    requireFeature.mockResolvedValue({
      session: null,
      response: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
    });

    const res = await GET(new Request("http://localhost/api/files/mailboxes/tenant-A/mb1/att.png"), {
      params: Promise.resolve({ key: ["mailboxes", "tenant-A", "mb1", "att.png"] }),
    });

    expect(res.status).toBe(403);
  });
});
