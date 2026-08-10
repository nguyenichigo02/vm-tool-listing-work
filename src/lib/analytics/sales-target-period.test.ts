import { describe, expect, it } from "vitest";

import { normalizeSalesTargetPeriod } from "./sales-target-period";

describe("sales target period normalization", () => {
  it("normalizes an in-progress month and calculates days left after today", () => {
    expect(
      normalizeSalesTargetPeriod({
        periodType: "MONTH",
        period: "2026-08",
        today: "2026-08-07",
      }),
    ).toEqual({
      type: "MONTH",
      key: "2026-08",
      label: "Aug 2026",
      start: "2026-08-01",
      end: "2026-08-31",
      status: "in_progress",
      daysLeft: 24,
      effectiveTo: "2026-08-07",
    });
  });

  it("normalizes a quarter with exact calendar boundaries", () => {
    expect(
      normalizeSalesTargetPeriod({
        periodType: "QUARTER",
        period: "2026-Q3",
        today: "2026-08-07",
      }),
    ).toMatchObject({
      type: "QUARTER",
      key: "2026-Q3",
      label: "Q3 2026",
      start: "2026-07-01",
      end: "2026-09-30",
      status: "in_progress",
      daysLeft: 54,
      effectiveTo: "2026-08-07",
    });
  });

  it("marks past periods completed and queries the full period", () => {
    expect(
      normalizeSalesTargetPeriod({
        periodType: "MONTH",
        period: "2026-07",
        today: "2026-08-07",
      }),
    ).toMatchObject({
      status: "completed",
      daysLeft: 0,
      effectiveTo: "2026-07-31",
    });
  });

  it("marks future periods upcoming without a Shopify query end", () => {
    expect(
      normalizeSalesTargetPeriod({
        periodType: "QUARTER",
        period: "2026-Q4",
        today: "2026-08-07",
      }),
    ).toMatchObject({
      status: "upcoming",
      daysLeft: null,
      effectiveTo: null,
    });
  });

  it("handles leap-year February and year boundaries", () => {
    expect(
      normalizeSalesTargetPeriod({
        periodType: "MONTH",
        period: "2028-02",
        today: "2028-01-01",
      }),
    ).toMatchObject({ start: "2028-02-01", end: "2028-02-29" });
    expect(
      normalizeSalesTargetPeriod({
        periodType: "QUARTER",
        period: "2026-Q1",
        today: "2026-04-01",
      }),
    ).toMatchObject({ start: "2026-01-01", end: "2026-03-31", status: "completed" });
    expect(
      normalizeSalesTargetPeriod({
        periodType: "QUARTER",
        period: "2026-Q4",
        today: "2027-01-01",
      }),
    ).toMatchObject({ start: "2026-10-01", end: "2026-12-31", status: "completed" });
  });

  it("rejects invalid keys for each period type", () => {
    expect(() =>
      normalizeSalesTargetPeriod({ periodType: "MONTH", period: "2026-13", today: "2026-01-01" }),
    ).toThrow("Invalid month period");
    expect(() =>
      normalizeSalesTargetPeriod({ periodType: "MONTH", period: "2026-Q3", today: "2026-01-01" }),
    ).toThrow("Invalid month period");
    expect(() =>
      normalizeSalesTargetPeriod({ periodType: "QUARTER", period: "2026-Q5", today: "2026-01-01" }),
    ).toThrow("Invalid quarter period");
    expect(() =>
      normalizeSalesTargetPeriod({ periodType: "QUARTER", period: "2026-08", today: "2026-01-01" }),
    ).toThrow("Invalid quarter period");
  });
});
