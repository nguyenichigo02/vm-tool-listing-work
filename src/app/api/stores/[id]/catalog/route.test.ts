import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findCachedColors: vi.fn(),
  findStore: vi.fn(),
  getBlueprintVariants: vi.fn(),
  getCatalogVariants: vi.fn(),
  getClientForStore: vi.fn(),
  requireFeature: vi.fn(),
}));

vi.mock("@/lib/auth/guards", () => ({
  requireFeature: mocks.requireFeature,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    printifyVariantCache: { findMany: mocks.findCachedColors },
    store: { findFirst: mocks.findStore },
  },
}));

vi.mock("@/lib/printify/account", () => ({
  getClientForStore: mocks.getClientForStore,
}));

vi.mock("@/lib/printify/catalog-service", () => ({
  getCatalogVariants: mocks.getCatalogVariants,
}));

import { CatalogUnavailableError } from "@/lib/printify/catalog-types";
import { GET } from "./route";

describe("store catalog variants route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireFeature.mockResolvedValue({
      session: { tenantId: "tenant-1" },
      response: null,
    });
    mocks.findStore.mockResolvedValue({ id: "store-1" });
    mocks.getBlueprintVariants.mockRejectedValue(new Error("live Printify is rate limited"));
    mocks.getClientForStore.mockResolvedValue({
      client: {
        getBlueprintVariants: mocks.getBlueprintVariants,
        getBlueprintPrintProviders: vi.fn(),
        getBlueprints: vi.fn(),
      },
      merchantAccountId: "account-1",
    });
    mocks.getCatalogVariants.mockResolvedValue({
      variants: [
        {
          id: 101,
          title: "Baby Blue / S",
          options: { color: "Baby Blue", size: "S" },
          placeholders: [],
        },
        {
          id: 102,
          title: "Baby Blue / M",
          options: { color: "Baby Blue", size: "M" },
          placeholders: [],
        },
      ],
      freshness: "stale",
      fetchedAt: new Date("2026-08-10T02:22:40.359Z"),
      snapshotHash: "snapshot-hash",
    });
    mocks.findCachedColors.mockResolvedValue([{ colorName: "Baby Blue", colorHex: "#89CFF0" }]);
  });

  it("serves cached color groups while the store's live Printify client is rate limited", async () => {
    const response = await GET(
      new Request(
        "http://localhost/api/stores/store-1/catalog?action=variants&blueprintId=12&printProviderId=99",
      ),
      { params: Promise.resolve({ id: "store-1" }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      freshness: "stale",
      fetchedAt: "2026-08-10T02:22:40.359Z",
      colors: [{ title: "Baby Blue", hex: "#89CFF0" }],
      variantGroups: [
        {
          color: "Baby Blue",
          colorHex: "#89CFF0",
          printifyColorId: "baby-blue",
          sizes: ["S", "M"],
          variants: [{ id: 101 }, { id: 102 }],
        },
      ],
    });
  });

  it("returns an explicit retryable 503 when no catalog snapshot exists", async () => {
    mocks.getCatalogVariants.mockRejectedValue(
      new CatalogUnavailableError(new Date("2026-09-01T10:20:00.000Z")),
    );

    const response = await GET(
      new Request(
        "http://localhost/api/stores/store-1/catalog?action=variants&blueprintId=3851&printProviderId=52",
      ),
      { params: Promise.resolve({ id: "store-1" }) },
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect(await response.json()).toMatchObject({
      code: "PRINTIFY_CATALOG_REFRESH_PENDING",
      retryAt: "2026-09-01T10:20:00.000Z",
      retryable: true,
    });
  });
});
