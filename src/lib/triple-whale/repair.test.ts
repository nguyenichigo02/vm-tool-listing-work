import { describe, expect, it, vi } from "vitest";

import { parseTripleWhaleRepairOptions, runTripleWhaleRepair } from "./repair";

describe("parseTripleWhaleRepairOptions", () => {
  it("parses a pnpm dry-run with the broad-range acknowledgement", () => {
    expect(
      parseTripleWhaleRepairOptions([
        "--",
        "--tenant-id",
        "tenant-1",
        "--to",
        "2026-08-14",
        "--all-records",
      ]),
    ).toEqual({
      tenantId: "tenant-1",
      to: "2026-08-14",
      allRecords: true,
      apply: false,
    });
  });

  it("requires tenant, end date, and the all-records acknowledgement", () => {
    expect(() => parseTripleWhaleRepairOptions([])).toThrow(
      "Missing required --tenant-id, --to, or --all-records",
    );
  });

  it("rejects non-calendar dates and unknown arguments", () => {
    expect(() =>
      parseTripleWhaleRepairOptions([
        "--tenant-id",
        "tenant-1",
        "--to",
        "08/14/2026",
        "--all-records",
      ]),
    ).toThrow("Dates must use YYYY-MM-DD");

    expect(() =>
      parseTripleWhaleRepairOptions([
        "--tenant-id",
        "tenant-1",
        "--to",
        "2026-08-14",
        "--all-records",
        "--bogus",
      ]),
    ).toThrow("Unknown argument: --bogus");
  });
});

describe("runTripleWhaleRepair", () => {
  it("does not sync any shop during dry-run", async () => {
    const syncRange = vi.fn();
    const result = await runTripleWhaleRepair(
      { tenantId: "tenant-1", to: "2026-08-14", allRecords: true, apply: false },
      {
        listCredentials: async () => [
          {
            id: "mc",
            customName: "MC",
            shopDomain: "mc.myshopify.com",
            syncFromDate: "2026-05-09",
            earliestStoredDate: "2026-05-01",
          },
        ],
        syncRange,
      },
    );

    expect(syncRange).not.toHaveBeenCalled();
    expect(result).toEqual({
      shops: [
        {
          credentialId: "mc",
          customName: "MC",
          shopDomain: "mc.myshopify.com",
          from: "2026-05-01",
          to: "2026-08-14",
          chunks: 4,
        },
      ],
      totalChunks: 4,
      applied: false,
    });
  });

  it("applies every shop and 31-day chunk sequentially", async () => {
    const calls: Array<{ credentialId: string; from: string; to: string }> = [];
    const result = await runTripleWhaleRepair(
      { tenantId: "tenant-1", to: "2026-07-15", allRecords: true, apply: true },
      {
        listCredentials: async () => [
          {
            id: "mc",
            customName: "MC",
            shopDomain: "mc.myshopify.com",
            syncFromDate: "2026-06-01",
            earliestStoredDate: null,
          },
          {
            id: "tm",
            customName: "TM",
            shopDomain: "tm.myshopify.com",
            syncFromDate: "2026-07-10",
            earliestStoredDate: "2026-07-10",
          },
        ],
        syncRange: async (input) => {
          calls.push(input);
        },
      },
    );

    expect(calls).toEqual([
      { credentialId: "mc", from: "2026-06-01", to: "2026-07-01" },
      { credentialId: "mc", from: "2026-07-02", to: "2026-07-15" },
      { credentialId: "tm", from: "2026-07-10", to: "2026-07-15" },
    ]);
    expect(result).toMatchObject({ totalChunks: 3, applied: true });
  });

  it("rejects a credential whose repair start is after the end date", async () => {
    const syncRange = vi.fn();
    await expect(
      runTripleWhaleRepair(
        { tenantId: "tenant-1", to: "2026-05-08", allRecords: true, apply: true },
        {
          listCredentials: async () => [
            {
              id: "mc",
              customName: "MC",
              shopDomain: "mc.myshopify.com",
              syncFromDate: "2026-05-09",
              earliestStoredDate: null,
            },
          ],
          syncRange,
        },
      ),
    ).rejects.toThrow("Credential repair start date must be on or before to");
    expect(syncRange).not.toHaveBeenCalled();
  });
});
