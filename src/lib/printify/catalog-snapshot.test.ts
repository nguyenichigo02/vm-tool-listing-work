import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CATALOG_FRESH_TTL_MS,
  CATALOG_STALE_TTL_MS,
  classifyCatalogSnapshot,
  hashCatalogVariants,
  normalizeCatalogVariants,
} from "./catalog-snapshot";
import type { CatalogSnapshotVariant } from "./catalog-types";

function variant(id: number): CatalogSnapshotVariant {
  return {
    id,
    title: id === 1 ? "Black / S" : "White / M",
    options: id === 1 ? { size: "S", color: "Black" } : { color: "White", size: "M" },
    placeholders: [
      {
        position: "front",
        height: 3_000,
        width: 3_000,
        images: [
          {
            id: `image-${id}`,
            name: "art",
            type: "image/png",
            height: 3_000,
            width: 3_000,
            x: 0.5,
            y: 0.5,
            scale: 1,
            angle: 0,
          },
        ],
      },
    ],
  };
}

test("normalization makes hashes stable across provider ordering", () => {
  const a = normalizeCatalogVariants([variant(2), variant(1)]);
  const b = normalizeCatalogVariants([variant(1), variant(2)]);
  assert.deepEqual(a, b);
  assert.equal(hashCatalogVariants(a), hashCatalogVariants(b));
});

test("normalization accepts catalog placeholders without images", () => {
  const input = {
    ...variant(1),
    placeholders: [{ position: "front", height: 3_000, width: 3_000 }],
  };

  const [normalized] = normalizeCatalogVariants([input]);

  assert.deepEqual(normalized?.placeholders[0]?.images, []);
});

test("freshness boundaries are exact", () => {
  const now = new Date("2026-08-11T08:00:00.000Z");
  assert.equal(
    classifyCatalogSnapshot(new Date(now.getTime() - CATALOG_FRESH_TTL_MS), now),
    "fresh",
  );
  assert.equal(
    classifyCatalogSnapshot(new Date(now.getTime() - CATALOG_FRESH_TTL_MS - 1), now),
    "stale",
  );
  assert.equal(
    classifyCatalogSnapshot(new Date(now.getTime() - CATALOG_STALE_TTL_MS), now),
    "stale",
  );
  assert.equal(
    classifyCatalogSnapshot(new Date(now.getTime() - CATALOG_STALE_TTL_MS - 1), now),
    "emergency-stale",
  );
});
