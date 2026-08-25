import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getWizardAccessState } from "./publish-lock";

type Listing = {
  status: string;
  activePublishAttemptId?: string | null;
  publishJobs?: Array<{ status: string }>;
};

describe("getWizardAccessState", () => {
  it("keeps an unpublished draft editable and hard-deletable", () => {
    const access = getWizardAccessState({
      draftStatus: "DRAFT",
      listings: [],
    });

    assert.equal(access.state, "EDITABLE");
    assert.equal(access.canEdit, true);
    assert.equal(access.canGenerateMockups, true);
    assert.equal(access.canHardDelete, true);
    assert.equal(access.canArchive, false);
    assert.equal(access.onlyStep5, false);
  });

  it("locks a successful wizard to Step 5 while allowing archive", () => {
    const access = getWizardAccessState({
      draftStatus: "PUBLISHED",
      listings: [{ status: "ACTIVE" }],
    });

    assert.equal(access.state, "SUCCESS");
    assert.equal(access.canEdit, false);
    assert.equal(access.canGenerateMockups, false);
    assert.equal(access.canHardDelete, false);
    assert.equal(access.canArchive, true);
    assert.equal(access.onlyStep5, true);
    assert.equal(access.readOnly, true);
  });

  it("locks a publish in progress to Step 5", () => {
    const access = getWizardAccessState({
      draftStatus: "PUBLISHED",
      listings: [
        {
          status: "PUBLISHING",
          activePublishAttemptId: "attempt-1",
          publishJobs: [{ status: "RUNNING" }],
        },
      ],
    });

    assert.equal(access.state, "PUBLISHING");
    assert.equal(access.canEdit, false);
    assert.equal(access.canGenerateMockups, false);
    assert.equal(access.canHardDelete, false);
    assert.equal(access.canArchive, false);
    assert.equal(access.onlyStep5, true);
  });

  it("keeps a failed publish editable when no listing succeeded", () => {
    const access = getWizardAccessState({
      draftStatus: "PUBLISHED",
      listings: [{ status: "FAILED", publishJobs: [{ status: "FAILED" }] }],
    });

    assert.equal(access.state, "EDITABLE");
    assert.equal(access.canEdit, true);
    assert.equal(access.canGenerateMockups, true);
    assert.equal(access.canHardDelete, true);
    assert.equal(access.onlyStep5, false);
  });

  it("locks partial success to Step 5 without treating it as fully read-only", () => {
    const listing: Listing = { status: "ACTIVE" };
    const failedListing: Listing = {
      status: "PARTIAL_FAILURE",
      publishJobs: [{ status: "FAILED" }],
    };
    const access = getWizardAccessState({
      draftStatus: "PUBLISHED",
      listings: [listing, failedListing],
    });

    assert.equal(access.state, "PARTIAL_ACTIVE");
    assert.equal(access.canEdit, false);
    assert.equal(access.canGenerateMockups, false);
    assert.equal(access.canHardDelete, false);
    assert.equal(access.canArchive, false);
    assert.equal(access.onlyStep5, true);
    assert.equal(access.readOnly, false);
  });
});
