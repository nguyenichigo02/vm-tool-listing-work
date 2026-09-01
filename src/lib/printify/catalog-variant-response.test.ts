import { describe, expect, it } from "vitest";
import {
  type CatalogVariantRefreshPendingError,
  readCatalogVariantResponse,
} from "./catalog-variant-response";

describe("catalog variant response parsing", () => {
  it("rejects a failed API response instead of translating it to an empty color list", async () => {
    const response = Response.json(
      { error: "Printify Merchant account cooldown is active." },
      { status: 500 },
    );

    await expect(readCatalogVariantResponse(response)).rejects.toThrow(
      "Printify Merchant account cooldown is active.",
    );
  });

  it("keeps stale catalog metadata with the cached color groups", async () => {
    const response = Response.json({
      variantGroups: [
        {
          color: "Baby Blue",
          colorHex: "#89CFF0",
          printifyColorId: "baby-blue",
          sizes: ["S", "M"],
          variants: [],
        },
      ],
      freshness: "stale",
      fetchedAt: "2026-08-10T02:22:40.359Z",
    });

    await expect(readCatalogVariantResponse(response)).resolves.toEqual({
      variantGroups: [
        {
          color: "Baby Blue",
          colorHex: "#89CFF0",
          printifyColorId: "baby-blue",
          sizes: ["S", "M"],
          variants: [],
        },
      ],
      freshness: "stale",
      fetchedAt: "2026-08-10T02:22:40.359Z",
    });
  });

  it("preserves retry metadata for a catalog refresh pending response", async () => {
    const response = Response.json(
      {
        error: "Printify Catalog is temporarily unavailable and no cached snapshot exists.",
        code: "PRINTIFY_CATALOG_REFRESH_PENDING",
        retryAt: "2026-09-01T10:20:00.000Z",
        retryable: true,
      },
      { status: 503, headers: { "Retry-After": "30" } },
    );

    await expect(readCatalogVariantResponse(response)).rejects.toMatchObject({
      name: "CatalogVariantRefreshPendingError",
      retryAfterMs: 30_000,
      retryAt: "2026-09-01T10:20:00.000Z",
    } satisfies Partial<CatalogVariantRefreshPendingError>);
  });
});
