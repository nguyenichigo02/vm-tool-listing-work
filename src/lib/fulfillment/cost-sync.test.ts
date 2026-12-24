import { FfmItemStatus, FfmOrderKind } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  buildMergedIntoTag,
  doesInkhubSkuMatchFfmItem,
  extractInkhubOrderCodes,
  extractInkhubRecipient,
  extractMerchizeOrderCosts,
  extractMerchizeOrderIdentifiers,
  extractMerchizeRecipient,
  extractMerchizeTracking,
  extractMergedIntoOrderNorm,
  isInkhubOrderFulfilledStatus,
  isMerchizeInvoiceDuplicateOfInkhub,
  isMerchizeOrderCancelled,
  isMerchizeOrderFulfilled,
  isMerchizeSpecialtyItem,
  isOpenSplitTargetItem,
  isSameRecipientForSplitOrder,
  isSplitOrderDateCompatible,
  matchInkhubItemsToFfmItems,
  matchLeftoverInkhubItemsToSiblingOrders,
  reconcileInkhubLineCosts,
  resolveMerchizeOrdersListUrl,
  selectBestFfmOrderForInkhub,
  selectMerchizeTargetItems,
  stripMerchizeOrderIdTags,
  stripMergedIntoTag,
  stripMissingItemSyncNote,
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

describe("cross-factory isolation & self-healing (e.g. #TM38408 + RN-98636-48336)", () => {
  it("prefers NORMAL parent order #TM38408 over child orders in selectBestFfmOrderForInkhub", () => {
    const reship = {
      id: "ord-reship",
      storeCode: "TM",
      orderCodeNorm: "RN-98636-48336",
      manualOrderCode: "TM38408",
      orderKind: FfmOrderKind.RESHIP,
    };
    const normal = {
      id: "ord-normal",
      storeCode: "TM",
      orderCodeNorm: "TM38408",
      manualOrderCode: null,
      orderKind: FfmOrderKind.NORMAL,
    };
    const map = new Map([["TM38408", [reship, normal]]]);
    const picked = selectBestFfmOrderForInkhub({
      codeNorms: ["TM38408"],
      mappedStore: "TM",
      ordersByOwnCode: map,
    });
    expect(picked?.id).toBe("ord-normal");
  });

  it("matches #TM38408 3 Beeful Sport Grey/L items, reclaims hijacked MERCHIZE_API hoodies, and leaves 11oz Mug untouched", () => {
    const inkItems = [
      { SKU: "18500-SPORT GREY-L" },
      { SKU: "18000-SPORT GREY-L" },
      { SKU: "18500-SPORT GREY-L" },
    ];
    const ffmItems = [
      {
        id: "hoodie-1",
        sku: "20224640550596512126",
        color: "Sport Grey",
        size: "L",
        parsedTitle: "Frost Stitch Hoodie",
        status: FfmItemStatus.TRACKING_UPDATED,
        factoryCode: "BEEFUL",
        costSource: "INKHUB",
        imageUrl: null,
      },
      {
        id: "mug-2",
        sku: null,
        color: "Pink",
        size: "None Custom",
        parsedTitle: "Quilt Days Are Productive Days 11oz Mug",
        status: FfmItemStatus.FF_DONE,
        factoryCode: "MERCHIZE",
        costSource: "MERCHIZE_API",
        imageUrl: null,
      },
      {
        id: "sweat-3",
        sku: "15860269539393268286",
        color: "Sport Grey",
        size: "L",
        parsedTitle: "Quilting Snowman Sweatshirt",
        status: FfmItemStatus.FF_DONE,
        factoryCode: "MERCHIZE",
        costSource: "MERCHIZE_API",
        imageUrl: null,
      },
      {
        id: "hoodie-4",
        sku: "20440073044732102662",
        color: "Sport Grey",
        size: "L",
        parsedTitle: "Made with Love Hoodie",
        status: FfmItemStatus.FF_DONE,
        factoryCode: "MERCHIZE",
        costSource: "MERCHIZE_API",
        imageUrl: null,
      },
    ];

    const res = matchInkhubItemsToFfmItems({
      inkItems,
      ffmItems,
      inkFactoryCode: "BEEFUL",
    });

    expect(res.matchedIds).toEqual(["hoodie-1", "sweat-3", "hoodie-4"]);
    expect([...res.reclaimedIds]).toEqual(["sweat-3", "hoodie-4"]);
    expect(res.matchedIds).not.toContain("mug-2");

    const costMap = new Map<
      string,
      { base: number | null; ship: number | null; total: number | null }
    >();
    reconcileInkhubLineCosts({
      matchedIds: res.matchedIds,
      inkItemCount: inkItems.length,
      lineCostByItemId: costMap,
      orderTotalCents: 4797,
      orderFulfillmentCents: 3897,
      orderShippingCents: 900,
    });
    const sumTotal =
      (costMap.get("hoodie-1")?.total ?? 0) +
      (costMap.get("sweat-3")?.total ?? 0) +
      (costMap.get("hoodie-4")?.total ?? 0);
    expect(Math.round(sumTotal * 100)).toBe(4797);
  });

  it("still matches 19831287.38403 Pay For Replacement Order (1 FFM line vs 3 InkHub shirts)", () => {
    const res = matchInkhubItemsToFfmItems({
      inkItems: [
        { SKU: "2400-BLACK-L" },
        { SKU: "3001-HEATHER TEAM PURPLE-L" },
        { SKU: "3001-HEATHER NAVY-L" },
      ],
      ffmItems: [
        {
          id: "rep-1",
          sku: null,
          color: null,
          size: null,
          parsedTitle: "Pay For Replacement Order",
          status: FfmItemStatus.TRACKING_UPDATED,
          factoryCode: "BEEFUL",
          costSource: "INKHUB",
          imageUrl: null,
        },
      ],
      inkFactoryCode: "BEEFUL",
    });
    expect(res.matchedIds).toEqual(["rep-1"]);
  });

  it("selectMerchizeTargetItems targets ONLY the 11oz Mug on #TM38408 even before InkHub runs", () => {
    const allItems = [
      {
        id: "h1",
        parsedTitle: "Frost Stitch Hoodie",
        factoryCode: null,
        status: FfmItemStatus.NEW,
      },
      {
        id: "m2",
        parsedTitle: "Quilt Days Are Productive Days 11oz Mug",
        factoryCode: null,
        status: FfmItemStatus.NEW,
      },
      {
        id: "s3",
        parsedTitle: "Quilting Snowman Sweatshirt",
        factoryCode: null,
        status: FfmItemStatus.NEW,
      },
      {
        id: "h4",
        parsedTitle: "Made with Love Hoodie",
        factoryCode: null,
        status: FfmItemStatus.NEW,
      },
    ];
    const picked = selectMerchizeTargetItems({
      orderCodeNorm: "TM38408",
      allOrderItems: allItems,
      candidateItems: allItems,
    });
    expect(picked.map((x) => x.id)).toEqual(["m2"]);
  });

  it("selectMerchizeTargetItems still targets BOTH Christmas Duo items on #TM39329", () => {
    const allItems = [
      { id: "d1", parsedTitle: "Christmas Duo", factoryCode: null, status: FfmItemStatus.NEW },
      { id: "d2", parsedTitle: "Christmas Duo", factoryCode: null, status: FfmItemStatus.NEW },
    ];
    const picked = selectMerchizeTargetItems({
      orderCodeNorm: "TM39329",
      allOrderItems: allItems,
      candidateItems: allItems,
    });
    expect(picked.map((x) => x.id)).toEqual(["d1", "d2"]);
  });

  it("stripMerchizeOrderIdTags removes only Merchize Order ID tags while keeping other notes", () => {
    expect(stripMerchizeOrderIdTags("Order ID: RN-98636-48336")).toBeNull();
    expect(stripMerchizeOrderIdTags("Order ID: RN-98636-48336 | Note xưởng")).toBe("Note xưởng");
    expect(stripMerchizeOrderIdTags("Order ID: 19831287.38989")).toBe("Order ID: 19831287.38989");
  });

  it("isOpenSplitTargetItem includes unassigned TRACKING_UPDATED item missing cost (e.g. #TM38417 The Stitcher Lady V-neck)", () => {
    expect(
      isOpenSplitTargetItem({
        status: FfmItemStatus.TRACKING_UPDATED,
        factoryCode: null,
        totalCost: null,
        factoryNote: null,
      }),
    ).toBe(true);

    // Already assigned to Merchize with cost -> NEVER treated as open split target
    expect(
      isOpenSplitTargetItem({
        status: FfmItemStatus.TRACKING_UPDATED,
        factoryCode: "MERCHIZE",
        totalCost: 11.81,
        factoryNote: null,
      }),
    ).toBe(false);

    // Already tagged with another split Order ID -> NEVER treated as open split target
    expect(
      isOpenSplitTargetItem({
        status: FfmItemStatus.FF_DONE,
        factoryCode: null,
        totalCost: null,
        factoryNote: "Order ID: 19831287.38734",
      }),
    ).toBe(false);
  });

  it("extractMerchizeOrderIdentifiers normalizes #TM38421re* to include base order TM38421", () => {
    const ids = extractMerchizeOrderIdentifiers({
      code: "RD-55686-33832",
      external_number: "#TM38421re*",
    });
    expect(ids.merchizeCode).toBe("RD-55686-33832");
    expect(ids.matchCodes).toContain("TM38421");
    expect(ids.matchCodes).toContain("RD-55686-33832");
  });

  it("selectMerchizeTargetItems allocates RD-55686-33832 ($30.74) onto the 6 uncosted Ornaments/Suncatchers on #TM38421 without overwriting Blind Box ($46.79) or CKF Tote Bag", () => {
    const allItems = [
      {
        id: "orn-1",
        parsedTitle: "States Of Quilt Ornament",
        factoryCode: "MERCHIZE",
        status: FfmItemStatus.TRACKING_UPDATED,
        totalCost: null,
        factoryNote: "Order ID: RK-68893-77575",
      },
      {
        id: "tote-2",
        parsedTitle: "Blue Ocean Sunflower Quilted Tote Bag",
        factoryCode: "CKF",
        status: FfmItemStatus.TRACKING_UPDATED,
        totalCost: 18.19,
        factoryNote: null,
      },
      {
        id: "orn-3",
        parsedTitle: "USA Star Flag Ornament",
        factoryCode: null,
        status: FfmItemStatus.TRACKING_UPDATED,
        totalCost: null,
        factoryNote: null,
      },
      {
        id: "orn-4",
        parsedTitle: "Sewing Christmas Tree Ornament",
        factoryCode: null,
        status: FfmItemStatus.TRACKING_UPDATED,
        totalCost: null,
        factoryNote: null,
      },
      {
        id: "sun-5",
        parsedTitle: "Sewing Machine Cat Suncatcher",
        factoryCode: null,
        status: FfmItemStatus.TRACKING_UPDATED,
        totalCost: null,
        factoryNote: null,
      },
      {
        id: "sun-6",
        parsedTitle: "Personalized Treadle Sewing Machine Suncatcher",
        factoryCode: null,
        status: FfmItemStatus.TRACKING_UPDATED,
        totalCost: null,
        factoryNote: null,
      },
      {
        id: "sun-7",
        parsedTitle: "Quilted Sunflower Field Suncatcher",
        factoryCode: null,
        status: FfmItemStatus.TRACKING_UPDATED,
        totalCost: null,
        factoryNote: null,
      },
      {
        id: "box-8",
        parsedTitle: "ThreadsMuse Limited Edition Blind Box",
        factoryCode: "MERCHIZE",
        status: FfmItemStatus.TRACKING_UPDATED,
        totalCost: 46.79,
        factoryNote: "Order ID: RK-68893-77575 | Order ID: RK-62736-53768",
      },
    ];

    const picked = selectMerchizeTargetItems({
      orderCodeNorm: "TM38421",
      allOrderItems: allItems,
      candidateItems: allItems.filter((x) => x.factoryCode !== "CKF"),
      merchizeCode: "RD-55686-33832",
    });

    expect(picked.map((x) => x.id)).toEqual(["orn-1", "orn-3", "orn-4", "sun-5", "sun-6", "sun-7"]);
    expect(picked.map((x) => x.id)).not.toContain("tote-2");
    expect(picked.map((x) => x.id)).not.toContain("box-8");
  });

  it("Pass 1 reclaims uncosted White/2XL from mis-routed Printify instead of stealing White/S (e.g. #TM39041)", () => {
    const res = matchInkhubItemsToFfmItems({
      inkItems: [{ SKU: "3001-ATHLETIC HEATHER-XL" }, { SKU: "3001-WHITE-2XL" }],
      ffmItems: [
        {
          id: "row-1-xl",
          sku: "23206275922367989318",
          color: "Athletic Heather",
          size: "XL",
          parsedTitle: "Christmas Patchwork Star T-shirt",
          status: FfmItemStatus.TRACKING_UPDATED,
          factoryCode: "BEEFUL",
          costSource: "INKHUB",
          totalCost: 10.39,
          imageUrl: null,
        },
        {
          id: "row-2-azalea",
          sku: "34130377406413347207",
          color: "Azalea",
          size: "2XL",
          parsedTitle: "Fabric Temptation Lady V-neck",
          status: FfmItemStatus.TRACKING_UPDATED,
          factoryCode: "PRINTIFY",
          costSource: "INKHUB",
          totalCost: 31.41,
          imageUrl: null,
        },
        {
          id: "row-3-white-s",
          sku: "34708919141997846127",
          color: "White",
          size: "S",
          parsedTitle: "I'M OK Lady V-neck",
          status: FfmItemStatus.TRACKING_UPDATED,
          factoryCode: "BEEFUL",
          costSource: "INKHUB",
          totalCost: 12.26,
          imageUrl: null,
        },
        {
          id: "row-4-white-2xl",
          sku: "29233111345317420027",
          color: "White",
          size: "2XL",
          parsedTitle: "Christmas Patchwork Star T-shirt",
          status: FfmItemStatus.FF_DONE,
          factoryCode: "PRINTIFY",
          costSource: null,
          totalCost: null,
          imageUrl: null,
        },
      ],
      inkFactoryCode: "BEEFUL",
    });

    expect(res.matchedIds).toEqual(["row-1-xl", "row-4-white-2xl"]);
    expect([...res.reclaimedIds]).toEqual(["row-4-white-2xl"]);
    expect(res.matchedIds).not.toContain("row-3-white-s");

    expect(
      isOpenSplitTargetItem(
        {
          status: FfmItemStatus.FF_DONE,
          factoryCode: "PRINTIFY",
          totalCost: null,
          factoryNote: null,
        },
        "PRINTIFY",
      ),
    ).toBe(true);
  });
});

describe("stripMissingItemSyncNote", () => {
  it("strips standalone missing-item sync warning and returns null", () => {
    expect(
      stripMissingItemSyncNote("Thiếu item trên InkHub (4/5) — kiểm tra SKU/Printify"),
    ).toBeNull();
  });

  it("preserves unrelated factory notes while stripping missing-item sync warning", () => {
    expect(
      stripMissingItemSyncNote(
        "Thiếu item trên InkHub (4/5) — kiểm tra SKU/Printify | Col D: mail doi mau ao",
      ),
    ).toBe("Col D: mail doi mau ao");
    expect(
      stripMissingItemSyncNote(
        "Order ID: 19831287.38989 | Thiếu item trên InkHub (2/3) — kiểm tra SKU/Printify",
      ),
    ).toBe("Order ID: 19831287.38989");
    expect(stripMissingItemSyncNote("Khach bao doi size")).toBe("Khach bao doi size");
    expect(stripMissingItemSyncNote(null)).toBeNull();
  });
});

describe("extractInkhubRecipient with InkHub v2 top-level addressTo", () => {
  it("extracts recipient name, zip, phone, and address from top-level addressTo (camelCase & snake_case)", () => {
    const recCamel = extractInkhubRecipient({
      code: "19831287.39083",
      addressTo: {
        firstName: "Jim",
        lastName: "Langford",
        phone: "00000000",
        address1: "614 W. Caballero Cir",
        city: "Mesa",
        region: "AZ",
        zip: "85201",
        country: "US",
      },
    });
    expect(recCamel).toEqual({
      customerName: "jim langford",
      zip5: "85201",
      phoneDigits: "00000000",
      address1: "614 w. caballero cir",
    });

    const recSnake = extractInkhubRecipient({
      code: "19831287.39070",
      addressTo: {
        first_name: "Teresa",
        last_name: "Schneiter",
        phone: "14192032436",
        address1: "450 709",
        city: "Ohio City",
        region: "OH",
        zip: "45874",
      },
    });
    expect(
      isSameRecipientForSplitOrder(recSnake, {
        customerName: "Teresa Schneiter",
        zip: "45874",
        phone: "14192032436",
        address1: "450 State Route 709",
      }),
    ).toBe(true);
  });

  it("matches recipient with middle initial difference when zip matches", () => {
    const rec = extractInkhubRecipient({
      addressTo: {
        firstName: "Judith",
        lastName: "Zeiss",
        zip: "85367",
      },
    });
    expect(
      isSameRecipientForSplitOrder(rec, {
        customerName: "Judith A Zeiss",
        zip: "85367-1234",
        phone: null,
        address1: "123 Main St",
      }),
    ).toBe(true);
  });

  it("matches tote dimension-first SKU and slash-color raglan SKU", () => {
    expect(
      doesInkhubSkuMatchFfmItem('Q1300-18" X 14" X 4.5"-NATURAL', {
        sku: "23329267552625978270",
        color: "Natural",
        size: '18" x 14" x 4.5"',
      }),
    ).toBe(true);

    expect(
      doesInkhubSkuMatchFfmItem("3200-WHITE/ RED-XL", {
        sku: "24386129554865607799",
        color: "White / Red",
        size: "XL",
      }),
    ).toBe(true);
  });
});

describe("Merchize cancelled & replacement order detection across all stores", () => {
  it("detects 'Canceled production' and other cancel/refund statuses in isMerchizeOrderCancelled", () => {
    expect(isMerchizeOrderCancelled({ status: "Canceled production" })).toBe(true);
    expect(isMerchizeOrderCancelled({ fulfillment_status: "canceled_production" })).toBe(true);
    expect(isMerchizeOrderCancelled({ status: "Cancelled" })).toBe(true);
    expect(isMerchizeOrderCancelled({ status: "Shipping" })).toBe(false);
  });

  it("maps replacement suffixes (r, rs, re, -1) across TM, TLL, and numeric YM order codes", () => {
    const tmReplace = extractMerchizeOrderIdentifiers({
      code: "RQ-35364-25257",
      external_number: "TM38481r",
    });
    expect(tmReplace.merchizeCode).toBe("RQ-35364-25257");
    expect(tmReplace.matchCodes).toContain("TM38481");

    const ymReplace = extractMerchizeOrderIdentifiers({
      code: "RQ-11111-22222",
      external_number: "#31965r",
    });
    expect(ymReplace.matchCodes).toContain("31965");

    const tllReplace = extractMerchizeOrderIdentifiers({
      code: "RQ-33333-44444",
      external_number: "TLL3109rs",
    });
    expect(tllReplace.matchCodes).toContain("TLL3109");
  });
});

describe("same-address combined order reconciliation (e.g. #TM39575 merged into #TM39572)", () => {
  it("parses, builds, and strips 'Gộp vào: #TM39572' tags cleanly", () => {
    expect(buildMergedIntoTag("#TM39572")).toBe("Gộp vào: #TM39572");
    expect(buildMergedIntoTag("TM39572")).toBe("Gộp vào: #TM39572");
    expect(extractMergedIntoOrderNorm("Gộp vào: #TM39572 | Note khác")).toBe("TM39572");
    expect(stripMergedIntoTag("Gộp vào: #TM39572 | Note khác")).toBe("Note khác");
    expect(stripMergedIntoTag("Gộp vào: #TM39572")).toBeNull();
  });

  it("auto-matches leftover InkHub item (18500-BLACK-XL) from #TM39572 onto same-address #TM39575 and splits combined cost without double-counting", () => {
    const orderDate = new Date("2026-12-13T13:20:00Z");
    const mainOrder = {
      id: "ord-39572",
      storeCode: "TM",
      orderCode: "#TM39572",
      orderCodeNorm: "TM39572",
      orderKind: FfmOrderKind.NORMAL,
      orderDate,
      customerName: "Karen Priestley",
      zip: "01749",
      phone: null,
      address1: "123 Main St",
      items: [
        {
          id: "t1",
          sku: "18360219174558965595",
          color: "White",
          size: "XL",
          parsedTitle: "Minimalist Sewing T-shirt",
          status: FfmItemStatus.NEW,
          factoryCode: null,
          costSource: null,
          totalCost: null,
          imageUrl: null,
          factoryNote: null,
          trackingNumber: null,
        },
        {
          id: "t2",
          sku: "13730969284805506577",
          color: "Dark Grey Heather",
          size: "XL",
          parsedTitle: "Dream World Quilting T-shirt",
          status: FfmItemStatus.NEW,
          factoryCode: null,
          costSource: null,
          totalCost: null,
          imageUrl: null,
          factoryNote: null,
          trackingNumber: null,
        },
        {
          id: "t3",
          sku: "21870476798899694928",
          color: "Heather Mauve",
          size: "XL",
          parsedTitle: "Quilting Feeds My Soul T-shirt",
          status: FfmItemStatus.NEW,
          factoryCode: null,
          costSource: null,
          totalCost: null,
          imageUrl: null,
          factoryNote: null,
          trackingNumber: null,
        },
      ],
    };

    const siblingOrder = {
      id: "ord-39575",
      storeCode: "TM",
      orderCode: "#TM39575",
      orderCodeNorm: "TM39575",
      orderKind: FfmOrderKind.NORMAL,
      orderDate: new Date("2026-12-13T15:10:00Z"),
      customerName: "Karen Priestley",
      zip: "01749-1234",
      phone: null,
      address1: "123 Main St",
      items: [
        {
          id: "h4",
          sku: "21237734443433461707",
          color: "Black",
          size: "XL",
          parsedTitle: "Apparently I Like Quilting Hoodie",
          status: FfmItemStatus.NEW,
          factoryCode: null,
          costSource: null,
          totalCost: null,
          imageUrl: null,
          factoryNote: null,
          trackingNumber: null,
        },
      ],
    };

    const inkItems = [
      { SKU: "3001-WHITE-XL" },
      { SKU: "3001-DARK GREY HEATHER-XL" },
      { SKU: "3001-HEATHER MAUVE-XL" },
      { SKU: "18500-BLACK-XL" },
    ];

    const mainRes = matchInkhubItemsToFfmItems({
      inkItems,
      ffmItems: mainOrder.items,
      inkFactoryCode: "PRINTIFY",
    });
    expect(mainRes.matchedIds).toEqual(["t1", "t2", "t3"]);

    const sibMatches = matchLeftoverInkhubItemsToSiblingOrders({
      mainOrder,
      inkRecipient: {
        customerName: "karen priestley",
        zip5: "01749",
        phoneDigits: "",
        address1: "123 main st",
      },
      inkItems,
      usedInkIndices: new Set(mainRes.inkIndexByItemId.values()),
      siblingOrders: [mainOrder, siblingOrder],
      inkFactoryCode: "PRINTIFY",
    });

    expect(sibMatches).toHaveLength(1);
    expect(sibMatches[0].siblingOrder.id).toBe("ord-39575");
    expect(sibMatches[0].item.id).toBe("h4");
    expect(sibMatches[0].inkIdx).toBe(3);

    // Combined cost allocation across all 4 items equals exact $52.00 InkHub total
    const costMap = new Map<
      string,
      { base: number | null; ship: number | null; total: number | null }
    >();
    reconcileInkhubLineCosts({
      matchedIds: [...mainRes.matchedIds, sibMatches[0].item.id],
      inkItemCount: inkItems.length,
      lineCostByItemId: costMap,
      orderTotalCents: 5200,
      orderFulfillmentCents: 4400,
      orderShippingCents: 800,
    });
    const combinedSum = ["t1", "t2", "t3", "h4"].reduce(
      (s, id) => s + Math.round((costMap.get(id)?.total ?? 0) * 100),
      0,
    );
    expect(combinedSum).toBe(5200);
  });

  it("matches explicitly tagged 'Gộp vào: #TM39572' sibling even if size changed on Printify", () => {
    const mainOrder = {
      id: "ord-39572",
      storeCode: "TM",
      orderCode: "#TM39572",
      orderCodeNorm: "TM39572",
      orderKind: FfmOrderKind.NORMAL,
      orderDate: new Date("2026-12-13T13:20:00Z"),
      customerName: "Karen Priestley",
      zip: "01749",
      phone: null,
      address1: "123 Main St",
      items: [],
    };
    const siblingOrder = {
      id: "ord-39575",
      storeCode: "TM",
      orderCode: "#TM39575",
      orderCodeNorm: "TM39575",
      orderKind: FfmOrderKind.NORMAL,
      orderDate: new Date("2026-12-13T15:10:00Z"),
      customerName: "Karen Priestley",
      zip: "01749",
      phone: null,
      address1: "123 Main St",
      items: [
        {
          id: "h4",
          sku: "21237734443433461707",
          color: "Black",
          size: "XL",
          parsedTitle: "Apparently I Like Quilting Hoodie",
          status: FfmItemStatus.ROUTED,
          factoryCode: null,
          costSource: null,
          totalCost: null,
          imageUrl: null,
          factoryNote: "Gộp vào: #TM39572",
          trackingNumber: null,
        },
      ],
    };

    const sibMatches = matchLeftoverInkhubItemsToSiblingOrders({
      mainOrder,
      inkRecipient: {
        customerName: "karen priestley",
        zip5: "01749",
        phoneDigits: "",
        address1: "",
      },
      inkItems: [{ SKU: "18500-BLACK-2XL" }],
      usedInkIndices: new Set(),
      siblingOrders: [mainOrder, siblingOrder],
      inkFactoryCode: "PRINTIFY",
    });

    expect(sibMatches).toHaveLength(1);
    expect(sibMatches[0].item.id).toBe("h4");
  });

  it("isSplitOrderDateCompatible blocks older split order (Nov 25 19831287.37774) from matching future Shopify order (Dec 13 #TM39588)", () => {
    const splitNov25 = new Date("2026-11-25T11:31:00Z").getTime();
    const shopifyDec13 = new Date("2026-12-13T12:00:00Z").getTime();
    const shopifyNov24 = new Date("2026-11-24T18:00:00Z").getTime();

    expect(isSplitOrderDateCompatible(splitNov25, shopifyDec13, 21)).toBe(false);
    expect(isSplitOrderDateCompatible(splitNov25, shopifyNov24, 21)).toBe(true);
    // Allow minor timezone skew (-12h)
    expect(
      isSplitOrderDateCompatible(
        new Date("2026-12-13T02:00:00Z").getTime(),
        new Date("2026-12-13T12:00:00Z").getTime(),
        21,
      ),
    ).toBe(true);
  });

  it("does NOT flip a manually switched ROUTED item (e.g. #TM39399 Beeful -> Printify) back to Beeful", () => {
    const res = matchInkhubItemsToFfmItems({
      inkItems: [{ SKU: "3001-DARK GREY HEATHER-L" }, { SKU: "3001-PINK-L" }],
      ffmItems: [
        {
          id: "tm39399-1",
          sku: "56629207713818829955",
          color: "Dark Grey Heather",
          size: "L",
          parsedTitle: "Quilt at Dawn T-shirt",
          status: FfmItemStatus.ROUTED,
          factoryCode: "PRINTIFY",
          costSource: null,
          totalCost: null,
          imageUrl: null,
        },
        {
          id: "tm39399-2",
          sku: "26319973510241505805",
          color: "Pink",
          size: "L",
          parsedTitle: "My Kind of Companion T-shirt",
          status: FfmItemStatus.ROUTED,
          factoryCode: "PRINTIFY",
          costSource: null,
          totalCost: null,
          imageUrl: null,
        },
      ],
      inkFactoryCode: "BEEFUL",
    });

    expect(res.matchedIds).toEqual([]);
    expect([...res.reclaimedIds]).toEqual([]);
  });

  it("reclaims uncosted ROUTED MERCHIZE apparel items when InkHub fulfills via Printify (e.g. #MC7302)", () => {
    const res = matchInkhubItemsToFfmItems({
      inkItems: [
        { SKU: "3001-HEATHER TEAM PURPLE-XS" },
        { SKU: "3001-HEATHER RASPBERRY-XS" },
        { SKU: "3001-DEEP TEAL-XS" },
      ],
      ffmItems: [
        {
          id: "mc7302-1",
          sku: "71885038900073835054",
          color: "Heather Team Purple",
          size: "XS",
          parsedTitle: "My Therapy T-shirt",
          status: FfmItemStatus.ROUTED,
          factoryCode: "MERCHIZE",
          costSource: null,
          totalCost: null,
          imageUrl: null,
        },
        {
          id: "mc7302-2",
          sku: "15679063149552484769",
          color: "Heather Raspberry",
          size: "XS",
          parsedTitle: "Instructor Torturer T-shirt",
          status: FfmItemStatus.ROUTED,
          factoryCode: "MERCHIZE",
          costSource: null,
          totalCost: null,
          imageUrl: null,
        },
        {
          id: "mc7302-3",
          sku: "23389973350634483313",
          color: "Deep Teal",
          size: "XS",
          parsedTitle: "Everything Is Fine T-shirt",
          status: FfmItemStatus.ROUTED,
          factoryCode: "MERCHIZE",
          costSource: null,
          totalCost: null,
          imageUrl: null,
        },
      ],
      inkFactoryCode: "PRINTIFY",
    });

    expect(res.matchedIds).toEqual(["mc7302-1", "mc7302-2", "mc7302-3"]);
    expect([...res.reclaimedIds]).toEqual(["mc7302-1", "mc7302-2", "mc7302-3"]);
  });

  it("never matches 3200 two-tone raglan (3200-WHITE/ NAVY-XL) onto a single-tone Heather Navy T-shirt (e.g. #TM39856 vs 19831287.39489)", () => {
    expect(
      doesInkhubSkuMatchFfmItem("3200-WHITE/ NAVY-XL", {
        sku: "34774719412961650776",
        color: "Heather Navy",
        size: "XL",
        parsedTitle: "The Golden Stitchers T-shirt",
      }),
    ).toBe(false);

    expect(
      doesInkhubSkuMatchFfmItem("3200-WHITE/ NAVY-XL", {
        sku: "67124994520985311235",
        color: "White / Navy",
        size: "XL",
        parsedTitle: "Appliqué Garden 3/4 Sleeve T-shirt",
      }),
    ).toBe(true);
  });

  it("re-allocates full InkHub order total across ALL matched items when normalizeInkhubOrderCosts leaves some items uncosted (e.g. #BT12820 $54.80 across 5 shirts)", () => {
    // Reproduces #BT12820: 5 Beeful shirts, InkHub total $54.80 (5480 cents).
    // Provider metadata only matched 3 of 5 lines ($18.26, $18.28, $18.26 = $54.80),
    // leaving 2 items uncosted (`$ Thiếu!`) while total allocatedCents still equaled 5480.
    const lineCostByItemId = new Map<
      string,
      { base: number | null; ship: number | null; total: number | null }
    >([
      ["bt-1", { base: 14.0, ship: 4.26, total: 18.26 }],
      ["bt-3", { base: 14.0, ship: 4.28, total: 18.28 }],
      ["bt-4", { base: 14.0, ship: 4.26, total: 18.26 }],
    ]);

    reconcileInkhubLineCosts({
      matchedIds: ["bt-1", "bt-2", "bt-3", "bt-4", "bt-5"],
      inkItemCount: 5,
      lineCostByItemId,
      orderTotalCents: 5480,
      orderFulfillmentCents: 4200,
      orderShippingCents: 1280,
    });

    expect(lineCostByItemId.size).toBe(5);
    const totals = ["bt-1", "bt-2", "bt-3", "bt-4", "bt-5"].map(
      (id) => lineCostByItemId.get(id)?.total ?? 0,
    );
    expect(totals).toEqual([10.96, 10.96, 10.96, 10.96, 10.96]);
    expect(totals.reduce((a, b) => a + b, 0)).toBeCloseTo(54.8, 2);
  });

  it("recognizes Ultimate Pilates Box & Pilates Crew Pack as Merchize bundles and resolves #MC7292* / #MC7337* back to parent orders", () => {
    expect(isMerchizeSpecialtyItem({ parsedTitle: "Ultimate Pilates Box" })).toBe(true);
    expect(isMerchizeSpecialtyItem({ parsedTitle: "Pilates Crew Pack" })).toBe(true);
    expect(isMerchizeSpecialtyItem({ parsedTitle: "Mystery Box" })).toBe(true);

    const ids337 = extractMerchizeOrderIdentifiers({
      code: "#RR-32487-67862",
      external_number: "#MC7337*",
    });
    expect(ids337.matchCodes).toContain("MC7337");
    expect(ids337.matchCodes).toContain("RR-32487-67862");

    const ids = extractMerchizeOrderIdentifiers({
      code: "#RR-98728-75668",
      external_number: "#MC7292*",
    });
    expect(ids.merchizeCode).toBe("#RR-98728-75668");
    expect(ids.matchCodes).toContain("MC7292");
    expect(ids.matchCodes).toContain("RR-98728-75668");

    const targets = selectMerchizeTargetItems({
      orderCodeNorm: "MC7292",
      merchizeCode: "RR-98728-75668",
      allOrderItems: [
        {
          id: "mc-1",
          parsedTitle: "Just Breathe Pilates T-shirt",
          factoryCode: "MERCHIZE",
          status: FfmItemStatus.TRACKING_UPDATED,
          totalCost: 12.94,
          costSource: "INKHUB",
          factoryNote: null,
        },
        {
          id: "mc-2",
          parsedTitle: "Ultimate Pilates Box",
          factoryCode: "MERCHIZE",
          status: FfmItemStatus.FF_DONE,
          totalCost: 53.52,
          costSource: "MERCHIZE_API",
          factoryNote: null,
        },
        {
          id: "mc-3",
          parsedTitle: "5 Truggle With Counting T-shirt",
          factoryCode: "MERCHIZE",
          status: FfmItemStatus.TRACKING_UPDATED,
          totalCost: 12.93,
          costSource: "INKHUB",
          factoryNote: null,
        },
      ],
      candidateItems: [
        {
          id: "mc-2",
          parsedTitle: "Ultimate Pilates Box",
          factoryCode: "MERCHIZE",
          status: FfmItemStatus.FF_DONE,
          totalCost: 53.52,
          costSource: "MERCHIZE_API",
          factoryNote: null,
        },
      ],
    });
    expect(targets.map((t) => t.id)).toEqual(["mc-2"]);
  });

  it("drops InkHub-duplicate Merchize invoice ($25.67) on #TM39182 while keeping real Merchize Suncatcher invoice ($11.13 RG-33763-42579)", () => {
    const allItems = [
      {
        status: FfmItemStatus.TRACKING_UPDATED,
        factoryCode: "PRINTIFY",
        costSource: "INKHUB",
        totalCost: 12.84,
      },
      {
        status: FfmItemStatus.TRACKING_UPDATED,
        factoryCode: "PRINTIFY",
        costSource: "INKHUB",
        totalCost: 12.83,
      },
      {
        status: FfmItemStatus.TRACKING_UPDATED,
        factoryCode: "MERCHIZE",
        costSource: "MERCHIZE_API",
        totalCost: 25.67,
      },
    ];

    // $25.67 equals Printify/InkHub sum ($12.84 + $12.83) -> DUPLICATE, must be dropped!
    expect(
      isMerchizeInvoiceDuplicateOfInkhub({
        orderCodeNorm: "TM39182",
        invoiceTotal: 25.67,
        allOrderItems: allItems,
      }),
    ).toBe(true);

    // $11.13 is the real RG-33763-42579 Suncatcher cost -> KEPT!
    expect(
      isMerchizeInvoiceDuplicateOfInkhub({
        orderCodeNorm: "TM39182",
        invoiceTotal: 11.13,
        allOrderItems: allItems,
      }),
    ).toBe(false);
  });

  it("auto-updates #TM39399 when InkHub itself switches Printer from Beeful ($14.30) to Printify ($27.10) while untracked", () => {
    const res = matchInkhubItemsToFfmItems({
      inkItems: [{ SKU: "3001-DARK GREY HEATHER-L" }, { SKU: "3001-PINK-L" }],
      ffmItems: [
        {
          id: "tm39399-1",
          sku: "56629207713818829955",
          color: "Dark Grey Heather",
          size: "L",
          parsedTitle: "Quilt at Dawn T-shirt",
          status: FfmItemStatus.FF_DONE,
          factoryCode: "BEEFUL",
          costSource: "INKHUB",
          totalCost: 7.15,
          trackingNumber: null,
          imageUrl: null,
        },
        {
          id: "tm39399-2",
          sku: "26319973510241505805",
          color: "Pink",
          size: "L",
          parsedTitle: "My Kind of Companion T-shirt",
          status: FfmItemStatus.FF_DONE,
          factoryCode: "BEEFUL",
          costSource: "INKHUB",
          totalCost: 7.15,
          trackingNumber: null,
          imageUrl: null,
        },
      ],
      inkFactoryCode: "PRINTIFY",
    });

    expect(res.matchedIds).toEqual(["tm39399-1", "tm39399-2"]);
    expect([...res.reclaimedIds]).toEqual(["tm39399-1", "tm39399-2"]);
  });

  it("drops InkHub->Mechanize mirror invoice ($14.89 RP-84498-77269) on #TLL4667 and protects InkHub-costed shirt from future Merchize Ornament invoices", () => {
    const allItems = [
      {
        id: "tll-shirt-1",
        parsedTitle: "I Love My Husband T-shirt",
        factoryCode: "MERCHIZE",
        status: FfmItemStatus.FF_DONE,
        costSource: "INKHUB",
        totalCost: 14.89,
        factoryNote: null,
      },
      {
        id: "tll-orn-2",
        parsedTitle: "Year I learn Mahjong Ornament",
        factoryCode: null,
        status: FfmItemStatus.NEW,
        costSource: null,
        totalCost: null,
        factoryNote: null,
      },
      {
        id: "tll-orn-3",
        parsedTitle: "Mahjong Christmas Tree Ornament",
        factoryCode: null,
        status: FfmItemStatus.NEW,
        costSource: null,
        totalCost: null,
        factoryNote: null,
      },
    ];

    // Mirror invoice $14.89 equals InkHub->Mechanize shirt cost -> DROPPED!
    expect(
      isMerchizeInvoiceDuplicateOfInkhub({
        orderCodeNorm: "TLL4667",
        invoiceTotal: 14.89,
        allOrderItems: allItems,
      }),
    ).toBe(true);

    // Later real Ornament invoice ($16.50) -> NOT duplicate, and targets ONLY the 2 Ornaments!
    expect(
      isMerchizeInvoiceDuplicateOfInkhub({
        orderCodeNorm: "TLL4667",
        invoiceTotal: 16.5,
        allOrderItems: allItems,
      }),
    ).toBe(false);

    const targets = selectMerchizeTargetItems({
      orderCodeNorm: "TLL4667",
      allOrderItems: allItems,
      candidateItems: allItems,
      merchizeCode: "RQ-99999-11111",
    });
    expect(targets.map((x) => x.id)).toEqual(["tll-orn-2", "tll-orn-3"]);
    expect(targets.map((x) => x.id)).not.toContain("tll-shirt-1");
  });
});
