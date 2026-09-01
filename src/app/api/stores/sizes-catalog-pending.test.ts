import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ensureVariantCostCache: vi.fn(),
  findStore: vi.fn(),
  getCatalogVariants: vi.fn(),
  getClientForStore: vi.fn(),
  validateSession: vi.fn(),
}));

vi.mock("@/lib/auth/session", () => ({ validateSession: mocks.validateSession }));
vi.mock("@/lib/db", () => ({
  prisma: { store: { findFirst: mocks.findStore } },
}));
vi.mock("@/lib/printify/account", () => ({
  getClientForStore: mocks.getClientForStore,
}));
vi.mock("@/lib/printify/catalog-service", () => ({
  getCatalogVariants: mocks.getCatalogVariants,
}));
vi.mock("@/lib/printify/variant-catalog", () => ({
  ensureVariantCostCache: mocks.ensureVariantCostCache,
  groupSizes: vi.fn(),
}));

import { CatalogUnavailableError } from "@/lib/printify/catalog-types";
import { GET } from "./[id]/sizes/route";

describe("store sizes catalog pending response", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.validateSession.mockResolvedValue({ tenantId: "tenant-1" });
    mocks.getClientForStore.mockResolvedValue({
      client: {},
      printifyShopId: "shop-1",
      externalShopId: 123,
      tenantId: "tenant-1",
      merchantAccountId: "account-1",
    });
    mocks.ensureVariantCostCache.mockRejectedValue(new Error("cost cache unavailable"));
    mocks.getCatalogVariants.mockRejectedValue(
      new CatalogUnavailableError(new Date("2026-09-01T10:20:00.000Z")),
    );
  });

  it("returns the same retryable 503 contract as the catalog route", async () => {
    const response = await GET(
      new Request("http://localhost/api/stores/store-1/sizes?blueprintId=3851&printProviderId=52"),
      { params: Promise.resolve({ id: "store-1" }) },
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect(await response.json()).toMatchObject({
      code: "PRINTIFY_CATALOG_REFRESH_PENDING",
      retryable: true,
      retryAt: "2026-09-01T10:20:00.000Z",
    });
  });

  it("does not immediately call the catalog a second time when cost lookup reports catalog pending", async () => {
    mocks.ensureVariantCostCache.mockRejectedValue(
      new CatalogUnavailableError(new Date("2026-09-01T10:20:00.000Z")),
    );

    const response = await GET(
      new Request("http://localhost/api/stores/store-1/sizes?blueprintId=3851&printProviderId=52"),
      { params: Promise.resolve({ id: "store-1" }) },
    );

    expect(response.status).toBe(503);
    expect(mocks.getCatalogVariants).not.toHaveBeenCalled();
  });
});
