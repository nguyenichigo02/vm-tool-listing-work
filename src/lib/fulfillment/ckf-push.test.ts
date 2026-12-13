import { describe, expect, it, vi } from "vitest";
import { buildCkfSheetRow, type CkfPreviewRow, guessCkfProductType } from "./ckf-push";
import { GoogleSheetsClient, parseColumnARange } from "./google-sheets";
import { cleanPersonalizeText } from "./merchize-push";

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
  it("detects SMF for blouses alongside tote, bedding, quilt, and dress", () => {
    expect(guessCkfProductType("Crimson Bloom Blouse")).toBe("SMF");
    expect(guessCkfProductType("Quilted Tote Bag")).toBe("QUILTED-TOTE");
    expect(guessCkfProductType("Floral Quilt")).toBe("QUILT");
    expect(guessCkfProductType("Summer Dress")).toBe("DRESS");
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
