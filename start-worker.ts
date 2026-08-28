import type { Worker } from "bullmq";
import dotenv from "dotenv";
import Redis from "ioredis";

type ClosableWorker = Pick<Worker, "close" | "on">;

let mockupWorker: ClosableWorker | null = null;
let printifyMockupPollWorker: ClosableWorker | null = null;
let printifyCatalogRefreshWorker: ClosableWorker | null = null;
let printifyCommercialRefreshWorker: ClosableWorker | null = null;
let tripleWhaleSyncWorker: ClosableWorker | null = null;
let inkhubOrderSyncWorker: ClosableWorker | null = null;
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

loadStandaloneWorkerEnv();

console.log("Starting BullMQ workers...");

startWorkers().catch((error) => {
  console.error("Worker startup failed:", error);
  process.exit(1);
});

function loadStandaloneWorkerEnv() {
  dotenv.config({ path: ".env" });

  if (process.env.NODE_ENV !== "production") {
    dotenv.config({ path: ".env.local", override: true });
  }

  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required for the standalone worker process.");
  }
}

async function startWorkers() {
  await assertRedisWritable();

  const [
    { startMockupCompositeWorker },
    {
      startPrintifyMockupPollWorker,
      startPrintifyCatalogRefreshWorker,
      startPrintifyCommercialRefreshWorker,
    },
    { startTripleWhaleSyncWorker },
    { startInkhubOrderSyncWorker },
    {
      startMailboxSyncWorker,
      startGmailThreadRepairWorker,
      startMailboxBackfillWorker,
      startMailboxResponseMetricsWorker,
      startGmailLabelOperationsWorker,
      startGmailThreadActionWorker,
      startMailboxReplyConfirmationWorker,
      startMailboxReplyWorker,
    },
    { startPublishWorker },
    { startPublishOutboxDispatcher },
  ] = await Promise.all([
    import("./src/lib/mockup/worker"),
    import("./src/lib/mockup/printify-poll-worker"),
    import("./src/lib/jobs/workers/triple-whale-sync-worker"),
    import("./src/lib/jobs/workers/inkhub-order-sync-worker"),
    import("./src/lib/jobs/workers/mailbox-sync-worker"),
    import("./src/lib/jobs/workers/publish-worker"),
    import("./src/lib/publish/outbox"),
  ]);

  mockupWorker = startMockupCompositeWorker();
  printifyMockupPollWorker = startPrintifyMockupPollWorker();
  printifyCatalogRefreshWorker = startPrintifyCatalogRefreshWorker();
  printifyCommercialRefreshWorker = startPrintifyCommercialRefreshWorker();
  tripleWhaleSyncWorker = startTripleWhaleSyncWorker();
  inkhubOrderSyncWorker = startInkhubOrderSyncWorker();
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
  ]);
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
