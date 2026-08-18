import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { CachedVariant } from "@/lib/printify/variant-catalog";
import { evaluateDraftVariantPreflight, selectionFingerprint } from "./variant-preflight";

function cached(
  variantId: number,
  colorName: string,
  size: string,
  isAvailable: boolean,
): CachedVariant {
  return {
    variantId,
    colorName,
    colorHex: null,
    size,
    sku: null,
    costCents: 0,
    isAvailable,
  };
}

describe("draft variant preflight", () => {
  it("counts only selected available per-color combinations", () => {
    const result = evaluateDraftVariantPreflight({
      variants: [
        cached(1, "Black", "S", true),
        cached(2, "Black", "5XL", true),
        cached(3, "Pink", "S", true),
        cached(4, "Pink", "5XL", false),
      ],
      selectedColorNames: ["Black", "Pink"],
      enabledSizes: ["S", "5XL"],
      enabledSizesByColor: {
        Black: ["S", "5XL"],
        Pink: ["S", "5XL"],
      },
    });

    assert.equal(result.selectedCount, 3);
    assert.equal(result.exceeded, false);
    assert.deepEqual(result.enabledVariantIds, [1, 2, 3]);
  });

  it("uses the global size selection when no per-color map exists", () => {
    const result = evaluateDraftVariantPreflight({
      variants: [
        cached(11, "Black", "S", true),
        cached(12, "Black", "M", true),
        cached(13, "White", "S", true),
      ],
      selectedColorNames: ["Black"],
      enabledSizes: ["M"],
      enabledSizesByColor: null,
    });

    assert.deepEqual(result.enabledVariantIds, [12]);
  });

  it("reports the exact 106-row production-shaped overflow", () => {
    const variants = Array.from({ length: 106 }, (_, index) =>
      cached(index + 1, `Color ${Math.floor(index / 9)}`, `Size ${index % 9}`, true),
    );
    const selectedColorNames = [...new Set(variants.map((variant) => variant.colorName))];

    const result = evaluateDraftVariantPreflight({
      variants,
      selectedColorNames,
      enabledSizes: [...new Set(variants.map((variant) => variant.size))],
      enabledSizesByColor: null,
    });

    assert.equal(result.selectedCount, 106);
    assert.equal(result.limit, 100);
    assert.equal(result.excessCount, 6);
    assert.equal(result.exceeded, true);
  });

  it("creates a stable SHA-256 fingerprint for the same IDs in any order", () => {
    const first = selectionFingerprint([3, 1, 2, 2]);
    const second = selectionFingerprint([2, 3, 1]);

    assert.equal(first, second);
    assert.match(first, /^[a-f0-9]{64}$/);
  });
});
