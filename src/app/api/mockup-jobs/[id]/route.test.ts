import { beforeEach, describe, expect, it, vi } from "vitest";

const requireFeature = vi.hoisted(() => vi.fn());
const mockupJobFindUnique = vi.hoisted(() => vi.fn());
const mockupJobUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth/guards", () => ({
  requireFeature,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    mockupJob: {
      findUnique: mockupJobFindUnique,
      update: mockupJobUpdate,
    },
  },
}));

import { GET } from "./route";

describe("GET /api/mockup-jobs/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireFeature.mockResolvedValue({
      session: { tenantId: "tenant-A", userId: "user-1", role: "OPERATOR" },
      response: null,
    });
  });

  it("blocks cross-tenant access and never mutates another tenant's job", async () => {
    mockupJobFindUnique.mockResolvedValue({
      id: "job-1",
      status: "running",
      totalImages: 0,
      completedImages: 0,
      failedImages: 0,
      createdAt: new Date(Date.now() - 60 * 60 * 1000),
      draft: { tenantId: "tenant-B" },
      images: [],
    });

    const res = await GET(new Request("http://localhost/api/mockup-jobs/job-1"), {
      params: Promise.resolve({ id: "job-1" }),
    });

    expect(requireFeature).toHaveBeenCalledWith("wizard");
    expect(res.status).toBe(404);
    expect(mockupJobUpdate).not.toHaveBeenCalled();
  });

  it("returns job when tenant matches", async () => {
    mockupJobFindUnique.mockResolvedValue({
      id: "job-1",
      status: "completed",
      totalImages: 2,
      completedImages: 2,
      failedImages: 0,
      createdAt: new Date(),
      draft: { tenantId: "tenant-A" },
      images: [],
    });

    const res = await GET(new Request("http://localhost/api/mockup-jobs/job-1"), {
      params: Promise.resolve({ id: "job-1" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "job-1", status: "completed" });
  });
});
