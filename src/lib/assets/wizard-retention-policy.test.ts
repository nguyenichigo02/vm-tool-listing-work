import { describe, expect, it } from "vitest";
import type { RetentionListingSnapshot } from "./retention-policy";
import {
  classifyWizardRetention,
  isWizardDesignUploadKey,
  isWizardMockupKey,
} from "./wizard-retention-policy";

const old = new Date("2026-08-01T00:00:00Z");
const cutoff = new Date("2026-09-09T00:00:00Z");
const recent = new Date("2026-10-01T00:00:00Z");
const listing: RetentionListingSnapshot = {
  id: "listing",
  status: "ACTIVE",
  publishedAt: old,
  createdAt: old,
  activePublishAttemptId: null,
  shopifyProductId: "shopify",
  printifyProductId: "printify",
  publishAttempts: [
    { attemptNo: 1, status: "SUCCEEDED", completedAt: old, outbox: { status: "DISPATCHED" } },
  ],
  publishJobs: [],
};
const input = () => ({
  cutoff,
  updatedAt: old,
  activityDates: [],
  expectedUnitIds: ["pair", "independent"],
  listingUnitIds: ["pair", "independent"],
  listings: [structuredClone(listing), { ...structuredClone(listing), id: "listing2" }],
  mockupJobs: [],
});

describe("wizard retention selection", () => {
  it("requires every pair and independent publish unit to succeed", () => {
    expect(classifyWizardRetention(input())).toEqual({ track: "published", completedAt: old });
    expect(classifyWizardRetention({ ...input(), listingUnitIds: ["pair"] })).toEqual({
      reason: "PARTIAL_OR_PREVIOUS_SUCCESS",
    });
  });
  it("counts 30 days from the LAST successful completion", () => {
    const sample = input();
    sample.listings[1].publishAttempts[0].completedAt = recent;
    expect(classifyWizardRetention(sample)).toEqual({ reason: "RETENTION_NOT_REACHED" });
    sample.listings[1].publishAttempts[0].completedAt = cutoff;
    expect(classifyWizardRetention(sample)).toEqual({ track: "published", completedAt: cutoff });
  });
  it("does not equate a submitted wizard with success", () => {
    const sample = input();
    sample.listings.forEach((row) => {
      row.status = "FAILED";
      row.publishedAt = null;
      row.shopifyProductId = null;
      row.publishAttempts[0].status = "FAILED";
    });
    expect(classifyWizardRetention(sample)).toEqual({ track: "abandoned", completedAt: old });
  });
  it("hard-delete eligibility uses all recent activity for non-success wizards", () => {
    expect(classifyWizardRetention({ ...input(), listings: [], activityDates: [recent] })).toEqual({
      reason: "ABANDONED_RECENTLY_ACTIVE",
    });
    expect(classifyWizardRetention({ ...input(), listings: [] })).toEqual({
      track: "abandoned",
      completedAt: old,
    });
  });
  it("protects partially successful and previously published listings", () => {
    const sample = input();
    sample.listings[1].status = "FAILED";
    expect(classifyWizardRetention(sample)).toEqual({ reason: "PARTIAL_OR_PREVIOUS_SUCCESS" });
    sample.listings.forEach((row) => {
      row.status = "ARCHIVED";
    });
    expect(classifyWizardRetention(sample)).toEqual({ reason: "PARTIAL_OR_PREVIOUS_SUCCESS" });
  });
  it.each(["WAITING_EXTERNAL", "RETRY_SCHEDULED", "RUNNING", "PENDING"])(
    "protects %s publish jobs",
    (status) => {
      const sample = input();
      sample.listings[0].publishJobs.push({ status });
      expect(classifyWizardRetention(sample)).toEqual({ reason: "PUBLISH_JOB_ACTIVE" });
    },
  );
  it("checks active attempts and outboxes even when they are not the latest attempt", () => {
    const sample = input();
    sample.listings[0].publishAttempts.push({
      attemptNo: 0,
      status: "FAILED",
      outbox: { status: "WAITING_EXTERNAL" },
    });
    expect(classifyWizardRetention(sample)).toEqual({ reason: "PUBLISH_OUTBOX_ACTIVE" });
  });
  it("never purges while a mockup job is running", () => {
    expect(
      classifyWizardRetention({ ...input(), mockupJobs: [{ id: "job", status: "running" }] }),
    ).toEqual({ reason: "MOCKUP_JOB_ACTIVE" });
  });
});

describe("wizard-owned storage keys", () => {
  it("accepts historical filenames using database ownership rather than design ID", () => {
    expect(isWizardDesignUploadKey("originals/upload-uuid.png", "original")).toBe(true);
    expect(isWizardDesignUploadKey("previews/other-uuid.webp", "preview")).toBe(true);
    for (const path of [
      "/originals/a.png",
      "originals/../a.png",
      "originals/sub/a.png",
      "https://host/a.png",
    ])
      expect(isWizardDesignUploadKey(path, "original")).toBe(false);
  });
  it("includes cached Printify mockups but scopes render ownership to this wizard's jobs", () => {
    const jobs = new Set(["job1"]);
    expect(isWizardMockupKey("mockups/printify_cached.webp", "wizard", jobs, "image")).toBe(true);
    expect(
      isWizardMockupKey("custom-mockups/renders/job1/image.webp", "wizard", jobs, "image"),
    ).toBe(true);
    expect(
      isWizardMockupKey("custom-mockups/renders/other/image.webp", "wizard", jobs, "image"),
    ).toBe(false);
    expect(
      isWizardMockupKey("custom-mockups/templates/shared/image.webp", "wizard", jobs, "image"),
    ).toBe(false);
  });
});
