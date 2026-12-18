import { describe, expect, it } from "vitest";
import { DEFAULT_FFM_FACTORIES } from "./constants";
import { FulfillmentLockError, withFulfillmentLock } from "./lock";
import {
  classifyTrackingCarrier,
  detectMerchizeKind,
  extractOrderNumberInt,
  inchToCkfSize,
  isCkfAutoTitle,
  isColorMatch,
  isPersonalizedItem,
  isReshipOrderCode,
  isSkipShopifyItem,
  normalizeLastMileNumber,
  normalizeOrderCode,
  normalizeSizeKey,
  parseInkhubSkus,
  parseItemTitle,
  parseYanwenPasteDetailed,
  parseYanwenPasteText,
  resolveFactory,
  resolveItemSize,
} from "./normalize";

describe("Fulfillment Hub normalization & standardization rules", () => {
  it("normalizes inconsistent factory names from InkHub and legacy sheets into canonical codes", () => {
    expect(resolveFactory("FF beeful", DEFAULT_FFM_FACTORIES)?.code).toBe("BEEFUL");
    expect(resolveFactory("Beeful US", DEFAULT_FFM_FACTORIES)?.code).toBe("BEEFUL");
    expect(resolveFactory("Mechanize", DEFAULT_FFM_FACTORIES)?.code).toBe("MERCHIZE");
    expect(resolveFactory("FF merchize", DEFAULT_FFM_FACTORIES)?.code).toBe("MERCHIZE");
    expect(resolveFactory("dreamship", DEFAULT_FFM_FACTORIES)?.code).toBe("DREAMSHIP");
    expect(resolveFactory("FF Dreamship", DEFAULT_FFM_FACTORIES)?.code).toBe("DREAMSHIP");
    expect(resolveFactory("FF CJDropshipping", DEFAULT_FFM_FACTORIES)?.code).toBe("CJDROPSHIPPING");
    expect(resolveFactory("FF CKF", DEFAULT_FFM_FACTORIES)?.code).toBe("CKF");
    expect(resolveFactory("UnknownVendor", DEFAULT_FFM_FACTORIES)).toBeNull();
  });

  it("parses order codes, order numbers, and reship suffixes", () => {
    expect(normalizeOrderCode("#TM38389")).toBe("TM38389");
    expect(extractOrderNumberInt("#TLL3109r")).toBe(3109);
    expect(extractOrderNumberInt("19831287.39307")).toBe(39307);
    expect(isReshipOrderCode("#TLL3109r")).toBe(true);
    expect(isReshipOrderCode("TM28643re")).toBe(true);
    expect(isReshipOrderCode("#TEELOVE147-2")).toBe(true);
    expect(isReshipOrderCode("#TM38389")).toBe(false);
  });

  it("filters non-fulfillable Shopify items and auto-detects CKF & Merchize items", () => {
    expect(isSkipShopifyItem("Shipping Protection")).toBe(true);
    expect(isSkipShopifyItem("Delivery Guarantee")).toBe(true);
    expect(isSkipShopifyItem("Tip")).toBe(true);
    expect(isSkipShopifyItem("Patchwork Celebration Blouse - Navy / 2XL")).toBe(false);

    expect(isCkfAutoTitle("Patchwork Celebration Blouse - Navy / 2XL")).toBe(true);
    expect(isCkfAutoTitle("Patchwork Celebration Long Sleeve V-neck - L")).toBe(true);
    expect(
      isCkfAutoTitle("Patchwork Celebration 3/4 Sleeve T-shirt - M", {
        sku: null,
        color: null,
      }),
    ).toBe(true);
    expect(
      isCkfAutoTitle("Appliqué Garden 3/4 Sleeve T-shirt - White / Navy / L", {
        sku: "67124994520985311235",
        color: "White / Navy",
      }),
    ).toBe(false);
    expect(isCkfAutoTitle("Winter Village Stroll Quilted Tote Bag - 18x14")).toBe(true);
    expect(isCkfAutoTitle("Books Pilates Coffee T-shirt - Black / M")).toBe(false);

    expect(detectMerchizeKind("Personalized Floral Sewing Machine Suncatcher - 10 x 10 inch")).toBe(
      "Suncatcher",
    );
    expect(detectMerchizeKind("Quilting Snowman Ornament (Ver 2) - 4 x 4 inch")).toBe("Ornament");
    expect(detectMerchizeKind("Quilting Blouse - Navy / L")).toBeNull();

    expect(isPersonalizedItem("Personalized Cat Ornament", null)).toBe(true);
    expect(isPersonalizedItem("Cat Ornament", "Name: Jenny")).toBe(true);
    expect(isPersonalizedItem("Cat Ornament", "")).toBe(false);
  });

  it("parses item title variants, dimension sizes, and InkHub SKUs", () => {
    expect(parseItemTitle("Patchwork Celebration Blouse - Heather Navy / 2XL")).toEqual({
      parsedTitle: "Patchwork Celebration Blouse",
      color: "Heather Navy",
      size: "2XL",
    });

    expect(parseItemTitle('Personalized Cat On The Fabric Ornament - 4" x 4"')).toEqual({
      parsedTitle: "Personalized Cat On The Fabric Ornament",
      color: null,
      size: '4" x 4"',
    });

    expect(
      resolveItemSize({
        size: null,
        color: '4" x 4"',
        itemTitle: 'Personalized Cat On The Fabric Ornament - 4" x 4"',
      }),
    ).toBe('4" x 4"');

    expect(normalizeSizeKey("4.5 x 4.5 inch")).toBe("4.5x4.5");
    expect(normalizeSizeKey("10 X 10")).toBe("10x10");

    // CKF inch -> cm size mapping (matching CKF_Push.gs ckfInchToCkfSize_)
    expect(inchToCkfSize('15" x 14" x 4"')).toBe("38x35");
    expect(inchToCkfSize("17'' x 16'' x 4''")).toBe("43x40");
    expect(inchToCkfSize("80'' x 90''")).toBe("203x228");
    expect(inchToCkfSize("38x35")).toBe("38x35");
    expect(inchToCkfSize("XL")).toBe("XL");

    expect(isColorMatch("Heather Navy", "NAVY")).toBe(true);
    expect(isColorMatch("Solid Black", "BLACK")).toBe(true);
    expect(isColorMatch("Forest Green", "Pink")).toBe(false);
    // Two-tone raglan colors must NEVER match single-tone colors (e.g. 3200-WHITE/ NAVY-XL vs Heather Navy)
    expect(isColorMatch("Heather Navy", "WHITE/ NAVY")).toBe(false);
    expect(isColorMatch("Navy", "WHITE/ NAVY")).toBe(false);
    expect(isColorMatch("White", "WHITE/ NAVY")).toBe(false);
    expect(isColorMatch("White / Navy", "WHITE/ NAVY")).toBe(true);
    expect(isColorMatch("White / Navy", "WHITE/ BLACK")).toBe(false);

    expect(parseInkhubSkus("3001-HEATHER TEAM PURPLE-2XL x1; 2400-WHITE-L x2")).toEqual([
      {
        raw: "3001-HEATHER TEAM PURPLE-2XL x1",
        style: "3001",
        color: "HEATHER TEAM PURPLE",
        size: "2XL",
        qty: 1,
      },
      {
        raw: "2400-WHITE-L x2",
        style: "2400",
        color: "WHITE",
        size: "L",
        qty: 2,
      },
    ]);
    expect(parseInkhubSkus('Q1300-18" X 14" X 4.5"-NATURAL x1')).toEqual([
      {
        raw: 'Q1300-18" X 14" X 4.5"-NATURAL x1',
        style: "Q1300",
        color: "NATURAL",
        size: '18" X 14" X 4.5"',
        qty: 1,
      },
    ]);
  });

  it("parses Yanwen copy-paste tracking text and classifies USPS / Yanwen Express carriers", () => {
    const sample = `
      UL572220075YP
      Delivered
      Last mile tracking: 92612903108002543477542949
      UL572219942YP
      In Transportation
      YWE00001634318196
    `;
    const parsed = parseYanwenPasteText(sample);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      yanwenNo: "UL572220075YP",
      carrier: "USPS",
      lastMileNo: "92612903108002543477542949",
      status: "Delivered",
    });
    expect(parsed[1]).toMatchObject({
      yanwenNo: "UL572219942YP",
      carrier: "Yanwen Express",
      lastMileNo: "YWE00001634318196",
      trackingUrl: "https://www.yanwenexpress.com/tracking.html?label=YWE00001634318196",
    });

    expect(classifyTrackingCarrier("9214490416422004800545").carrier).toBe("USPS");
    expect(normalizeLastMileNumber("420945079200190376450123456789")).toBe(
      "9200190376450123456789",
    );
    expect(normalizeLastMileNumber("4209450712349200190376450123456789")).toBe(
      "9200190376450123456789",
    );
    expect(classifyTrackingCarrier("420945079200190376450123456789")).toEqual({
      carrier: "USPS",
      lastMileNo: "9200190376450123456789",
      trackingUrl: "",
    });

    // Real Yanwen list paste: USPS IMpb 420+ZIP+92..., short YWE, tab-separated, status-only, and detail panel
    const yanwenRealPaste = `
      UL841854402YP\tDelivered（6d）\t420945079200190376450123456789\tUS
      UL841854172YP
      In Transit（3d）
      YWE1234567890
      UL841854455YP
      Info Received
      Pickup
      UL841854402YP
      2026-12-10 14:22 Delivered
    `;
    const parsedReal = parseYanwenPasteText(yanwenRealPaste);
    expect(parsedReal).toHaveLength(2);
    expect(parsedReal[0]).toMatchObject({
      yanwenNo: "UL841854402YP",
      carrier: "USPS",
      lastMileNo: "9200190376450123456789",
      status: "Delivered",
    });
    expect(parsedReal[1]).toMatchObject({
      yanwenNo: "UL841854172YP",
      carrier: "Yanwen Express",
      lastMileNo: "YWE1234567890",
      status: "In Transit",
    });

    const detailedReal = parseYanwenPasteDetailed(yanwenRealPaste);
    expect(detailedReal).toHaveLength(3);
    expect(detailedReal[2]).toMatchObject({
      yanwenNo: "UL841854455YP",
      lastMileNo: "",
      status: "Info Received",
    });

    // US tracking appearing AFTER "Shipment Information" / "Pickup" must still be captured,
    // and GOFO / SpeedX last-mile numbers must also be recognized
    const pasteAfterDetailHeading = `
      UL863611385YP
      Shipment Information
      In Transportation
      420386479214490416422024406284
      UL863611297YP
      Pickup
      GFUS01023456789012
    `;
    const parsedAfterHeading = parseYanwenPasteDetailed(pasteAfterDetailHeading);
    expect(parsedAfterHeading).toHaveLength(2);
    expect(parsedAfterHeading[0]).toMatchObject({
      yanwenNo: "UL863611385YP",
      carrier: "USPS",
      lastMileNo: "9214490416422024406284",
    });
    expect(parsedAfterHeading[1]).toMatchObject({
      yanwenNo: "UL863611297YP",
      carrier: "GOFO",
      lastMileNo: "GFUS01023456789012",
    });
  });

  it("prevents concurrent execution on the same lock key", async () => {
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = withFulfillmentLock("test:store:TM", 5000, async () => {
      await firstDone;
      return "ok";
    });

    await expect(
      withFulfillmentLock("test:store:TM", 5000, async () => "second"),
    ).rejects.toBeInstanceOf(FulfillmentLockError);

    releaseFirst();
    await expect(first).resolves.toBe("ok");
  });
});
