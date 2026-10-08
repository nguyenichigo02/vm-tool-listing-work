import { describe, expect, it } from "vitest";
import {
  getExpectedPrintifyArtworkIds,
  getRetentionBlockReason,
  isDesignUploadAssetKey,
  isMockupJobOwnedByDesign,
  isRetentionOwnedAssetKey,
  isSafeStorageKey,
  maxListingThumbnailEdge,
  type RetentionListingSnapshot,
  retentionCutoff,
} from "./retention-policy";

const cutoff = new Date("2026-09-07T00:00:00.000Z");

function successfulListing(
  overrides: Partial<RetentionListingSnapshot> = {},
): RetentionListingSnapshot {
  return {
    id: "listing-1",
    status: "ACTIVE",
    publishedAt: new Date("2026-08-01T00:00:00.000Z"),
    activePublishAttemptId: null,
    shopifyProductId: "gid://shopify/Product/1",
    printifyProductId: "printify-1",
    publishAttempts: [{ attemptNo: 1, status: "SUCCEEDED", outbox: { status: "DISPATCHED" } }],
    publishJobs: [{ status: "SUCCEEDED" }, { status: "SUCCEEDED" }],
    ...overrides,
  };
}

describe("listing asset retention policy", () => {
  it("uses elapsed UTC time for the 30-day retention boundary", () => {
    expect(retentionCutoff(new Date("2026-10-07T00:00:00.000Z")).toISOString()).toBe(
      "2026-09-07T00:00:00.000Z",
    );
    expect(
      getRetentionBlockReason({
        listings: [successfulListing()],
        drafts: [],
        mockupJobs: [],
        cutoff,
      }),
    ).toBeNull();
  });

  it.each([
    [
      "a recent publish",
      { publishedAt: new Date("2026-10-06T23:59:59.000Z") },
      "RETENTION_NOT_REACHED",
    ],
    ["a partial listing", { status: "PARTIAL_FAILURE" }, "LISTING_NOT_ACTIVE"],
    ["a listing without provider IDs", { printifyProductId: null }, "PROVIDER_IDS_MISSING"],
    [
      "a running publish job",
      { publishJobs: [{ status: "WAITING_EXTERNAL" }] },
      "PUBLISH_JOB_ACTIVE",
    ],
    [
      "a failed latest attempt",
      { publishAttempts: [{ attemptNo: 2, status: "FAILED", outbox: null }] },
      "LATEST_ATTEMPT_NOT_SUCCESSFUL",
    ],
  ])("blocks cleanup for %s", (_label, overrides, expected) => {
    expect(
      getRetentionBlockReason({
        listings: [successfulListing(overrides)],
        drafts: [],
        mockupJobs: [],
        cutoff,
      }),
    ).toBe(expected);
  });

  it("blocks a design while another draft or mockup job can still consume its files", () => {
    expect(
      getRetentionBlockReason({
        listings: [successfulListing()],
        drafts: [{ id: "draft-2", status: "READY", listingIds: [] }],
        mockupJobs: [],
        cutoff,
      }),
    ).toBe("DRAFT_STILL_EDITABLE");
    expect(
      getRetentionBlockReason({
        listings: [successfulListing()],
        drafts: [],
        mockupJobs: [{ id: "job-1", status: "running" }],
        cutoff,
      }),
    ).toBe("MOCKUP_JOB_ACTIVE");
  });

  it("blocks linked drafts without their own listing because the wizard may still be editable", () => {
    expect(
      getRetentionBlockReason({
        listings: [successfulListing()],
        drafts: [{ id: "draft-2", status: "PUBLISHED", listingIds: [] }],
        mockupJobs: [],
        cutoff,
      }),
    ).toBe("DRAFT_STILL_EDITABLE");
  });

  it("accepts only owner-scoped local keys for purge", () => {
    expect(isDesignUploadAssetKey("originals/design-1.png", "design-1", "original")).toBe(true);
    expect(isDesignUploadAssetKey("previews/design-1.webp", "design-1", "preview")).toBe(true);
    expect(
      isDesignUploadAssetKey("custom-mockups/renders/job-1/design-1.png", "design-1", "original"),
    ).toBe(false);
    expect(isRetentionOwnedAssetKey("originals/design-1.png", "design-1")).toBe(true);
    expect(isRetentionOwnedAssetKey("previews/design-1.webp", "design-1")).toBe(true);
    expect(isRetentionOwnedAssetKey("custom-mockups/renders/job-1/image.webp", "design-1")).toBe(
      true,
    );
    expect(isRetentionOwnedAssetKey("templates/shared/mockup.webp", "design-1")).toBe(false);
    expect(isRetentionOwnedAssetKey("../outside.png", "design-1")).toBe(false);
    expect(isSafeStorageKey("custom-mockups/renders/job-1/image.webp")).toBe(true);
    expect(isSafeStorageKey("custom-mockups/renders/../../outside.png")).toBe(false);
    expect(isSafeStorageKey("https://cdn.printify.com/image.webp")).toBe(false);
  });

  it("bounds configured thumbnail sizes", () => {
    expect(maxListingThumbnailEdge("300")).toBe(300);
    expect(maxListingThumbnailEdge("20")).toBe(128);
    expect(maxListingThumbnailEdge("1200")).toBe(768);
    expect(maxListingThumbnailEdge("invalid")).toBe(384);
  });

  it("attributes mockup jobs to a design via designId or its draft design", () => {
    expect(isMockupJobOwnedByDesign({ designId: "design-1" }, "design-1")).toBe(true);
    expect(
      isMockupJobOwnedByDesign(
        { designId: null, draftDesign: { designId: "design-1" } },
        "design-1",
      ),
    ).toBe(true);
    expect(
      isMockupJobOwnedByDesign(
        { designId: "design-2", draftDesign: { designId: "design-2" } },
        "design-1",
      ),
    ).toBe(false);
    expect(isMockupJobOwnedByDesign({ designId: null, draftDesign: null }, "design-1")).toBe(
      false,
    );
  });

  it("requires the exact Printify artwork IDs for a listing, including both sides of a pair", () => {
    expect(
      getExpectedPrintifyArtworkIds({
        designId: "dark-design",
        listingDesignId: null,
        wizardDraft: null,
        wizardDraftDesign: null,
        wizardDraftDesignPair: {
          lightDesign: {
            designId: "light-design",
            printifyImageId: "light-old",
            printifyPublishImageId: "light-published",
          },
          darkDesign: {
            designId: "dark-design",
            printifyImageId: "dark-old",
            printifyPublishImageId: "dark-published",
          },
        },
      }),
    ).toEqual(["light-published", "dark-published"]);

    expect(
      getExpectedPrintifyArtworkIds({
        designId: "dark-design",
        listingDesignId: null,
        wizardDraft: null,
        wizardDraftDesign: null,
        wizardDraftDesignPair: {
          lightDesign: {
            designId: "light-design",
            printifyImageId: "light-old",
            printifyPublishImageId: null,
          },
          darkDesign: {
            designId: "dark-design",
            printifyImageId: null,
            printifyPublishImageId: null,
          },
        },
      }),
    ).toBeNull();
  });
});
