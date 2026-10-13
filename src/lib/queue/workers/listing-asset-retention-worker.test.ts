import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  add: vi.fn(),
  processor: null as null | ((job: { data: Record<string, unknown> }) => Promise<unknown>),
}));
vi.mock("@/lib/assets/listing-retention-cleanup", () => ({ runListingAssetRetention: mocks.run }));
vi.mock("@/lib/queue/queue", () => ({
  LISTING_ASSET_RETENTION_QUEUE_NAME: "listing-asset-retention",
  redisConnection: {},
  getListingAssetRetentionQueue: () => ({
    add: mocks.add,
    getJobScheduler: async () => ({ key: "existing" }),
  }),
}));
vi.mock("bullmq", () => ({
  Worker: class {
    constructor(_name: string, processor: typeof mocks.processor) {
      mocks.processor = processor;
    }
    on() {}
  },
}));

import {
  nextSundayAtThreeAmHcm,
  startListingAssetRetentionWorker,
} from "./listing-asset-retention-worker";

beforeEach(() => {
  vi.clearAllMocks();
  delete (globalThis as { listingAssetRetentionWorker?: unknown }).listingAssetRetentionWorker;
  vi.stubEnv("LISTING_ASSET_RETENTION_SCHEDULER_ENABLED", "true");
  vi.stubEnv("LISTING_ASSET_RETENTION_DELETE_ENABLED", "true");
});
afterEach(() => vi.unstubAllEnvs());

describe("listing asset retention scheduler", () => {
  it("sets the first scheduler run to the next upcoming 03:00 in Ho Chi Minh City", () => {
    expect(nextSundayAtThreeAmHcm(new Date("2026-10-10T19:30:00.000Z")).toISOString()).toBe(
      "2026-10-10T20:00:00.000Z",
    );
  });

  it("does not schedule an immediate run when worker startup is after the weekly slot", () => {
    expect(nextSundayAtThreeAmHcm(new Date("2026-10-10T20:30:00.000Z")).toISOString()).toBe(
      "2026-10-17T20:00:00.000Z",
    );
  });

  it("keeps deletion opt-in and schedules bounded continuation passes", () => {
    const source = readFileSync(
      new URL("./listing-asset-retention-worker.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('process.env.LISTING_ASSET_RETENTION_DELETE_ENABLED === "true"');
    expect(source).toContain("result.continuationAfterId");
    expect(source).toContain('"listing-asset-retention-continuation"');
  });

  it("schedules an unused-design continuation and passes its cursor without restarting wizard scans", async () => {
    mocks.run
      .mockResolvedValueOnce({ continuationAfterId: null, unusedDesignContinuationAfterId: "a" })
      .mockResolvedValueOnce({ continuationAfterId: null, unusedDesignContinuationAfterId: null });
    await startListingAssetRetentionWorker();
    await mocks.processor!({ data: {} });
    expect(mocks.add).toHaveBeenCalledWith(
      "listing-asset-retention-continuation",
      { unusedDesignsOnly: true, afterUnusedDesignId: "a" },
      expect.objectContaining({ delay: 5000 }),
    );
    await mocks.processor!({ data: { unusedDesignsOnly: true, afterUnusedDesignId: "a" } });
    expect(mocks.run).toHaveBeenLastCalledWith({
      mode: "delete",
      unusedDesignsOnly: true,
      afterUnusedDesignId: "a",
    });
    expect(mocks.add).toHaveBeenCalledTimes(1);
  });

  it("uses dry-run for both phases unless deletion is enabled", async () => {
    vi.stubEnv("LISTING_ASSET_RETENTION_DELETE_ENABLED", "false");
    mocks.run.mockResolvedValue({
      continuationAfterId: null,
      unusedDesignContinuationAfterId: null,
    });
    await startListingAssetRetentionWorker();
    await mocks.processor!({ data: { unusedDesignsOnly: true, afterUnusedDesignId: "a" } });
    expect(mocks.run).toHaveBeenCalledWith({
      mode: "dry-run",
      unusedDesignsOnly: true,
      afterUnusedDesignId: "a",
    });
  });
});
