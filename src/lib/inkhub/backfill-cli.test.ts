import { describe, expect, it, vi } from "vitest";

import { enqueueInkhubCostBackfill, parseInkhubCostBackfillArgs } from "./backfill-cli";

describe("parseInkhubCostBackfillArgs", () => {
  it("parses a safe dry-run for every mapped store and expands date-only bounds", () => {
    expect(
      parseInkhubCostBackfillArgs([
        "--tenant-id",
        "tenant-1",
        "--from",
        "2026-08-01",
        "--to",
        "2026-08-02",
        "--dry-run",
      ]),
    ).toEqual({
      tenantId: "tenant-1",
      storeId: null,
      fromDate: "2026-08-01T00:00:00.000Z",
      toDate: "2026-08-02T23:59:59.999Z",
      dryRun: true,
    });
  });

  it("keeps an explicit timezone and limits the run to one store", () => {
    expect(
      parseInkhubCostBackfillArgs([
        "--tenant-id=tenant-1",
        "--store-id=store-1",
        "--from=2026-08-01T00:00:00+07:00",
        "--to=2026-08-02T23:59:59.999+07:00",
        "--enqueue",
      ]),
    ).toEqual({
      tenantId: "tenant-1",
      storeId: "store-1",
      fromDate: "2026-07-31T17:00:00.000Z",
      toDate: "2026-08-02T16:59:59.999Z",
      dryRun: false,
    });
  });

  it("accepts pnpm's separator and whitespace-only arguments from a copied multiline command", () => {
    expect(
      parseInkhubCostBackfillArgs([
        "--",
        " ",
        "--tenant-id",
        "tenant-1",
        " ",
        "--from",
        "2026-08-01T00:00:00+07:00",
        " ",
        "--to",
        "2026-08-13T23:59:59.999+07:00",
        " ",
        "--dry-run",
      ]),
    ).toEqual({
      tenantId: "tenant-1",
      storeId: null,
      fromDate: "2026-07-31T17:00:00.000Z",
      toDate: "2026-08-13T16:59:59.999Z",
      dryRun: true,
    });
  });

  it("requires exactly one execution mode", () => {
    expect(() =>
      parseInkhubCostBackfillArgs([
        "--tenant-id",
        "tenant-1",
        "--from",
        "2026-08-01",
        "--to",
        "2026-08-02",
      ]),
    ).toThrow("exactly one of --dry-run or --enqueue is required");

    expect(() =>
      parseInkhubCostBackfillArgs([
        "--tenant-id",
        "tenant-1",
        "--from",
        "2026-08-01",
        "--to",
        "2026-08-02",
        "--dry-run",
        "--enqueue",
      ]),
    ).toThrow("exactly one of --dry-run or --enqueue is required");
  });

  it("rejects an inverted range and unknown flags", () => {
    expect(() =>
      parseInkhubCostBackfillArgs([
        "--tenant-id",
        "tenant-1",
        "--from",
        "2026-08-03",
        "--to",
        "2026-08-02",
        "--dry-run",
      ]),
    ).toThrow("--from must be before or equal to --to");

    expect(() =>
      parseInkhubCostBackfillArgs([
        "--tenant-id",
        "tenant-1",
        "--from",
        "2026-08-01",
        "--to",
        "2026-08-02",
        "--dry-run",
        "--bogus",
      ]),
    ).toThrow("Unknown argument: --bogus");
  });
});

describe("enqueueInkhubCostBackfill", () => {
  const options = {
    tenantId: "tenant-1",
    storeId: null,
    fromDate: "2026-08-01T00:00:00.000Z",
    toDate: "2026-08-02T23:59:59.999Z",
    dryRun: true,
  };

  it("lists mapped stores without enqueueing during dry-run", async () => {
    const enqueue = vi.fn();
    const result = await enqueueInkhubCostBackfill(options, {
      findStores: async () => [
        { id: "store-1", name: "MC", inkhubShopId: 7 },
        { id: "store-2", name: "Unmapped", inkhubShopId: null },
      ],
      enqueue,
    });

    expect(result).toEqual({
      dryRun: true,
      targets: [
        {
          storeId: "store-1",
          storeName: "MC",
          shopId: 7,
          fromDate: options.fromDate,
          toDate: options.toDate,
        },
      ],
      jobs: [],
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("enqueues one backfill job per mapped store", async () => {
    const enqueue = vi
      .fn()
      .mockResolvedValueOnce({ id: "job-store-1" })
      .mockResolvedValueOnce({ id: "job-store-2" });
    const result = await enqueueInkhubCostBackfill(
      { ...options, dryRun: false },
      {
        findStores: async () => [
          { id: "store-1", name: "MC", inkhubShopId: 7 },
          { id: "store-2", name: "BT", inkhubShopId: 8 },
        ],
        enqueue,
      },
    );

    expect(enqueue).toHaveBeenCalledWith({
      tenantId: options.tenantId,
      storeId: "store-1",
      shopIds: [7],
      fromDate: options.fromDate,
      toDate: options.toDate,
    });
    expect(enqueue).toHaveBeenCalledWith({
      tenantId: options.tenantId,
      storeId: "store-2",
      shopIds: [8],
      fromDate: options.fromDate,
      toDate: options.toDate,
    });
    expect(result.jobs).toEqual([
      { storeId: "store-1", storeName: "MC", shopId: 7, jobId: "job-store-1" },
      { storeId: "store-2", storeName: "BT", shopId: 8, jobId: "job-store-2" },
    ]);
  });

  it("fails when the requested store is not mapped to InkHub", async () => {
    await expect(
      enqueueInkhubCostBackfill(
        { ...options, storeId: "missing", dryRun: true },
        {
          findStores: async () => [],
          enqueue: vi.fn(),
        },
      ),
    ).rejects.toThrow("No mapped InkHub stores matched the selection");
  });
});
