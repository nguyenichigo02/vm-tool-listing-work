import { describe, expect, it } from "vitest";

import { parseSalesTargetAmount } from "./sales-target-amount";

describe("sales target amount parser", () => {
  it.each(["1", "100.5", "0.01", "24.90"])("accepts %s", (value) => {
    expect(parseSalesTargetAmount(value).toString()).toBe(Number(value).toString());
  });

  it.each(["0", "0.00", "-1", "1.001", "1e3", "", "   ", "abc", "NaN", "Infinity", "1 ", " 1"])(
    "rejects %s",
    (value) => {
      expect(() => parseSalesTargetAmount(value)).toThrow("Target amount");
    },
  );

  it("rejects non-string values from an untrusted request body", () => {
    expect(() => parseSalesTargetAmount(100)).toThrow("Target amount");
    expect(() => parseSalesTargetAmount(null)).toThrow("Target amount");
  });
});
