import {
  isAutoQueueDesignAssetKey,
  isSafeStorageKey,
  type RetentionListingSnapshot,
  type RetentionMockupJobSnapshot,
} from "./retention-policy";

export type WizardRetentionTrack = "published" | "abandoned";
export type WizardRetentionDecision =
  | { track: WizardRetentionTrack; completedAt: Date }
  | { reason: string };

const activePublish = new Set(["PENDING", "RUNNING", "WAITING_EXTERNAL", "RETRY_SCHEDULED"]);
const activeOutbox = new Set(["PENDING", "DISPATCHING", "WAITING_EXTERNAL"]);
const activeMockup = new Set(["pending", "queued", "running", "processing"]);

export function classifyWizardRetention(input: {
  cutoff: Date;
  updatedAt: Date;
  activityDates: Date[];
  expectedUnitIds: string[];
  listingUnitIds: string[];
  listings: RetentionListingSnapshot[];
  mockupJobs: RetentionMockupJobSnapshot[];
}): WizardRetentionDecision {
  if (input.mockupJobs.some((job) => activeMockup.has(job.status.toLowerCase()))) {
    return { reason: "MOCKUP_JOB_ACTIVE" };
  }
  for (const listing of input.listings) {
    if (listing.activePublishAttemptId) return { reason: "PUBLISH_ATTEMPT_ACTIVE" };
    if (listing.publishJobs.some((job) => activePublish.has(job.status)))
      return { reason: "PUBLISH_JOB_ACTIVE" };
    if (listing.publishAttempts.some((attempt) => activePublish.has(attempt.status)))
      return { reason: "PUBLISH_ATTEMPT_ACTIVE" };
    if (
      listing.publishAttempts.some(
        (attempt) => attempt.outbox && activeOutbox.has(attempt.outbox.status),
      )
    ) {
      return { reason: "PUBLISH_OUTBOX_ACTIVE" };
    }
  }

  const latestAttempts = input.listings.map(
    (listing) => [...listing.publishAttempts].sort((a, b) => b.attemptNo - a.attemptNo)[0],
  );
  const represented = new Set(input.listingUnitIds);
  const allUnitsPublished =
    input.expectedUnitIds.length > 0 && input.expectedUnitIds.every((id) => represented.has(id));
  const successful =
    input.listings.length > 0 &&
    allUnitsPublished &&
    input.listings.every(
      (listing, index) =>
        listing.status === "ACTIVE" &&
        Boolean(listing.publishedAt) &&
        latestAttempts[index]?.status === "SUCCEEDED",
    );
  if (successful) {
    if (input.listings.some((listing) => !listing.shopifyProductId || !listing.printifyProductId)) {
      return { reason: "PROVIDER_IDS_MISSING" };
    }
    const completedAt = new Date(
      Math.max(
        ...input.listings.map((listing, index) =>
          Math.max(
            listing.publishedAt?.getTime() ?? 0,
            latestAttempts[index]?.completedAt?.getTime() ?? 0,
          ),
        ),
      ),
    );
    return completedAt > input.cutoff
      ? { reason: "RETENTION_NOT_REACHED" }
      : { track: "published", completedAt };
  }
  // A mixed/archived wizard can still own a live or previously published product.
  // Never route those listings through the destructive abandoned branch.
  if (
    input.listings.some(
      (listing) =>
        listing.status === "ACTIVE" ||
        listing.shopifyProductId ||
        listing.publishedAt ||
        listing.publishAttempts.some((attempt) => attempt.status === "SUCCEEDED"),
    )
  ) {
    return { reason: "PARTIAL_OR_PREVIOUS_SUCCESS" };
  }
  const activity = [input.updatedAt, ...input.activityDates];
  for (const job of input.mockupJobs) if (job.updatedAt) activity.push(job.updatedAt);
  for (const listing of input.listings) {
    if (listing.createdAt) activity.push(listing.createdAt);
    for (const attempt of listing.publishAttempts) {
      for (const time of [attempt.createdAt, attempt.updatedAt, attempt.completedAt])
        if (time) activity.push(time);
    }
    for (const job of listing.publishJobs) {
      for (const time of [job.createdAt, job.completedAt, job.nextRetryAt])
        if (time) activity.push(time);
    }
  }
  const completedAt = new Date(Math.max(...activity.map((time) => time.getTime())));
  return completedAt > input.cutoff
    ? { reason: "ABANDONED_RECENTLY_ACTIVE" }
    : { track: "abandoned", completedAt };
}

// Design ownership comes from database relations, not the historical upload filename.
export function isWizardDesignUploadKey(key: string, kind: "original" | "preview"): boolean {
  if (isAutoQueueDesignAssetKey(key)) return true;
  return (
    isSafeStorageKey(key) &&
    key.split("/").length === 2 &&
    key.startsWith(kind === "original" ? "originals/" : "previews/")
  );
}

export function isWizardMockupKey(
  key: string,
  draftId: string,
  jobIds: Set<string>,
  imageId: string,
): boolean {
  if (!isSafeStorageKey(key)) return false;
  if (/^mockups\/printify_[^/]+\.(png|jpe?g|webp)$/i.test(key)) return true;
  if (key === `mockups/composite_${imageId}.png`) return true;
  if (key.startsWith(`custom-mockups/drafts/${draftId}/`)) return true;
  return key.startsWith("custom-mockups/renders/") && jobIds.has(key.split("/")[2]);
}
