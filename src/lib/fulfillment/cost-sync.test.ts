import { describe, expect, it } from "vitest";
import {
  doesInkhubSkuMatchFfmItem,
  extractInkhubOrderCodes,
  extractInkhubRecipient,
  extractMerchizeOrderCosts,
  extractMerchizeOrderIdentifiers,
  extractMerchizeRecipient,
  extractMerchizeTracking,
  isInkhubOrderFulfilledStatus,
  isMerchizeOrderCancelled,
  isMerchizeOrderFulfilled,
  isSameRecipientForSplitOrder,
  reconcileInkhubLineCosts,
  resolveMerchizeOrdersListUrl,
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

describe("Merchize direct order matching (e.g. #RK-42996-44453 | #TM39329*)", () => {
  it("extracts Merchize code and normalizes external_number stripping # and trailing *", () => {
    const ids = extractMerchizeOrderIdentifiers({
      code: "RK-42996-44453",
      external_number: "#TM39329*",
    });
    expect(ids.merchizeCode).toBe("RK-42996-44453");
    expect(ids.matchCodes).toEqual(["TM39329", "RK-42996-44453"]);
  });

  it("extracts nested billing summary costs and tracking from fulfillments", () => {
    const mo = {
      code: "RK-42996-44453",
      external_number: "#TM39329*",
      status: "open",
      financial_status: "paid",
      fulfillment_status: "fulfilled",
      billing_summary: {
        total_fulfillment_cost: 38.97,
        total_base_cost: 23.45,
        total_shipping_cost: 14.23,
        total_import_tax: 0.4,
        total_shipping_peak_season_surcharge: 0.9,
      },
      fulfillments: [
        {
          code: "RK-42996-44453-F1",
          tracking_info: { number: "9200190415641404056780" },
        },
      ],
    };

    expect(extractMerchizeOrderCosts(mo)).toEqual({
      base: 23.45,
      shipping: 14.23,
      total: 38.97,
    });
    expect(extractMerchizeTracking(mo)).toBe("9200190415641404056780");
    expect(isMerchizeOrderFulfilled(mo)).toBe(true);
    expect(isMerchizeOrderCancelled(mo)).toBe(false);
  });

  it("matches Merchize direct order to parent Shopify order by recipient fallback", () => {
    const rec = extractMerchizeRecipient({
      shipping_address: {
        full_name: "Paula Perry",
        address1: "10525 Lipan Trail",
        city: "Fort Worth",
        province: "TX",
        zip: "76108",
        phone: "+1 817-980-3976",
      },
    });
    expect(
      isSameRecipientForSplitOrder(rec, {
        customerName: "Paula Perry",
        zip: "76108",
        phone: "8179803976",
        address1: "10525 Lipan Trail",
      }),
    ).toBe(true);
  });

  it("extracts official Merchize list-orders-invoice fulfillment_cost + charges - refunds", () => {
    const invoice = {
      code: "RK-42996-44453",
      external_number: "#TM39329*",
      fulfillment_cost: {
        fulfillment_cost: 23.45,
        shipping_cost: 14.23,
        amount: 38.97,
        status: "paid",
        paid_at: "2026-12-11T05:00:00.000Z",
      },
      fulfillment_charge: [{ amount: 1.0 }],
      fulfillment_refund: [{ amount: 0.5 }],
    };

    expect(extractMerchizeOrderCosts(invoice)).toEqual({
      base: 23.45,
      shipping: 14.23,
      total: 39.47,
    });
    expect(isMerchizeOrderFulfilled(invoice)).toBe(true);
  });

  it("resolves Merchize store Base URL to /order/external/orders/list-orders-invoice automatically", () => {
    expect(resolveMerchizeOrdersListUrl("https://bo-group-1-1.merchize.com/jtm8idz/bo-api")).toBe(
      "https://bo-group-1-1.merchize.com/jtm8idz/bo-api/order/external/orders/list-orders-invoice",
    );
    expect(
      resolveMerchizeOrdersListUrl(
        "https://bo-group-1-1.merchize.com/jtm8idz/bo-api/order/external/orders/list/",
      ),
    ).toBe(
      "https://bo-group-1-1.merchize.com/jtm8idz/bo-api/order/external/orders/list-orders-invoice",
    );
  });

  it("allocates full InkHub order cost ($32.49) when 3 InkHub items map to 1 FFM line (e.g. 19831287.38403)", () => {
    const map = new Map([["item-1", { base: 7.5, ship: 2.41, total: 9.91 }]]);
    reconcileInkhubLineCosts({
      matchedIds: ["item-1"],
      inkItemCount: 3,
      lineCostByItemId: map,
      orderTotalCents: 3249,
      orderFulfillmentCents: 2450,
      orderShippingCents: 799,
    });
    expect(map.get("item-1")).toEqual({ base: 24.5, ship: 7.99, total: 32.49 });
  });
});
