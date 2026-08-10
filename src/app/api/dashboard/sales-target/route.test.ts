import { describe, expect, it } from "vitest";

import { parseSalesTargetRequest, parseSaveSalesTargetBody } from "./route";

describe("dashboard sales target request", () => {
  it("parses workspace and selected-store Month/Quarter requests", () => {
    expect(
      parseSalesTargetRequest(new URLSearchParams("periodType=MONTH&period=2026-08&shopId=")),
    ).toEqual({ periodType: "MONTH", period: "2026-08", shopId: null });
    expect(
      parseSalesTargetRequest(
        new URLSearchParams("periodType=QUARTER&period=2026-Q3&shopId=credential-1"),
      ),
    ).toEqual({ periodType: "QUARTER", period: "2026-Q3", shopId: "credential-1" });
  });

  it("rejects invalid or incomplete period requests", () => {
    expect(() => parseSalesTargetRequest(new URLSearchParams("period=2026-08"))).toThrow(
      "periodType and period required",
    );
    expect(() =>
      parseSalesTargetRequest(new URLSearchParams("periodType=YEAR&period=2026")),
    ).toThrow("Invalid period type");
    expect(() =>
      parseSalesTargetRequest(new URLSearchParams("periodType=MONTH&period=2026-Q3")),
    ).toThrow("Invalid month period");
    expect(() =>
      parseSalesTargetRequest(new URLSearchParams("periodType=QUARTER&period=2026-08")),
    ).toThrow("Invalid quarter period");
  });

  it("accepts only the target fields needed by PUT", () => {
    expect(
      parseSaveSalesTargetBody({
        periodType: "MONTH",
        period: "2026-08",
        shopId: "",
        targetAmount: "240000.00",
        tenantId: "attacker-controlled",
        currencyCode: "CAD",
        periodStart: "1999-01-01",
      }),
    ).toEqual({ periodType: "MONTH", period: "2026-08", shopId: null, targetAmount: "240000.00" });
  });

  it.each([null, {}, { periodType: "MONTH", period: "2026-08", targetAmount: 10 }])(
    "rejects malformed save body %j",
    (body) => {
      expect(() => parseSaveSalesTargetBody(body)).toThrow();
    },
  );
});
