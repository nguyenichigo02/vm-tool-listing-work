/**
 * BullMQ Queue Configuration
 * Shared Redis connection for all queues
 *
 * Phase 6.10 Bug #1 fix: Lazy queue initialization — avoid crash at module
 * load time when Redis is temporarily down. Queues are created on first use.
 */

import { type ConnectionOptions, Queue } from "bullmq";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

function parseRedisUrl(url: string): ConnectionOptions {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number.parseInt(parsed.port || "6379", 10),
    password: parsed.password || undefined,
    // lazyConnect: avoids crashing on module load if Redis is temporarily down
    lazyConnect: true,
    // enableOfflineQueue: true allows ioredis to buffer commands while reconnecting
    // (during HMR re-evals). BullMQ has its own retry logic on top of this.
    enableOfflineQueue: true,
    retryStrategy: (times: number) => {
      // Exponential backoff, max 10s between retries
      return Math.min(times * 500, 10_000);
    },
  };
}

export const redisConnection = parseRedisUrl(REDIS_URL);

// ── Queues (lazy singletons) ─────────────────────────────────────────────────

// HMR-safe singleton queues — survives Turbopack module re-evaluation
const globalForQueues = globalThis as unknown as {
  healthCheckQueue?: Queue;
  legacyMockupQueue?: Queue;
  tripleWhaleSyncQueue?: Queue;
  inkhubOrderSyncQueue?: Queue;
  fulfillmentAutoSyncQueue?: Queue;
  mailboxSyncQueue?: Queue;
  mailboxGmailThreadRepairQueue?: Queue;
  mailboxBackfillQueue?: Queue;
  mailboxResponseMetricsQueue?: Queue;
  gmailLabelOperationsQueue?: Queue;
  gmailThreadActionsQueue?: Queue;
  mailboxReplyQueue?: Queue;
  mailboxReplyConfirmationQueue?: Queue;
  listingAssetRetentionQueue?: Queue;
};

const DEFAULT_JOB_OPTIONS = {
  removeOnComplete: 100,
  removeOnFail: 50,
  attempts: 3,
  backoff: {
    type: "exponential" as const,
    delay: 5000,
  },
};

/**
 * Health check queue — runs every 6 hours
 */
export function getHealthCheckQueue(): Queue {
  if (!globalForQueues.healthCheckQueue) {
    globalForQueues.healthCheckQueue = new Queue("health-check-stores", {
      connection: redisConnection,
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
    globalForQueues.healthCheckQueue.on("error", (err) => {
      console.error("[Queue/health-check] Redis error:", err.message);
    });
  }
  return globalForQueues.healthCheckQueue;
}

/**
 * Mockup generation queue — BullMQ backed
 * Phase 6.10: replaces in-process fire-and-forget
 */
export function getMockupQueue(): Queue {
  if (!globalForQueues.legacyMockupQueue) {
    globalForQueues.legacyMockupQueue = new Queue("mockup-generation", {
      connection: redisConnection,
      defaultJobOptions: {
        ...DEFAULT_JOB_OPTIONS,
        attempts: 2,
        backoff: { type: "exponential", delay: 2000 },
      },
    });
    globalForQueues.legacyMockupQueue.on("error", (err) => {
      console.error("[Queue/mockup] Redis error:", err.message);
    });
  }
  return globalForQueues.legacyMockupQueue;
}

export const TW_SYNC_QUEUE_NAME = "triple-whale-sync";

export function getTripleWhaleSyncQueue(): Queue {
  if (!globalForQueues.tripleWhaleSyncQueue) {
    globalForQueues.tripleWhaleSyncQueue = new Queue(TW_SYNC_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        removeOnComplete: 50,
        removeOnFail: 20,
        attempts: 5,
        backoff: { type: "exponential" as const, delay: 10_000 },
      },
    });
    globalForQueues.tripleWhaleSyncQueue.on("error", (err) => {
      console.error("[Queue/triple-whale-sync] Redis error:", err.message);
    });
  }
  return globalForQueues.tripleWhaleSyncQueue;
}

export const INKHUB_ORDER_SYNC_QUEUE_NAME = "inkhub-order-sync";

export function getInkhubOrderSyncQueue(): Queue {
  if (!globalForQueues.inkhubOrderSyncQueue) {
    globalForQueues.inkhubOrderSyncQueue = new Queue(INKHUB_ORDER_SYNC_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 50,
        attempts: 4,
        backoff: { type: "exponential" as const, delay: 10_000 },
      },
    });
    globalForQueues.inkhubOrderSyncQueue.on("error", (err) => {
      console.error("[Queue/inkhub-order-sync] Redis error:", err.message);
    });
  }
  return globalForQueues.inkhubOrderSyncQueue;
}

export const FULFILLMENT_AUTO_SYNC_QUEUE_NAME = "fulfillment-auto-sync";

export function getFulfillmentAutoSyncQueue(): Queue {
  if (!globalForQueues.fulfillmentAutoSyncQueue) {
    globalForQueues.fulfillmentAutoSyncQueue = new Queue(FULFILLMENT_AUTO_SYNC_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        removeOnComplete: 50,
        removeOnFail: 50,
        attempts: 3,
        backoff: { type: "exponential" as const, delay: 15_000 },
      },
    });
    globalForQueues.fulfillmentAutoSyncQueue.on("error", (err) => {
      console.error("[Queue/fulfillment-auto-sync] Redis error:", err.message);
    });
  }
  return globalForQueues.fulfillmentAutoSyncQueue;
}

export const MAILBOX_SYNC_QUEUE_NAME = "mailbox-sync";
export const MAILBOX_GMAIL_THREAD_REPAIR_QUEUE_NAME = "mailbox-gmail-thread-repair";
export const MAILBOX_BACKFILL_QUEUE_NAME = "mailbox-backfill";
export const MAILBOX_RESPONSE_METRICS_QUEUE_NAME = "mailbox-response-metrics";
export const GMAIL_LABEL_OPERATIONS_QUEUE_NAME = "gmail-label-operations";
export const GMAIL_THREAD_ACTIONS_QUEUE_NAME = "gmail-thread-actions";
export const MAILBOX_REPLY_QUEUE_NAME = "mailbox-reply";
export const MAILBOX_REPLY_CONFIRMATION_QUEUE_NAME = "mailbox-reply-confirmation";
export const LISTING_ASSET_RETENTION_QUEUE_NAME = "listing-asset-retention";

export function getMailboxSyncQueue(): Queue {
  if (!globalForQueues.mailboxSyncQueue) {
    globalForQueues.mailboxSyncQueue = new Queue(MAILBOX_SYNC_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 100,
        attempts: 5,
        backoff: { type: "exponential" as const, delay: 10_000 },
      },
    });
    globalForQueues.mailboxSyncQueue.on("error", (err) => {
      console.error("[Queue/mailbox-sync] Redis error:", err.message);
    });
  }
  return globalForQueues.mailboxSyncQueue;
}

export function getMailboxGmailThreadRepairQueue(): Queue {
  if (!globalForQueues.mailboxGmailThreadRepairQueue) {
    globalForQueues.mailboxGmailThreadRepairQueue = new Queue(
      MAILBOX_GMAIL_THREAD_REPAIR_QUEUE_NAME,
      {
        connection: redisConnection,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: "fixed", delay: 30_000 },
          removeOnComplete: { age: 300, count: 1000 },
          removeOnFail: { age: 300, count: 1000 },
        },
      },
    );
    globalForQueues.mailboxGmailThreadRepairQueue.on("error", (err) => {
      console.error("[Queue/mailbox-gmail-thread-repair] Redis error:", err.message);
    });
  }
  return globalForQueues.mailboxGmailThreadRepairQueue;
}

export function getMailboxBackfillQueue(): Queue {
  if (!globalForQueues.mailboxBackfillQueue) {
    globalForQueues.mailboxBackfillQueue = new Queue(MAILBOX_BACKFILL_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 100,
        attempts: 3,
        backoff: { type: "exponential" as const, delay: 60_000 },
      },
    });
    globalForQueues.mailboxBackfillQueue.on("error", (err) => {
      console.error("[Queue/mailbox-backfill] Redis error:", err.message);
    });
  }
  return globalForQueues.mailboxBackfillQueue;
}

export function getMailboxResponseMetricsQueue(): Queue {
  if (!globalForQueues.mailboxResponseMetricsQueue) {
    globalForQueues.mailboxResponseMetricsQueue = new Queue(MAILBOX_RESPONSE_METRICS_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 100,
        attempts: 3,
        backoff: { type: "exponential" as const, delay: 60_000 },
      },
    });
    globalForQueues.mailboxResponseMetricsQueue.on("error", (err) => {
      console.error("[Queue/mailbox-response-metrics] Redis error:", err.message);
    });
  }
  return globalForQueues.mailboxResponseMetricsQueue;
}

export function getGmailLabelOperationsQueue(): Queue {
  if (!globalForQueues.gmailLabelOperationsQueue) {
    globalForQueues.gmailLabelOperationsQueue = new Queue(GMAIL_LABEL_OPERATIONS_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 100,
        attempts: 5,
        backoff: { type: "exponential" as const, delay: 5_000 },
      },
    });
    globalForQueues.gmailLabelOperationsQueue.on("error", (err) => {
      console.error("[Queue/gmail-label-operations] Redis error:", err.message);
    });
  }
  return globalForQueues.gmailLabelOperationsQueue;
}

export function getGmailThreadActionsQueue(): Queue {
  if (!globalForQueues.gmailThreadActionsQueue) {
    globalForQueues.gmailThreadActionsQueue = new Queue(GMAIL_THREAD_ACTIONS_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        removeOnComplete: 100,
        removeOnFail: 100,
        attempts: 8,
        backoff: { type: "fixed" as const, delay: 5_000 },
      },
    });
    globalForQueues.gmailThreadActionsQueue.on("error", (err) => {
      console.error("[Queue/gmail-thread-actions] Redis error:", err.message);
    });
  }
  return globalForQueues.gmailThreadActionsQueue;
}

export function getMailboxReplyQueue(): Queue {
  if (!globalForQueues.mailboxReplyQueue) {
    globalForQueues.mailboxReplyQueue = new Queue(MAILBOX_REPLY_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        // A reply can be accepted by SMTP before the IMAP readback times out.
        // Do not blindly retry and risk sending a duplicate customer email.
        attempts: 1,
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    });
    globalForQueues.mailboxReplyQueue.on("error", (err) => {
      console.error("[Queue/mailbox-reply] Redis error:", err.message);
    });
  }
  return globalForQueues.mailboxReplyQueue;
}

export function getMailboxReplyConfirmationQueue(): Queue {
  if (!globalForQueues.mailboxReplyConfirmationQueue) {
    globalForQueues.mailboxReplyConfirmationQueue = new Queue(
      MAILBOX_REPLY_CONFIRMATION_QUEUE_NAME,
      {
        connection: redisConnection,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: "fixed", delay: 5_000 },
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      },
    );
    globalForQueues.mailboxReplyConfirmationQueue.on("error", (err) => {
      console.error("[Queue/mailbox-reply-confirmation] Redis error:", err.message);
    });
  }
  return globalForQueues.mailboxReplyConfirmationQueue;
}

export function getListingAssetRetentionQueue(): Queue {
  if (!globalForQueues.listingAssetRetentionQueue) {
    globalForQueues.listingAssetRetentionQueue = new Queue(LISTING_ASSET_RETENTION_QUEUE_NAME, {
      connection: redisConnection,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: 50,
        removeOnFail: 50,
      },
    });
    globalForQueues.listingAssetRetentionQueue.on("error", (err) => {
      console.error("[Queue/listing-asset-retention] Redis error:", err.message);
    });
  }
  return globalForQueues.listingAssetRetentionQueue;
}
