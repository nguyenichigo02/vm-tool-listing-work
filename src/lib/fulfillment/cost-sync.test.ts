import { describe, expect, it } from "vitest";
import {
  doesInkhubSkuMatchFfmItem,
  extractInkhubOrderCodes,
  extractInkhubRecipient,
  isInkhubOrderFulfilledStatus,
  isSameRecipientForSplitOrder,
} from "./cost-sync";

describe("extractInkhubOrderCodes", () => {
  it("extracts both shopOrderLabel and Printify manual orderCode without dropping either", () => {
    const codes = extractInkhubOrderCodes({
      shopOrderLabel: "#MC7085",
      code: "26361138.6259",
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

describe("split-order matching (e.g. #TM39231 + 19831287.38989)", () => {
  it("matches recipient by normalized name + zip5 / phone / address1", () => {
    const rec = extractInkhubRecipient({
      shippingAddress: {
        name: "Tim Hester",
        phone: "18632893363",
        address1: "11011 Purple Martin Blvd",
        zip: "33579-1234",
      },
    });
    expect(
      isSameRecipientForSplitOrder(rec, {
        customerName: "Tim Hester",
        zip: "33579",
        phone: "863-289-3363",
        address1: "11011 Purple Martin Blvd",
      }),
    ).toBe(true);

    expect(
      isSameRecipientForSplitOrder(rec, {
        customerName: "Other Person",
        zip: "33579",
        phone: "863-289-3363",
        address1: "11011 Purple Martin Blvd",
      }),
    ).toBe(false);
  });

  it("matches InkHub split SKU (5V00L-PURPLE-XL) to FFM item color/size (Purple / XL)", () => {
    expect(
      doesInkhubSkuMatchFfmItem("5V00L-PURPLE-XL", {
        sku: "27668801110316540585",
        color: "Purple",
        size: "XL",
      }),
    ).toBe(true);

    expect(
      doesInkhubSkuMatchFfmItem("5V00L-PURPLE-XL", {
        sku: "28231133958214959028",
        color: "Heather Navy",
        size: "L",
      }),
    ).toBe(false);
  });
});
