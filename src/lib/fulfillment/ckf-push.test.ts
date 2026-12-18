import { describe, expect, it, vi } from "vitest";
import {
  buildCkfHistoryIndex,
  buildCkfSheetRow,
  type CkfPreviewRow,
  guessCkfProductType,
  lookupCkfHistory,
} from "./ckf-push";
import { GoogleSheetsClient, parseColumnARange } from "./google-sheets";
import {
  buildMerchizeHistoryIndex,
  buildMerchizeSheetRow,
  cleanPersonalizeText,
} from "./merchize-push";

describe("parseColumnARange", () => {
  it("parses quoted and unquoted Column-A ranges for CKF, Merchize, and Custom tabs", () => {
    expect(parseColumnARange("'1A. TM'!A:AB")).toEqual({ tabName: "1A. TM", endCol: "AB" });
    expect(parseColumnARange("'TM'!A:AD")).toEqual({ tabName: "TM", endCol: "AD" });
    expect(parseColumnARange("Custom!A:H")).toEqual({ tabName: "Custom", endCol: "H" });
    expect(parseColumnARange("'1A. TM'!C2:AB10")).toBeNull();
  });
});

describe("GoogleSheetsClient.appendRows column-A anchoring", () => {
  it("writes strictly to A{nextRow}:AB{endRow} even when last row has empty Col A..E (e.g. /12 divider in Col F)", async () => {
    const client = new GoogleSheetsClient({
      client_email: "svc@example.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----",
    });

    const readSpy = vi.spyOn(client, "readRange").mockResolvedValue([
      ["12/11/2026", "12-11", "12/10/2026", "#TM39291", "UL841054190YP"],
      ["", "", "", "", "", "/12", "", "", "405"],
    ]);
    const capSpy = vi.spyOn(client, "ensureRowCapacity").mockResolvedValue();
    const updateSpy = vi.spyOn(client, "updateRange").mockResolvedValue({ updatedRows: 2 });

    const rows = [
      ["", "", "12/12/2026", "#TM39400", "", "", "", "", "William Bartlett"],
      ["", "", "12/12/2026", "#TM39401", "", "", "", "", "Elaine Caldbeck"],
    ];

    const res = await client.appendRows("sheet-123", "'1A. TM'!A:AB", rows);

    expect(readSpy).toHaveBeenCalledWith("sheet-123", "'1A. TM'!A:AB");
    expect(capSpy).toHaveBeenCalledWith("sheet-123", "1A. TM", 4);
    expect(updateSpy).toHaveBeenCalledWith("sheet-123", "'1A. TM'!A3:AB4", rows);
    expect(res).toEqual({ updatedRows: 2, updatedRange: "'1A. TM'!A3:AB4" });
  });
});

describe("CKF row builder & product type detection", () => {
  it("detects accurate CKF product codes for blouses (TM vs TLL), tote, long sleeve v-neck, quilt, and dress", () => {
    expect(guessCkfProductType("Crimson Bloom Blouse")).toBe("SMF");
    expect(guessCkfProductType("Midnight Peony Mahjong Blouse", "TLL")).toBe("561SDF");
    expect(guessCkfProductType("Quilted Tote Bag")).toBe("A02-2024");
    expect(guessCkfProductType("Patchwork Celebration Long Sleeve V-neck")).toBe("YLU");
    expect(guessCkfProductType("Floral Quilt")).toBe("A03-13");
    expect(guessCkfProductType("Summer Dress")).toBe("YCQ");
  });

  it("maps all 28 CKF columns accurately and preserves leading-zero zip codes", () => {
    const preview: CkfPreviewRow = {
      itemId: "item-1",
      orderId: "ord-1",
      orderDateLabel: "12/12/2026",
      orderCode: "#TM39400",
      customerName: "Linda Eckert",
      address1: "6930 Buffalo Speedway",
      address2: "Apt 1315",
      city: "Hoboken",
      stateCode: "NJ",
      countryCode: "US",
      zip: "07030",
      itemTitle: "Crimson Bloom Blouse - XL",
      parsedTitle: "Crimson Bloom Blouse",
      size: "XL",
      color: "",
      quantity: 1,
      productType: "SMF",
      designLink: "https://drive.google.com/design",
      mockupLink: "https://drive.google.com/mockup",
      customerNote: "",
      missingDesign: false,
      action: "PUSH",
    };

    const row = buildCkfSheetRow(preview);
    expect(row).toHaveLength(28);
    expect(row[2]).toBe("12/12/2026"); // C
    expect(row[3]).toBe("#TM39400"); // D
    expect(row[8]).toBe("Linda Eckert"); // I
    expect(row[9]).toBe("6930 Buffalo Speedway"); // J
    expect(row[10]).toBe("Apt 1315"); // K
    expect(row[11]).toBe("Hoboken"); // L
    expect(row[12]).toBe("NJ"); // M
    expect(row[13]).toBe("US"); // N
    expect(row[14]).toBe("'07030"); // O
    expect(row[15]).toBe("SMF"); // P
    expect(row[16]).toBe("XL"); // Q
    expect(row[19]).toBe("Crimson Bloom Blouse"); // T
    expect(row[20]).toBe(1); // U
    expect(row[25]).toBe("Yanwen Express"); // Z
    expect(row[26]).toBe("https://drive.google.com/design"); // AA
    expect(row[27]).toBe("https://drive.google.com/mockup"); // AB
  });
});

describe("cleanPersonalizeText for Sheet Custom Merchize", () => {
  it("strips Shopify custom-text / Name prefixes so Sheet Custom Col F & dedup match cleanly", () => {
    expect(cleanPersonalizeText("custom-text: Lisa")).toBe("Lisa");
    expect(cleanPersonalizeText("Custom Name: Elaine")).toBe("Elaine");
    expect(cleanPersonalizeText("custom-text: Carol | custom-text-2: 2026")).toBe("Carol | 2026");
    expect(cleanPersonalizeText("Lisa")).toBe("Lisa");
    expect(cleanPersonalizeText(null)).toBe("");
  });
});

describe("buildMerchizeHistoryIndex for Whole Order auto-learning", () => {
  it("learns designFront and mockUpFront by title+size and title fallback without erasing existing links", () => {
    const header = [
      "mockUpFront",
      "mockUpBack",
      "designFront",
      "designBack",
      "designSleeve",
      "designHood",
      "type",
      "title",
      "sku",
      "merchizeSku",
      "PrintingMethod",
      "size",
    ];
    const rows = [
      header,
      [
        "https://cdn.shopify.com/nature-mockup.jpg",
        "",
        "https://drive.google.com/nature-design",
        "",
        "",
        "",
        "Custom Shape Water Ripple Acrylic Suncatcher",
        "Nature Block Suncatcher",
        "",
        "CWRAVN000000EA01",
        "",
        '10" x 10"',
      ],
      [
        "",
        "",
        "https://drive.google.com/nature-design-v2",
        "",
        "",
        "",
        "Custom Shape Water Ripple Acrylic Suncatcher",
        "Nature Block Suncatcher",
        "",
        "CWRAVN000000EA45",
        "",
        '5" x 5"',
      ],
    ];

    const idx = buildMerchizeHistoryIndex(rows);
    expect(idx.byTitleSize.get("nature block suncatcher|10x10")).toEqual({
      designFront: "https://drive.google.com/nature-design",
      mockupFront: "https://cdn.shopify.com/nature-mockup.jpg",
    });
    expect(idx.byTitle.get("nature block suncatcher")).toEqual({
      designFront: "https://drive.google.com/nature-design-v2",
      mockupFront: "https://cdn.shopify.com/nature-mockup.jpg",
    });
  });
});

describe("CKF history auto-learning with Col R (Color / Version)", () => {
  const makeCkfRow = (params: {
    order: string;
    type: string;
    size: string;
    color: string;
    title: string;
    design: string;
    mockup: string;
  }) => {
    const r = new Array<string>(28).fill("");
    r[3] = params.order;
    r[15] = params.type;
    r[16] = params.size;
    r[17] = params.color;
    r[19] = params.title;
    r[26] = params.design;
    r[27] = params.mockup;
    return r;
  };

  it("matches exact version design/mockup and never steals another version's design link", () => {
    const history = buildCkfHistoryIndex([
      makeCkfRow({
        order: "#TM39001",
        type: "SMF",
        size: "L",
        color: "Light Ver",
        title: "Patchwork Quilt Block Blouse",
        design: "https://drive.google.com/light-design",
        mockup: "https://drive.google.com/light-mockup",
      }),
      makeCkfRow({
        order: "#TM39002",
        type: "SMF",
        size: "XL",
        color: "Dark Ver",
        title: "Patchwork Quilt Block Blouse",
        design: "https://drive.google.com/dark-design",
        mockup: "https://drive.google.com/dark-mockup",
      }),
      makeCkfRow({
        order: "#TM39003",
        type: "SMF",
        size: "2XL",
        color: "Ver 1",
        title: "Winter Frost Blouse",
        design: "https://drive.google.com/frost-ver1-design",
        mockup: "https://drive.google.com/frost-ver1-mockup",
      }),
    ]);

    expect(lookupCkfHistory(history, "patchwork quilt block blouse", "dark ver", "2xl")).toMatchObject({
      type: "SMF",
      design: "https://drive.google.com/dark-design",
      mockup: "https://drive.google.com/dark-mockup",
    });

    // Ver 2 is NOT in history yet -> must NOT copy Ver 1's design/mockup!
    expect(lookupCkfHistory(history, "winter frost blouse", "ver 2", "2xl")).toMatchObject({
      type: "SMF",
      design: "",
      mockup: "",
    });

    expect(history.existingKeys.has("TM39003|winter frost blouse|2xl|ver 1")).toBe(true);
    expect(history.existingKeys.has("TM39003|winter frost blouse|2xl|ver 2")).toBe(false);
    expect(history.existingCounts.get("TM39003|winter frost blouse|2xl")).toBe(1);
    expect(history.existingCounts.get("TM39003|winter frost blouse|*")).toBe(1);
  });

  it("matches CKF_Push.gs: learns category type/size for new items, enforces exact dim-size designs, and falls back when Col R is unused", () => {
    const history = buildCkfHistoryIndex([
      makeCkfRow({
        order: "#TM39774",
        type: "A02-2024",
        size: "38x35",
        color: "",
        title: "Patchwork Garden Quilted Tote Bag",
        design: "https://drive.google.com/tote-38x35",
        mockup: "https://cdn.shopify.com/tote.webp",
      }),
      makeCkfRow({
        order: "#TM39781",
        type: "SMF",
        size: "M",
        color: "",
        title: "Patchwork Celebration Blouse",
        design: "https://drive.google.com/blouse-design",
        mockup: "https://cdn.shopify.com/blouse.webp",
      }),
    ]);

    // 1. Single-version product (hasColor=false) still learns design even if Shopify passes a color
    expect(lookupCkfHistory(history, "patchwork celebration blouse", "default", "xl")).toMatchObject({
      type: "SMF",
      design: "https://drive.google.com/blouse-design",
      mockup: "https://cdn.shopify.com/blouse.webp",
    });

    // 2. Dimension size 43x40 does NOT steal 38x35's design, but inherits type + mockup
    expect(lookupCkfHistory(history, "patchwork garden quilted tote bag", "", "43x40")).toMatchObject({
      type: "A02-2024",
      design: "",
      mockup: "https://cdn.shopify.com/tote.webp",
    });

    // 3. Brand-new Quilted Tote Bag learns type A02-2024 + default size 38x35 via category suffix
    expect(lookupCkfHistory(history, "brand new holiday quilted tote bag", "", "")).toMatchObject({
      type: "A02-2024",
      design: "",
      mockup: "",
      size: "38x35",
    });
    expect(history.useHash).toBe(true);
  });
});

describe("buildMerchizeSheetRow", () => {
  it("copies designFront into designBack (Col C & D) and sets Col M color to 'Multi color'", () => {
    const row = buildMerchizeSheetRow({
      itemId: "i1",
      orderId: "o1",
      orderNumber: "TM39364",
      title: "Personalized Quilting Snowman Ornament",
      productKind: "Ornament",
      personalized: true,
      size: '4" x 4"',
      merchizeSku: "ACORVNCS2000DA59",
      merchizeType: "Printed & Cut-out Acrylic Ornaments",
      quantity: 1,
      designFront: "https://drive.google.com/design-123",
      mockupFront: "https://cdn.shopify.com/mockup-123.jpg",
      customerName: "Lisa Weaver",
      address1: "110 Rosehill Drive",
      address2: "",
      city: "Bellefonte",
      state: "PA",
      country: "US",
      phone: "",
      email: "weaver@example.com",
      postalCode: "16823",
      action: "PUSH_BATCH",
      reason: "Ghi sang tab TM",
    });

    expect(row[0]).toBe("https://cdn.shopify.com/mockup-123.jpg"); // A: mockUpFront
    expect(row[2]).toBe("https://drive.google.com/design-123"); // C: designFront
    expect(row[3]).toBe("https://drive.google.com/design-123"); // D: designBack === designFront
    expect(row[12]).toBe("Multi color"); // M: color
  });
});
