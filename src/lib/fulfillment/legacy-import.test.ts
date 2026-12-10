import { FfmItemStatus, FfmOrderKind } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { DEFAULT_FFM_FACTORIES } from "./constants";
import { mapLegacyStatus, parseLegacyFfmSheetRows } from "./legacy-import";

const FACTORIES = DEFAULT_FFM_FACTORIES.map((f, i) => ({
  id: `fac-${i}`,
  code: f.code,
  label: f.label,
  sheetLabel: f.sheetLabel,
  aliases: [...f.aliases],
}));

describe("legacy-import parser", () => {
  it("maps legacy status strings accurately", () => {
    expect(mapLegacyStatus("FF Done", true)).toBe(FfmItemStatus.FF_DONE);
    expect(mapLegacyStatus("Tracking Updated", true)).toBe(FfmItemStatus.TRACKING_UPDATED);
    expect(mapLegacyStatus("Pending", true)).toBe(FfmItemStatus.PENDING);
    expect(mapLegacyStatus("Cancel", false)).toBe(FfmItemStatus.CANCELLED);
    expect(mapLegacyStatus("Has Issue", true)).toBe(FfmItemStatus.HAS_ISSUE);
    expect(mapLegacyStatus("", true)).toBe(FfmItemStatus.ROUTED);
    expect(mapLegacyStatus("", false)).toBe(FfmItemStatus.NEW);
  });

  it("parses multi-item orders with merged blank continuation rows and normalizes factory aliases", () => {
    const rows: string[][] = [
      // Row 1: Order #TM38389 with 2 items (merged Col B/C on row 2)
      [
        "",
        "beeful us",
        "FF Done",
        "12/3",
        "#TM38389",
        "Jane Doe",
        "Patchwork Celebration Blouse - Navy / 2XL",
        "555-0100",
        "US",
        "CA",
        "123 Main St",
        "",
        "Los Angeles",
        "90001",
        "1",
        "",
        "https://drive.google.com/design1",
        "",
        "https://drive.google.com/mockup1",
        "",
        "",
        "",
        "",
        "Name: Mia",
        "jane@example.com",
      ],
      // Continuation row (blank E, blank B/C -> inherits BEEFUL + FF_DONE)
      ["", "", "", "", "", "", "Floral Suncatcher - 8 x 8 inch", "", "", "", "", "", "", "", "2"],
      // Row 3: Reship order with Mechanize typo
      [
        "",
        "FF Mechanize",
        "Pending",
        "#TM38389",
        "#TM38389r",
        "Jane Doe",
        "Personalized Cat Ornament - 4x4",
        "",
        "US",
        "CA",
        "123 Main St",
        "",
        "Los Angeles",
        "90001",
        "1",
      ],
      // Row 4: Manual dot-code order
      [
        "",
        "dreamship",
        "",
        "12/5",
        "#17609997.36244",
        "John Smith",
        "Classic Tee - Black / L",
        "",
        "US",
        "TX",
        "456 Oak Ave",
        "",
        "Austin",
        "78701",
        "1",
      ],
    ];

    const parsed = parseLegacyFfmSheetRows({
      rows,
      year: 2026,
      month: 12,
      factories: FACTORIES,
    });

    expect(parsed).toHaveLength(3);

    // Order 1
    expect(parsed[0].orderCode).toBe("#TM38389");
    expect(parsed[0].orderCodeNorm).toBe("TM38389");
    expect(parsed[0].orderKind).toBe(FfmOrderKind.NORMAL);
    expect(parsed[0].orderMonth).toBe("2026-12");
    expect(parsed[0].items).toHaveLength(2);
    expect(parsed[0].items[0].factoryCode).toBe("BEEFUL");
    expect(parsed[0].items[0].status).toBe(FfmItemStatus.FF_DONE);
    expect(parsed[0].items[0].personalizeText).toBe("Name: Mia");
    expect(parsed[0].items[1].factoryCode).toBe("BEEFUL");
    expect(parsed[0].items[1].status).toBe(FfmItemStatus.FF_DONE);
    expect(parsed[0].items[1].quantity).toBe(2);

    // Order 2 (Reship)
    expect(parsed[1].orderKind).toBe(FfmOrderKind.RESHIP);
    expect(parsed[1].originalOrderCode).toBe("#TM38389");
    expect(parsed[1].items[0].factoryCode).toBe("MERCHIZE");
    expect(parsed[1].items[0].status).toBe(FfmItemStatus.PENDING);

    // Order 3 (Manual)
    expect(parsed[2].orderKind).toBe(FfmOrderKind.MANUAL);
    expect(parsed[2].manualOrderCode).toBe("#17609997.36244");
    expect(parsed[2].items[0].factoryCode).toBe("DREAMSHIP");
    expect(parsed[2].items[0].status).toBe(FfmItemStatus.ROUTED);
  });

  it("never assigns a future fallback orderDate when Col D is empty", () => {
    const now = new Date();
    const rows: string[][] = [
      [
        "",
        "",
        "",
        "",
        "#TM39246",
        "Bob Frame",
        "Suncatcher - 6x6",
        "",
        "US",
        "NY",
        "1 St",
        "",
        "NYC",
        "10001",
        "1",
      ],
    ];
    const parsed = parseLegacyFfmSheetRows({
      rows,
      year: now.getUTCFullYear(),
      month: now.getUTCMonth() + 1,
      factories: FACTORIES,
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0].orderDate.getTime()).toBeLessThanOrEqual(Date.now());
  });
});
