import type { GoogleSheetsClient } from "./google-sheets";
import { normalizeOrderCode, normText } from "./normalize";

export interface CustomDesignEntry {
  orderCode: string;
  status: string;
  title: string;
  customText: string;
  size: string;
  designLink: string;
  designer?: string;
}

export interface CustomDesignRowInput {
  dateLabel: string;
  orderCode: string;
  title: string;
  customText: string;
  size: string;
}

/**
 * Abstraction layer for Designer's Custom Design workflow.
 * Currently backed by Google Sheet Custom; can be swapped to a PostgreSQL
 * Designer Portal later without changing Merchize or FFM logic.
 */
export interface CustomDesignAdapter {
  readEntries(tabName: string): Promise<CustomDesignEntry[]>;
  appendRows(tabName: string, rows: CustomDesignRowInput[]): Promise<number>;
}

/**
 * Google Sheets implementation matching MERCH_Push.gs column layout:
 * A: DATE, B: DESIGNER, C: ORDER, D: STATUS, E: TITLE, F: CUSTOM, G: SIZE, H: DES
 */
export class GoogleSheetCustomAdapter implements CustomDesignAdapter {
  constructor(
    private readonly client: GoogleSheetsClient,
    private readonly customSheetId: string,
  ) {}

  async readEntries(tabName: string): Promise<CustomDesignEntry[]> {
    const values = await this.client.readRange(this.customSheetId, `'${tabName}'!A2:H5000`);
    const entries: CustomDesignEntry[] = [];
    for (const row of values) {
      const orderCode = normalizeOrderCode(row[2]);
      if (!orderCode) continue;
      entries.push({
        designer: (row[1] ?? "").trim(),
        orderCode,
        status: normText(row[3]),
        title: (row[4] ?? "").trim(),
        customText: (row[5] ?? "").trim(),
        size: (row[6] ?? "").trim(),
        designLink: (row[7] ?? "").trim(),
      });
    }
    return entries;
  }

  async appendRows(tabName: string, rows: CustomDesignRowInput[]): Promise<number> {
    if (rows.length === 0) return 0;
    const sheetRows = rows.map((r) => [
      r.dateLabel,
      "", // Designer column left blank
      r.orderCode,
      "", // Status column left blank
      r.title,
      r.customText,
      r.size,
      "", // Design link left blank
    ]);
    const res = await this.client.appendRows(this.customSheetId, `'${tabName}'!A:H`, sheetRows);
    return res.updatedRows;
  }
}
