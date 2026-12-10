import { describe, expect, it } from "vitest";
import { extractInkhubOrderCodes, isInkhubOrderFulfilledStatus } from "./cost-sync";

describe("extractInkhubOrderCodes", () => {
  it("extracts both shopOrderLabel and Printify manual orderCode without dropping either", () => {
    const codes = extractInkhubOrderCodes({
      shopOrderLabel: "#MC7085",
      orderCode: "26361138.6259",
      externalId: "26361138.6259",
      metadata: { app_order_id: "26361138.6259" },
    });
    expect(codes).toEqual(["MC7085", "26361138.6259"]);
  });

  it("extracts metadata identifiers when top-level fields are empty", () => {
    const codes = extractInkhubOrderCodes({
      metadata: {
        label: "#TM39281",
        external_id: "17609997.36244",
      },
    });
    expect(codes).toEqual(["TM39281", "17609997.36244"]);
  });
});

describe("isInkhubOrderFulfilledStatus", () => {
  it("does not treat processing/pending/on-hold orders as FF_DONE", () => {
    expect(isInkhubOrderFulfilledStatus("processing")).toBe(false);
    expect(isInkhubOrderFulfilledStatus("pending")).toBe(false);
    expect(isInkhubOrderFulfilledStatus("on-hold")).toBe(false);
    expect(isInkhubOrderFulfilledStatus("partial")).toBe(false);
  });

  it("treats printing/in-production/fulfilled/shipped orders as FF_DONE", () => {
    expect(isInkhubOrderFulfilledStatus("Printing")).toBe(true);
    expect(isInkhubOrderFulfilledStatus("in-production")).toBe(true);
    expect(isInkhubOrderFulfilledStatus("fulfilled")).toBe(true);
    expect(isInkhubOrderFulfilledStatus("shipped")).toBe(true);
  });
});
