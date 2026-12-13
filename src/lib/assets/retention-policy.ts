export const DEFAULT_RETENTION_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

const ACTIVE_PUBLISH_STATUSES = new Set([
  "PENDING",
  "RUNNING",
  "WAITING_EXTERNAL",
  "RETRY_SCHEDULED",
]);

const ACTIVE_OUTBOX_STATUSES = new Set(["PENDING", "DISPATCHING", "WAITING_EXTERNAL"]);
const ACTIVE_MOCKUP_STATUSES = new Set(["pending", "queued", "running", "processing"]);

export type RetentionListingSnapshot = {
  id: string;
  status: string;
  publishedAt: Date | null;
  createdAt?: Date;
  activePublishAttemptId: string | null;
  shopifyProductId: string | null;
  printifyProductId: string | null;
  publishAttempts: Array<{
    attemptNo: number;
    status: string;
    createdAt?: Date;
    updatedAt?: Date;
    completedAt?: Date | null;
    outbox: { status: string } | null;
  }>;
  publishJobs: Array<{
    status: string;
    createdAt?: Date;
    completedAt?: Date | null;
    nextRetryAt?: Date | null;
  }>;
};

export type RetentionDraftSnapshot = {
  id: string;
  status: string;
  listingIds: string[];
  updatedAt?: Date;
};

export type RetentionMockupJobSnapshot = {
  id: string;
  status: string;
  updatedAt?: Date;
};

export function isMockupJobOwnedByDesign(
  job: { designId: string | null; draftDesign?: { designId: string } | null },
  designId: string,
): boolean {
  return job.designId === designId || job.draftDesign?.designId === designId;
}

export type RetentionArtworkImageOwner = {
  designId: string;
  printifyImageId: string | null;
  printifyPublishImageId: string | null;
};

export function getExpectedPrintifyArtworkIds(input: {
  designId: string;
  listingDesignId: string | null;
  wizardDraft: {
    designId: string | null;
    printifyImageId: string | null;
    printifyPublishImageId: string | null;
  } | null;
  wizardDraftDesign: RetentionArtworkImageOwner | null;
  wizardDraftDesignPair: {
    lightDesign: RetentionArtworkImageOwner;
    darkDesign: RetentionArtworkImageOwner;
  } | null;
}): string[] | null {
  const getImageId = (owner: RetentionArtworkImageOwner): string | null =>
    owner.printifyPublishImageId ?? owner.printifyImageId;

  if (input.wizardDraftDesignPair) {
    const pairDesigns = [
      input.wizardDraftDesignPair.lightDesign,
      input.wizardDraftDesignPair.darkDesign,
    ];
    if (!pairDesigns.some((draftDesign) => draftDesign.designId === input.designId)) return null;
    const imageIds = pairDesigns.map(getImageId);
    return imageIds.every((id): id is string => Boolean(id)) ? imageIds : null;
  }

  if (input.wizardDraftDesign?.designId === input.designId) {
    const id = getImageId(input.wizardDraftDesign);
    return id ? [id] : null;
  }

  if (input.listingDesignId === input.designId || input.wizardDraft?.designId === input.designId) {
    if (!input.wizardDraft) return null;
    const id = input.wizardDraft.printifyPublishImageId ?? input.wizardDraft.printifyImageId;
    return id ? [id] : null;
  }

  return null;
}

export function retentionCutoff(now: Date, retentionDays = DEFAULT_RETENTION_DAYS): Date {
  return new Date(now.getTime() - retentionDays * DAY_MS);
}

export function getRetentionBlockReason(input: {
  listings: RetentionListingSnapshot[];
  drafts: RetentionDraftSnapshot[];
  mockupJobs: RetentionMockupJobSnapshot[];
  cutoff: Date;
}): string | null {
  if (input.listings.length === 0) return "NO_LISTING";

  if (
    input.drafts.some(
      (draft) =>
        (draft.status !== "PUBLISHED" && draft.status !== "ABANDONED") ||
        draft.listingIds.length === 0,
    )
  ) {
    return "DRAFT_STILL_EDITABLE";
  }

  if (input.mockupJobs.some((job) => ACTIVE_MOCKUP_STATUSES.has(job.status.toLowerCase()))) {
    return "MOCKUP_JOB_ACTIVE";
  }

  for (const listing of input.listings) {
    if (listing.status !== "ACTIVE") return "LISTING_NOT_ACTIVE";
    if (!listing.publishedAt || listing.publishedAt > input.cutoff) return "RETENTION_NOT_REACHED";
    if (listing.activePublishAttemptId) return "PUBLISH_ATTEMPT_ACTIVE";
    if (!listing.shopifyProductId || !listing.printifyProductId) return "PROVIDER_IDS_MISSING";
    if (listing.publishJobs.some((job) => ACTIVE_PUBLISH_STATUSES.has(job.status))) {
      return "PUBLISH_JOB_ACTIVE";
    }

    const latestAttempt = [...listing.publishAttempts].sort(
      (left, right) => right.attemptNo - left.attemptNo,
    )[0];
    if (!latestAttempt || latestAttempt.status !== "SUCCEEDED")
      return "LATEST_ATTEMPT_NOT_SUCCESSFUL";
    if (latestAttempt.outbox && ACTIVE_OUTBOX_STATUSES.has(latestAttempt.outbox.status)) {
      return "PUBLISH_OUTBOX_ACTIVE";
    }
  }

  return null;
}

// Block reasons under which a design can still be purged as "abandoned": the
// publish flow never completed but nothing touched it for a full retention
// window. Reasons for in-flight work or for successful-but-young listings
// (RETENTION_NOT_REACHED) stay exclusive to the published track.
export const ABANDONED_BLOCK_REASONS = new Set([
  "NO_LISTING",
  "LISTING_NOT_ACTIVE",
  "LATEST_ATTEMPT_NOT_SUCCESSFUL",
  "DRAFT_STILL_EDITABLE",
  "PROVIDER_IDS_MISSING",
]);

export function getAbandonedPurgeBlockReason(input: {
  design: { updatedAt: Date };
  listings: RetentionListingSnapshot[];
  drafts: RetentionDraftSnapshot[];
  draftDesigns: Array<{ updatedAt: Date }>;
  mockupJobs: RetentionMockupJobSnapshot[];
  cutoff: Date;
}): string | null {
  // Nothing may be in flight: an active attempt, publish job, outbox delivery
  // or mockup job means the flow is still alive and must not be cleaned up.
  if (input.mockupJobs.some((job) => ACTIVE_MOCKUP_STATUSES.has(job.status.toLowerCase()))) {
    return "MOCKUP_JOB_ACTIVE";
  }
  for (const listing of input.listings) {
    if (listing.activePublishAttemptId) return "PUBLISH_ATTEMPT_ACTIVE";
    if (listing.publishJobs.some((job) => ACTIVE_PUBLISH_STATUSES.has(job.status))) {
      return "PUBLISH_JOB_ACTIVE";
    }
    if (
      listing.publishAttempts.some(
        (attempt) => attempt.outbox && ACTIVE_OUTBOX_STATUSES.has(attempt.outbox.status),
      )
    ) {
      return "PUBLISH_OUTBOX_ACTIVE";
    }
  }

  // The whole design graph must have gone quiet before the cutoff: any listing,
  // attempt, job, draft or design update newer than the cutoff means someone
  // (or a retry) is still working with it.
  let lastActivity = input.design.updatedAt;
  const consider = (timestamp: Date | null | undefined) => {
    if (timestamp && timestamp > lastActivity) lastActivity = timestamp;
  };
  for (const listing of input.listings) {
    consider(listing.createdAt);
    consider(listing.publishedAt);
    for (const attempt of listing.publishAttempts) {
      consider(attempt.createdAt);
      consider(attempt.updatedAt);
      consider(attempt.completedAt);
    }
    for (const job of listing.publishJobs) {
      consider(job.createdAt);
      consider(job.completedAt);
      consider(job.nextRetryAt);
    }
  }
  for (const draft of input.drafts) consider(draft.updatedAt);
  for (const draftDesign of input.draftDesigns) consider(draftDesign.updatedAt);
  for (const job of input.mockupJobs) consider(job.updatedAt);

  return lastActivity > input.cutoff ? "ABANDONED_RECENTLY_ACTIVE" : null;
}

export function isSafeStorageKey(value: string): boolean {
  if (!value || value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value) || value.includes("\\")) return false;
  if (value.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) < 0x20) return false;
  }
  return true;
}

export function isAutoQueueDesignAssetKey(key: string): boolean {
  return (
    isSafeStorageKey(key) &&
    /^designs\/(?:lark|lark-png|upscaled|drive-ai)\/[^/]+$/i.test(key)
  );
}

export function isRetentionOwnedAssetKey(key: string, designId: string): boolean {
  if (!isSafeStorageKey(key)) return false;
  const normalizedDesignFile =
    /^printify\/normalized\/v\d+\/[^/]+\.v\d+\.png$/i.test(key) &&
    key.split("/").at(-1)?.startsWith(`${designId}.v`) === true;
  const designUpload =
    isDesignUploadAssetKey(key, designId, "original") ||
    isDesignUploadAssetKey(key, designId, "preview");
  const customRender = key.startsWith("custom-mockups/renders/");
  const legacyComposite = /^mockups\/composite_[^/]+\.png$/i.test(key);
  return (
    normalizedDesignFile ||
    Boolean(designUpload) ||
    isAutoQueueDesignAssetKey(key) ||
    customRender ||
    legacyComposite
  );
}

export function isDesignUploadAssetKey(
  key: string,
  designId: string,
  kind: "original" | "preview",
): boolean {
  if (!isSafeStorageKey(key)) return false;
  const [prefix, filename, ...remainingParts] = key.split("/");
  const expectedPrefix = kind === "original" ? "originals" : "previews";
  return (
    prefix === expectedPrefix &&
    remainingParts.length === 0 &&
    Boolean(filename?.startsWith(`${designId}.`))
  );
}

export function maxListingThumbnailEdge(
  configuredValue = process.env.LISTING_THUMBNAIL_MAX_EDGE,
): number {
  const parsed = Number.parseInt(configuredValue ?? "384", 10);
  if (!Number.isFinite(parsed)) return 384;
  return Math.min(768, Math.max(128, parsed));
}
