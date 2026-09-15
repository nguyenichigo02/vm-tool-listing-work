import { Queue } from "bullmq";
import { redisConnection } from "@/lib/queue/queue";

export const PUBLISH_QUEUE_NAME = "publish-jobs";
export const PUBLISH_LISTING_JOB_NAME = "publish-listing";
export const PUBLISH_SHOPIFY_EXTERNAL_RECONCILE_JOB_NAME = "publish-shopify-external-reconcile";

export interface PublishJobPayload {
  listingId: string;
  draftId: string;
  tenantId: string;
  publishAttemptId: string;
}

const globalForPublishQueue = globalThis as unknown as {
  publishQueue?: Queue<PublishJobPayload>;
};

export function getPublishQueue(): Queue<PublishJobPayload> {
  if (!globalForPublishQueue.publishQueue) {
    globalForPublishQueue.publishQueue = new Queue<PublishJobPayload>(PUBLISH_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: "exponential", delay: 60_000 },
        removeOnComplete: {
          age: 24 * 60 * 60,
          count: 5000,
        },
        removeOnFail: {
          age: 7 * 24 * 60 * 60,
          count: 10000,
        },
      },
    });
    globalForPublishQueue.publishQueue.on("error", (err) => {
      console.error("[Queue/publish] Redis error:", err.message);
    });
  }
  return globalForPublishQueue.publishQueue;
}

export function getPublishJobId(input: Pick<PublishJobPayload, "listingId" | "publishAttemptId">) {
  return `publish-${input.listingId}-${input.publishAttemptId}`;
}

export function getPublishExternalReconcileJobId(
  input: Pick<PublishJobPayload, "listingId" | "publishAttemptId">,
  retryAt: Date,
) {
  return `${getPublishJobId(input)}-shopify-external-${retryAt.getTime()}`;
}

export async function enqueuePublishJob(input: PublishJobPayload) {
  return getPublishQueue().add(PUBLISH_LISTING_JOB_NAME, input, {
    jobId: getPublishJobId(input),
  });
}

export async function enqueuePublishExternalReconcileJob(input: PublishJobPayload, retryAt: Date) {
  return getPublishQueue().add(PUBLISH_SHOPIFY_EXTERNAL_RECONCILE_JOB_NAME, input, {
    jobId: getPublishExternalReconcileJobId(input, retryAt),
    delay: Math.max(0, retryAt.getTime() - Date.now()),
  });
}
