import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildQuotaWindows,
  countVariantsToPublish,
  formatQuotaTime,
  planVariantPublishSlot,
  SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS,
} from "./shopify-variant-quota";

const H = 60 * 60_000;
const t0 = new Date("2026-09-29T12:41:00Z");
const at = (hoursAfterT0: number) => new Date(t0.getTime() + hoursAfterT0 * H);

describe("buildQuotaWindows", () => {
  it("starts a new 24h window at the first event after the previous window expired", () => {
    const windows = buildQuotaWindows([
      { at: at(0), variants: 600 },
      { at: at(4), variants: 200 },
      { at: at(25), variants: 100 },
    ]);
    assert.equal(windows.length, 2);
    assert.equal(windows[0].variants, 800);
    assert.equal(windows[0].end, at(24).getTime());
    assert.equal(windows[1].start, at(25).getTime());
  });

  it("ignores zero-variant events", () => {
    assert.equal(buildQuotaWindows([{ at: at(0), variants: 0 }]).length, 0);
  });
});

describe("planVariantPublishSlot", () => {
  it("publishes now when the current window has room", () => {
    const plan = planVariantPublishSlot({
      now: at(2),
      needed: 300,
      creations: [{ at: at(0), variants: 500 }],
      inFlightVariants: 0,
      scheduled: [],
    });
    assert.equal(plan.decision, "NOW");
    assert.equal(plan.used, 500);
    assert.equal(plan.remaining, 400);
    assert.equal(plan.resetAt?.getTime(), at(24).getTime());
  });

  it("counts in-flight variants against the current window", () => {
    const plan = planVariantPublishSlot({
      now: at(2),
      needed: 300,
      creations: [{ at: at(0), variants: 500 }],
      inFlightVariants: 200,
      scheduled: [],
    });
    assert.equal(plan.decision, "SCHEDULE");
  });

  it("schedules the whole draft right after the window resets (+buffer)", () => {
    const plan = planVariantPublishSlot({
      now: at(5),
      needed: 552,
      creations: [{ at: at(0), variants: 2619 }],
      inFlightVariants: 0,
      scheduled: [],
    });
    assert.equal(plan.decision, "SCHEDULE");
    assert.equal(plan.remaining, 0);
    assert.equal(
      plan.scheduledFor?.getTime(),
      at(24).getTime() + SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS,
    );
  });

  it("pushes a draft to the following window when earlier reservations fill the next one", () => {
    const firstSlot = new Date(at(24).getTime() + SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS);
    const plan = planVariantPublishSlot({
      now: at(5),
      needed: 552,
      creations: [{ at: at(0), variants: 2619 }],
      inFlightVariants: 0,
      scheduled: [{ at: firstSlot, variants: 552 }],
    });
    assert.equal(plan.decision, "SCHEDULE");
    assert.equal(
      plan.scheduledFor?.getTime(),
      firstSlot.getTime() + 24 * H + SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS,
    );
  });

  it("rejects drafts larger than the daily budget", () => {
    const plan = planVariantPublishSlot({
      now: at(5),
      needed: 901,
      creations: [],
      inFlightVariants: 0,
      scheduled: [],
    });
    assert.equal(plan.decision, "TOO_LARGE");
    assert.equal(plan.scheduledFor, null);
  });

  it("publishes now when there is no active window", () => {
    const plan = planVariantPublishSlot({
      now: at(30),
      needed: 552,
      creations: [{ at: at(0), variants: 2619 }],
      inFlightVariants: 0,
      scheduled: [],
    });
    assert.equal(plan.decision, "NOW");
    assert.equal(plan.used, 0);
    assert.equal(plan.resetAt, null);
  });
});

describe("countVariantsToPublish", () => {
  const units = [
    { unitType: "PAIR" as const, unitId: "pair-1", selectedCount: 56 },
    { unitType: "PAIR" as const, unitId: "pair-2", selectedCount: 56 },
    { unitType: "DESIGN" as const, unitId: "dd-1", selectedCount: 48 },
  ];

  it("counts units without listings and failed listings, skips active/publishing ones", () => {
    const total = countVariantsToPublish(units, [
      { status: "ACTIVE", wizardDraftDesignId: "x", wizardDraftDesignPairId: "pair-1" },
      { status: "FAILED", wizardDraftDesignId: "y", wizardDraftDesignPairId: "pair-2" },
    ]);
    assert.equal(total, 56 + 48);
  });

  it("skips listings still publishing", () => {
    const total = countVariantsToPublish(units.slice(2), [
      { status: "PUBLISHING", wizardDraftDesignId: "dd-1", wizardDraftDesignPairId: null },
    ]);
    assert.equal(total, 0);
  });
});

describe("formatQuotaTime", () => {
  it("formats in Asia/Ho_Chi_Minh", () => {
    assert.equal(formatQuotaTime("2026-09-30T12:51:00.000Z"), "19:51 30/09");
    assert.equal(formatQuotaTime("2026-09-30T17:00:00.000Z"), "00:00 01/10");
  });
});
