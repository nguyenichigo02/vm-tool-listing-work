interface RetryListing {
  status: string;
  activePublishAttemptId?: string | null;
}

interface RetryJob {
  status: string;
  publishAttemptId?: string | null;
}

export function isRunnablePublishJob(job: RetryJob): boolean {
  return ["PENDING", "RUNNING", "WAITING_EXTERNAL", "RETRY_SCHEDULED"].includes(job.status);
}

export function hasActivePublishRetry(listing: RetryListing, jobs: readonly RetryJob[]): boolean {
  return Boolean(listing.activePublishAttemptId) &&
    ["FAILED", "PARTIAL_FAILURE"].includes(listing.status) &&
    jobs.some((job) =>
      job.publishAttemptId === listing.activePublishAttemptId && isRunnablePublishJob(job),
    );
}
