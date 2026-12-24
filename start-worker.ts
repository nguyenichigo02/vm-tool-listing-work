import type { Worker } from "bullmq";
import Redis from "ioredis";
import "./src/lib/env/standalone-worker-env";
import { prisma } from "./src/lib/db";
import { startFulfillmentAutoSyncWorker } from "./src/lib/jobs/workers/fulfillment-sync-worker";
import { startInkhubOrderSyncWorker } from "./src/lib/jobs/workers/inkhub-order-sync-worker";
import {
  startGmailLabelOperationsWorker,
  startGmailThreadActionWorker,
  startGmailThreadRepairWorker,
  startMailboxBackfillWorker,
  startMailboxReplyConfirmationWorker,
  startMailboxReplyWorker,
  startMailboxResponseMetricsWorker,
  startMailboxSyncWorker,
} from "./src/lib/jobs/workers/mailbox-sync-worker";
import { startPublishWorker } from "./src/lib/jobs/workers/publish-worker";
import { startTripleWhaleSyncWorker } from "./src/lib/jobs/workers/triple-whale-sync-worker";
import {
  startPrintifyCatalogRefreshWorker,
  startPrintifyCommercialRefreshWorker,
  startPrintifyMockupPollWorker,
} from "./src/lib/mockup/printify-poll-worker";
import { startMockupCompositeWorker } from "./src/lib/mockup/worker";
import { startPublishOutboxDispatcher } from "./src/lib/publish/outbox";
import { startListingAssetRetentionWorker } from "./src/lib/queue/workers/listing-asset-retention-worker";

type ClosableWorker = Pick<Worker, "close" | "on">;

let mockupWorker: ClosableWorker | null = null;
let printifyMockupPollWorker: ClosableWorker | null = null;
let printifyCatalogRefreshWorker: ClosableWorker | null = null;
let printifyCommercialRefreshWorker: ClosableWorker | null = null;
let tripleWhaleSyncWorker: ClosableWorker | null = null;
let inkhubOrderSyncWorker: ClosableWorker | null = null;
let fulfillmentAutoSyncWorker: ClosableWorker | null = null;
let mailboxSyncWorker: ClosableWorker | null = null;
let gmailThreadRepairWorker: ClosableWorker | null = null;
let mailboxBackfillWorker: ClosableWorker | null = null;
let mailboxResponseMetricsWorker: ClosableWorker | null = null;
let gmailLabelOperationsWorker: ClosableWorker | null = null;
let gmailThreadActionWorker: ClosableWorker | null = null;
let mailboxReplyWorker: ClosableWorker | null = null;
let mailboxReplyConfirmationWorker: ClosableWorker | null = null;
let publishWorker: ClosableWorker | null = null;
let publishOutboxDispatcher: { close: () => Promise<void> } | null = null;
let listingAssetRetentionWorker: ClosableWorker | null = null;

console.log("Starting BullMQ workers...");

startWorkers().catch((error) => {
  console.error("Worker startup failed:", error);
  process.exit(1);
});

async function startWorkers() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required for the standalone worker process.");
  }
  await assertRedisWritable();

  mockupWorker = startMockupCompositeWorker();
  printifyMockupPollWorker = startPrintifyMockupPollWorker();
  printifyCatalogRefreshWorker = startPrintifyCatalogRefreshWorker();
  printifyCommercialRefreshWorker = startPrintifyCommercialRefreshWorker();
  tripleWhaleSyncWorker = startTripleWhaleSyncWorker();
  inkhubOrderSyncWorker = startInkhubOrderSyncWorker();
  fulfillmentAutoSyncWorker = startFulfillmentAutoSyncWorker();
  mailboxSyncWorker = await startMailboxSyncWorker();
  gmailThreadRepairWorker = startGmailThreadRepairWorker();
  mailboxBackfillWorker = startMailboxBackfillWorker();
  mailboxResponseMetricsWorker = startMailboxResponseMetricsWorker();
  gmailLabelOperationsWorker = startGmailLabelOperationsWorker();
  gmailThreadActionWorker = startGmailThreadActionWorker();
  mailboxReplyWorker = startMailboxReplyWorker();
  mailboxReplyConfirmationWorker = startMailboxReplyConfirmationWorker();
  publishWorker = startPublishWorker();
  publishOutboxDispatcher = startPublishOutboxDispatcher();
  listingAssetRetentionWorker = await startListingAssetRetentionWorker();

  mockupWorker.on("ready", () => {
    console.log("Mockup composite worker is ready and listening to queue.");
  });

  printifyMockupPollWorker.on("ready", () => {
    console.log("Printify mockup poll worker is ready and listening to queue.");
  });

  printifyCatalogRefreshWorker.on("ready", () => {
    console.log("Printify catalog refresh worker is ready and listening to queue.");
  });

  printifyCommercialRefreshWorker.on("ready", () => {
    console.log("Printify commercial refresh worker is ready and listening to queue.");
  });

  tripleWhaleSyncWorker.on("ready", () => {
    console.log("Triple Whale sync worker is ready and listening to queue.");
  });

  inkhubOrderSyncWorker.on("ready", () => {
    console.log("Inkhub order sync worker is ready and listening to queue.");
  });

  fulfillmentAutoSyncWorker.on("ready", () => {
    console.log("Fulfillment auto-sync worker (30m) is ready and listening to queue.");
  });

  mailboxSyncWorker.on("ready", () => {
    console.log("Mailbox sync worker is ready and listening to queue.");
  });

  gmailThreadRepairWorker.on("ready", () => {
    console.log("Gmail thread repair worker is ready and listening to queue.");
  });

  mailboxBackfillWorker.on("ready", () => {
    console.log("Mailbox backfill worker is ready and listening to queue.");
  });

  mailboxResponseMetricsWorker.on("ready", () => {
    console.log("Mailbox response metrics worker is ready and listening to queue.");
  });

  gmailLabelOperationsWorker.on("ready", () => {
    console.log("Gmail label operations worker is ready and listening to queue.");
  });

  gmailThreadActionWorker.on("ready", () => {
    console.log("Gmail thread action worker is ready and listening to queue.");
  });

  mailboxReplyWorker.on("ready", () => {
    console.log("Mailbox reply worker is ready and listening to queue.");
  });

  mailboxReplyConfirmationWorker.on("ready", () => {
    console.log("Mailbox reply confirmation worker is ready and listening to queue.");
  });

  publishWorker.on("ready", () => {
    console.log("Publish worker is ready and listening to queue.");
  });
  publishWorker.on("error", (error) => {
    console.error("Publish worker error:", error);
  });
  publishWorker.on("failed", (job, error) => {
    console.error("Publish worker job failed:", {
      jobId: job?.id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  listingAssetRetentionWorker.on("ready", () => {
    console.log("Listing asset retention worker is ready and listening to queue.");
  });
  listingAssetRetentionWorker.on("error", (error) => {
    console.error("Listing asset retention worker error:", error);
  });

  console.log("Publish outbox dispatcher is ready.");
}

async function assertRedisWritable() {
  const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
  });
  const key = `mockupai:worker:writable-check:${process.pid}`;
  try {
    await redis.connect();
    await redis.set(key, "1", "PX", 10_000);
    await redis.del(key);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("READONLY")) {
      throw new Error(
        "REDIS_URL points to a read-only replica; set it to the writable Redis primary.",
      );
    }
    throw error;
  } finally {
    redis.disconnect();
  }
}

async function shutdown() {
  console.log("Shutting down workers...");
  await Promise.all([
    mockupWorker?.close(),
    printifyMockupPollWorker?.close(),
    printifyCatalogRefreshWorker?.close(),
    printifyCommercialRefreshWorker?.close(),
    tripleWhaleSyncWorker?.close(),
    inkhubOrderSyncWorker?.close(),
    fulfillmentAutoSyncWorker?.close(),
    mailboxSyncWorker?.close(),
    gmailThreadRepairWorker?.close(),
    mailboxBackfillWorker?.close(),
    mailboxResponseMetricsWorker?.close(),
    gmailLabelOperationsWorker?.close(),
    gmailThreadActionWorker?.close(),
    mailboxReplyWorker?.close(),
    mailboxReplyConfirmationWorker?.close(),
    publishWorker?.close(),
    publishOutboxDispatcher?.close(),
    listingAssetRetentionWorker?.close(),
  ]);
  await prisma.$disconnect();
  process.exit(0);
}

process.on("SIGINT", () => {
  shutdown().catch((error) => {
    console.error("Worker shutdown failed:", error);
    process.exit(1);
  });
});

process.on("SIGTERM", () => {
  shutdown().catch((error) => {
    console.error("Worker shutdown failed:", error);
    process.exit(1);
  });
});
