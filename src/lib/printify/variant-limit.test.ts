import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertPrintifyVariantLimit,
  countSelectedAvailableCombinations,
  evaluatePrintifyVariantLimit,
  PRINTIFY_MAX_ENABLED_VARIANTS,
  PrintifyVariantLimitError,
} from "./variant-limit";

describe("Printify variant limit", () => {
  for (const selectedCount of [99, 100, 101, 106]) {
    it(`evaluates ${selectedCount} unique enabled variants`, () => {
      const ids = Array.from({ length: selectedCount }, (_, index) => selectedCount - index);
      const result = evaluatePrintifyVariantLimit([...ids, ids[0]]);

      assert.equal(result.selectedCount, selectedCount);
      assert.equal(result.limit, PRINTIFY_MAX_ENABLED_VARIANTS);
      assert.equal(result.exceeded, selectedCount > 100);
      assert.equal(result.excessCount, Math.max(0, selectedCount - 100));
      assert.deepEqual(
        result.enabledVariantIds,
        [...ids].sort((a, b) => a - b),
      );
    });
  }

  it("throws a typed actionable error above the limit", () => {
    assert.throws(
      () => assertPrintifyVariantLimit(Array.from({ length: 101 }, (_, index) => index + 1)),
      (error) =>
        error instanceof PrintifyVariantLimitError &&
        error.code === "PRINTIFY_VARIANT_LIMIT_EXCEEDED" &&
        error.selectedCount === 101 &&
        error.excessCount === 1,
    );
  });

  it("counts only selected sizes available for each color", () => {
    const count = countSelectedAvailableCombinations(
      [
        { id: "black", availableSizes: new Set(["S", "M"]) },
        { id: "pink", availableSizes: new Set(["S"]) },
      ],
      new Map([
        ["black", new Set(["S", "M"])],
        ["pink", new Set(["S", "M"])],
      ]),
    );

    assert.equal(count, 3);
  });
});
