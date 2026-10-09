export type WizardAccessState = "EDITABLE" | "PUBLISHING" | "PARTIAL_ACTIVE" | "SUCCESS";

export interface WizardPublishJobLike {
  status?: string | null;
}

export interface WizardPublishListingLike {
  status?: string | null;
  activePublishAttemptId?: string | null;
  publishJobs?: readonly WizardPublishJobLike[];
}

export interface WizardAccess {
  state: WizardAccessState;
  canEdit: boolean;
  canGenerateMockups: boolean;
  canHardDelete: boolean;
  canArchive: boolean;
  onlyStep5: boolean;
  readOnly: boolean;
}

export class WizardDraftLockedError extends Error {
  readonly code = "WIZARD_LOCKED";
  readonly state: Exclude<WizardAccessState, "EDITABLE">;

  constructor(state: Exclude<WizardAccessState, "EDITABLE">) {
    super(
      state === "SUCCESS"
        ? "Wizard đã publish thành công và chỉ còn xem ở Step 5"
        : "Wizard đang publish hoặc đã publish một phần; chỉ được thao tác ở Step 5",
    );
    this.name = "WizardDraftLockedError";
    this.state = state;
  }
}

export function getWizardAccessState(input: {
  draftStatus?: string | null;
  assetRetentionState?: string | null;
  listings?: readonly WizardPublishListingLike[] | null;
}): WizardAccess {
  const listings = input.listings ?? [];
  const allActive = listings.length > 0 && listings.every((listing) => listing.status === "ACTIVE");
  const hasActiveListing = listings.some((listing) => listing.status === "ACTIVE");
  const hasRunningPublish = listings.some(
    (listing) =>
      listing.status === "PUBLISHING" ||
      Boolean(listing.activePublishAttemptId) ||
      (listing.publishJobs ?? []).some(
        (job) =>
          job.status === "PENDING" || job.status === "RUNNING" || job.status === "RETRY_SCHEDULED",
      ),
  );

  const state: WizardAccessState =
    input.assetRetentionState && input.assetRetentionState !== "RETAINED"
      ? "SUCCESS"
      : allActive
        ? "SUCCESS"
        : hasRunningPublish
          ? "PUBLISHING"
          : hasActiveListing
            ? "PARTIAL_ACTIVE"
            : "EDITABLE";

  return {
    state,
    canEdit: state === "EDITABLE",
    canGenerateMockups: state === "EDITABLE",
    canHardDelete: state === "EDITABLE",
    canArchive: state === "SUCCESS",
    onlyStep5: state !== "EDITABLE",
    readOnly: state === "SUCCESS",
  };
}
