import { Worker } from "bullmq";
import { runListingAssetRetention } from "@/lib/assets/listing-retention-cleanup";
import {
  getListingAssetRetentionQueue,
  LISTING_ASSET_RETENTION_QUEUE_NAME,
  redisConnection,
} from "@/lib/queue/queue";

const SCHEDULER_ID = "listing-asset-retention-weekly";
const HCM_TIMEZONE = "Asia/Ho_Chi_Minh";
const WEEKLY_PATTERN = "0 3 * * 0";

const globalForListingAssetRetentionWorker = globalThis as unknown as {
  listingAssetRetentionWorker?: Worker;
};

export async function startListingAssetRetentionWorker(): Promise<Worker> {
  if (globalForListingAssetRetentionWorker.listingAssetRetentionWorker) {
    return globalForListingAssetRetentionWorker.listingAssetRetentionWorker;
  }

  const worker = new Worker(
    LISTING_ASSET_RETENTION_QUEUE_NAME,
    async (job) => {
      if (process.env.LISTING_ASSET_RETENTION_SCHEDULER_ENABLED !== "true") {
        console.info("[ListingAssetRetention] Job skipped: scheduler is disabled");
        return { skipped: "SCHEDULER_DISABLED" };
      }

      const mode =
        process.env.LISTING_ASSET_RETENTION_DELETE_ENABLED === "true" ? "delete" : "dry-run";
      const result = await runListingAssetRetention({
        mode,
        unusedDesignsOnly: job.data.unusedDesignsOnly === true,
        ...(typeof job.data.afterUnusedDesignId === "string"
          ? { afterUnusedDesignId: job.data.afterUnusedDesignId }
          : {}),
        ...(typeof job.data.afterWizardId === "string"
          ? { afterWizardId: job.data.afterWizardId }
          : {}),
      });
      if (result.continuationAfterId) {
        await getListingAssetRetentionQueue().add(
          "listing-asset-retention-continuation",
          { afterWizardId: result.continuationAfterId },
          { delay: 5_000, attempts: 1, removeOnComplete: 50, removeOnFail: 50 },
        );
      } else if (result.unusedDesignContinuationAfterId) {
        await getListingAssetRetentionQueue().add(
          "listing-asset-retention-continuation",
          { unusedDesignsOnly: true, afterUnusedDesignId: result.unusedDesignContinuationAfterId },
          { delay: 5_000, attempts: 1, removeOnComplete: 50, removeOnFail: 50 },
        );
      }
      return result;
    },
    { connection: redisConnection, concurrency: 1, lockDuration: 180_000 },
  );

  worker.on("failed", (job, error) => {
    console.error("[ListingAssetRetention] Scheduled job failed", {
      jobId: job?.id,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  globalForListingAssetRetentionWorker.listingAssetRetentionWorker = worker;
  if (process.env.LISTING_ASSET_RETENTION_SCHEDULER_ENABLED === "true") {
    await ensureWeeklyScheduler();
  }
  return worker;
}

async function ensureWeeklyScheduler(): Promise<void> {
  const queue = getListingAssetRetentionQueue();
  const existing = await queue.getJobScheduler(SCHEDULER_ID);
  if (existing) return;

  await queue.upsertJobScheduler(
    SCHEDULER_ID,
    {
      pattern: WEEKLY_PATTERN,
      tz: HCM_TIMEZONE,
      startDate: nextSundayAtThreeAmHcm(),
    },
    {
      name: "weekly-listing-asset-retention",
      data: {},
      opts: { attempts: 1, removeOnComplete: 50, removeOnFail: 50 },
    },
  );
}

export function nextSundayAtThreeAmHcm(now = new Date()): Date {
  const offsetMs = 7 * 60 * 60 * 1000;
  const localNow = new Date(now.getTime() + offsetMs);
  const daysUntilSunday = (7 - localNow.getUTCDay()) % 7;
  const localTarget = new Date(
    Date.UTC(
      localNow.getUTCFullYear(),
      localNow.getUTCMonth(),
      localNow.getUTCDate() + daysUntilSunday,
      3,
      0,
      0,
      0,
    ),
  );
  if (daysUntilSunday === 0 && localNow.getUTCHours() >= 3) {
    localTarget.setUTCDate(localTarget.getUTCDate() + 7);
  }
  return new Date(localTarget.getTime() - offsetMs);
}
