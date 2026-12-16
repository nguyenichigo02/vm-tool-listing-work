import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type Job, Worker } from "bullmq";
import sharp from "sharp";
import { redisConnection } from "@/lib/queue/queue";
import { prisma } from "../db";
import { SHARP_OPTIONS } from "../images/probe";
import { DEFAULT_PLACEMENT, type Placement } from "../placement/types";
import { sseChannels } from "../sse/channel";
import { getStorage } from "../storage/local-disk";
import {
  type CustomCompositeRegion,
  compositeImage,
  compositeImageOnCustomMockup,
} from "./composite";
import { normalizeCompositeRegionPx, scaleCompositeRegionToImage } from "./custom-library";
import { isOutOfBounds } from "./placement-region";
import { isFinalBullMqAttempt, shouldSkipMockupImageProcessing } from "./progress";
import { MOCKUP_QUEUE_NAME, type MockupJobPayload } from "./queue";
import { resolveMockupSourceBuffer } from "./source";
import { parseMockupSourceUrl } from "./source-url";
import { getMockupFrameTopDropRatio } from "./top-drop";

const concurrency = parseInt(process.env.MOCKUP_WORKER_CONCURRENCY || "8", 10);

// Short-lived LRU buffer cache with in-flight deduplication so 5-8 shirt colors
// sharing the same 4200x4800 design PNG only read the multi-MB file from disk once.
const DESIGN_BUF_CACHE_MAX = 8;
const DESIGN_BUF_CACHE_TTL_MS = 90_000;
const designBufferCache = new Map<string, { buffer: Buffer; expiresAt: number }>();
const designInFlight = new Map<string, Promise<Buffer>>();

async function readDesignBufferCached(absPath: string): Promise<Buffer> {
  const now = Date.now();
  const hit = designBufferCache.get(absPath);
  if (hit && hit.expiresAt > now) {
    return hit.buffer;
  }
  const pending = designInFlight.get(absPath);
  if (pending) return pending;

  const task = readFile(absPath)
    .then((buffer) => {
      if (designBufferCache.size >= DESIGN_BUF_CACHE_MAX) {
        const oldestKey = designBufferCache.keys().next().value;
        if (oldestKey) designBufferCache.delete(oldestKey);
      }
      designBufferCache.set(absPath, { buffer, expiresAt: Date.now() + DESIGN_BUF_CACHE_TTL_MS });
      return buffer;
    })
    .finally(() => {
      designInFlight.delete(absPath);
    });

  designInFlight.set(absPath, task);
  return task;
}

// LRU cache + in-flight dedupe for blank shirt mockup source buffers & dimensions
// so a 20-design x 8-color batch reads & probes each blank template once instead of 20x.
const MOCKUP_SRC_CACHE_MAX = 24;
const MOCKUP_SRC_CACHE_TTL_MS = 5 * 60_000;
interface CachedMockupSource {
  buffer: Buffer;
  width: number;
  height: number;
  expiresAt: number;
}
const mockupSourceCache = new Map<string, CachedMockupSource>();
const mockupSourceInFlight = new Map<string, Promise<{ buffer: Buffer; width: number; height: number }>>();

async function resolveMockupSourceCached(
  sourceUrl: string,
): Promise<{ buffer: Buffer; width: number; height: number }> {
  const now = Date.now();
  const hit = mockupSourceCache.get(sourceUrl);
  if (hit && hit.expiresAt > now) {
    return { buffer: hit.buffer, width: hit.width, height: hit.height };
  }
  const pending = mockupSourceInFlight.get(sourceUrl);
  if (pending) return pending;

  const task = (async () => {
    const buffer = await resolveMockupSourceBuffer(sourceUrl);
    const meta = await sharp(buffer, SHARP_OPTIONS).metadata();
    const width = meta.width ?? 1000;
    const height = meta.height ?? 1000;
    if (mockupSourceCache.size >= MOCKUP_SRC_CACHE_MAX) {
      const oldestKey = mockupSourceCache.keys().next().value;
      if (oldestKey) mockupSourceCache.delete(oldestKey);
    }
    mockupSourceCache.set(sourceUrl, {
      buffer,
      width,
      height,
      expiresAt: Date.now() + MOCKUP_SRC_CACHE_TTL_MS,
    });
    return { buffer, width, height };
  })().finally(() => {
    mockupSourceInFlight.delete(sourceUrl);
  });

  mockupSourceInFlight.set(sourceUrl, task);
  return task;
}

// HMR-safe singleton — survives Turbopack module re-evaluation
const globalForMockupWorker = globalThis as unknown as {
  mockupWorker?: Worker<MockupJobPayload>;
};

export function startMockupCompositeWorker(): Worker<MockupJobPayload> {
  if (globalForMockupWorker.mockupWorker) return globalForMockupWorker.mockupWorker;

  const worker = new Worker<MockupJobPayload>(
    MOCKUP_QUEUE_NAME,
    async (job: Job<MockupJobPayload>) => {
      const { mockupImageId, sourceUrl, designStoragePath, placementData, colorOverlayHex } =
        job.data;

      if (!mockupImageId) {
        throw new Error("mockupImageId is required in job payload");
      }

      try {
        const currentImage = await prisma.mockupImage.findUnique({
          where: { id: mockupImageId },
          select: { compositeStatus: true },
        });
        if (shouldSkipMockupImageProcessing(currentImage)) {
          return { success: true, skipped: true };
        }

        // 1. Update status to processing
        await prisma.mockupImage.updateMany({
          where: { id: mockupImageId },
          data: { compositeStatus: "processing", compositeError: null },
        });

        const storage = getStorage();
        const parsed = parseMockupSourceUrl(sourceUrl);

        if (
          parsed.kind === "library" ||
          (parsed.kind === "custom" && (parsed.renderMode === "COMPOSITE" || parsed.renderMode === "FINAL"))
        ) {
          // Fetch mockup item data from the library pick
          const image = await prisma.mockupImage.findUniqueOrThrow({
            where: { id: mockupImageId },
            select: {
              mockupJobId: true,
              mockupJob: {
                select: {
                  draftId: true,
                  draft: {
                    select: {
                      store: {
                        select: { name: true, shopifyDomain: true },
                      },
                    },
                  },
                },
              },
            },
          });

          let compositeRegionPx: unknown = null;

          if (parsed.kind === "library") {
            const pick = await prisma.wizardDraftMockupLibraryPick.findFirst({
              where: {
                draftId: image.mockupJob.draftId,
                templateMockupItemId: parsed.templateMockupItemId,
                colorId: parsed.colorId,
              },
              select: {
                compositeRegionPx: true,
                templateMockupItem: {
                  select: {
                    mockup: {
                      select: { compositeRegionPx: true },
                    },
                  },
                },
              },
            });
            if (pick) {
              compositeRegionPx = pick.compositeRegionPx ?? pick.templateMockupItem.mockup.compositeRegionPx;
            }
          } else if (parsed.scope === "draft") {
            const draftMockup = await prisma.wizardDraftMockupItem.findFirst({
              where: { id: parsed.sourceId, draftId: image.mockupJob.draftId },
              select: {
                compositeRegionPx: true,
                mockup: {
                  select: { compositeRegionPx: true },
                },
              },
            });
            if (draftMockup) {
              compositeRegionPx = draftMockup.compositeRegionPx ?? draftMockup.mockup.compositeRegionPx;
            }
          }

          const outputKey = `custom-mockups/renders/${image.mockupJobId}/${mockupImageId}-output.webp`;
          const outputPath = storage.resolvePath(outputKey);
          await mkdir(dirname(outputPath), { recursive: true });

          // Fetch cached blank mockup source (buffer + dimensions) & cached design buffer in parallel
          const [sourceAsset, designBuffer] = await Promise.all([
            resolveMockupSourceCached(sourceUrl),
            readDesignBufferCached(storage.resolvePath(designStoragePath)),
          ]);

          // Custom placement is expressed directly in source-image pixels and is
          // used only to render listing media. It must not inherit Printify's
          // physical print-area dimensions or placement profiles.
          const imgW = sourceAsset.width;
          const imgH = sourceAsset.height;
          const effectiveRegion = compositeRegionPx
            ? normalizeCompositeRegionPx(compositeRegionPx)
            : null;
          const runtimeRegion = effectiveRegion
            ? scaleCompositeRegionToImage(effectiveRegion, imgW, imgH)
            : null;

          const region = coerceCustomCompositeRegion(runtimeRegion);
          if (isOutOfBounds(region, { x: 0, y: 0, width: imgW, height: imgH })) {
            throw new Error("Custom mockup compositeRegionPx is outside the source image");
          }

          const topDropRatio = getMockupFrameTopDropRatio(image.mockupJob.draft.store);
          await compositeImageOnCustomMockup(
            sourceAsset.buffer,
            designBuffer,
            region,
            outputPath,
            {
              width: imgW,
              height: imgH,
            },
            topDropRatio,
          );

          // Write to MockupImage.compositeUrl only — no write to CustomMockupSource.outputPath
          await markImageCompleted(mockupImageId, outputKey);

          console.log(
            `[MockupWorker] Successfully processed custom composite image ${mockupImageId}`,
          );
          return { success: true, relativePath: outputKey };
        }

        // 2. Resolve storage path
        const ext = ".png"; // Composite engine outputs PNG
        const relativePath = `mockups/composite_${mockupImageId}${ext}`;
        const absolutePath = storage.resolvePath(relativePath);
        await mkdir(dirname(absolutePath), { recursive: true });

        // 3. Composite image using existing engine
        const [sourceBuffer, designBuffer] = await Promise.all([
          resolveMockupSourceBuffer(sourceUrl, {
            colorHex: colorOverlayHex,
          }),
          readDesignBufferCached(storage.resolvePath(designStoragePath)),
        ]);

        await compositeImage({
          mockupBuffer: sourceBuffer,
          designBuffer: designBuffer,
          placement: coercePlacement(placementData),
          outputPath: absolutePath,
        });

        // 4. Update status to completed
        await markImageCompleted(mockupImageId, relativePath);

        console.log(`[MockupWorker] Successfully processed image ${mockupImageId}`);
        return { success: true, relativePath };
      } catch (error) {
        console.error(`[MockupWorker] Failed to process image ${mockupImageId}`, error);

        const message = error instanceof Error ? error.message : "Unknown error";
        if (!mockupImageId) {
          throw error;
        }

        if (isFinalBullMqAttempt(job.attemptsMade, job.opts.attempts)) {
          await markImageFailed(mockupImageId, message);
        } else {
          await prisma.mockupImage.updateMany({
            where: {
              id: mockupImageId,
              compositeStatus: { notIn: ["completed", "failed"] },
            },
            data: {
              compositeStatus: "processing",
              compositeError: message,
            },
          });
        }

        throw error; // Let BullMQ handle retries
      }
    },
    {
      connection: redisConnection,
      concurrency,
    },
  );

  worker.on("failed", (job, err) => {
    console.error(`Job ${job?.id} failed with ${err.message}`);
  });

  worker.on("completed", (job) => {
    console.log(`Job ${job.id} completed successfully`);
  });

  globalForMockupWorker.mockupWorker = worker;
  return worker;
}

function coercePlacement(value: unknown): Placement {
  if (!value || typeof value !== "object") return DEFAULT_PLACEMENT;
  const placement = value as Partial<Placement>;
  if (
    typeof placement.xMm !== "number" ||
    typeof placement.yMm !== "number" ||
    typeof placement.widthMm !== "number" ||
    typeof placement.heightMm !== "number"
  ) {
    return DEFAULT_PLACEMENT;
  }

  return {
    ...DEFAULT_PLACEMENT,
    ...placement,
  };
}

function coerceCustomCompositeRegion(value: unknown): CustomCompositeRegion {
  if (!value || typeof value !== "object") {
    throw new Error("Custom mockup source is missing compositeRegionPx");
  }
  const region = value as Partial<CustomCompositeRegion>;
  const x = Number(region.x);
  const y = Number(region.y);
  const width = Number(region.width);
  const height = Number(region.height);
  const rotationDeg = Number(region.rotationDeg ?? 0);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(rotationDeg)
  ) {
    throw new Error("Invalid custom mockup compositeRegionPx");
  }

  return { x, y, width, height, rotationDeg };
}

async function markImageCompleted(mockupImageId: string, relativePath: string): Promise<void> {
  if (!mockupImageId) return;
  const image = await prisma.mockupImage.findUnique({
    where: { id: mockupImageId },
    select: { mockupJobId: true },
  });
  if (!image) return;

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.mockupImage.updateMany({
      where: {
        id: mockupImageId,
        compositeStatus: { notIn: ["completed", "failed"] },
      },
      data: {
        compositeUrl: relativePath,
        compositeStatus: "completed",
        compositeError: null,
      },
    });

    if (result.count > 0) {
      await tx.mockupJob.update({
        where: { id: image.mockupJobId },
        data: { completedImages: { increment: 1 } },
      });
    }

    return result.count;
  });

  if (updated > 0) {
    await refreshMockupJobStatus(image.mockupJobId);
  }
}

async function markImageFailed(mockupImageId: string, message: string): Promise<void> {
  if (!mockupImageId) return;
  const image = await prisma.mockupImage.findUnique({
    where: { id: mockupImageId },
    select: { mockupJobId: true },
  });
  if (!image) return;

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.mockupImage.updateMany({
      where: {
        id: mockupImageId,
        compositeStatus: { notIn: ["completed", "failed"] },
      },
      data: {
        compositeStatus: "failed",
        compositeError: message,
      },
    });

    if (result.count > 0) {
      await tx.mockupJob.update({
        where: { id: image.mockupJobId },
        data: { failedImages: { increment: 1 } },
      });
    }

    return result.count;
  });

  if (updated > 0) {
    await refreshMockupJobStatus(image.mockupJobId);
  }
}

async function refreshMockupJobStatus(mockupJobId: string): Promise<void> {
  const job = await prisma.mockupJob.findUnique({
    where: { id: mockupJobId },
    select: {
      totalImages: true,
      completedImages: true,
      failedImages: true,
      status: true,
      draftId: true,
      draftDesignId: true,
    },
  });
  if (!job || job.status !== "running") return;

  const finishedImages = job.completedImages + job.failedImages;

  // Emit per-image SSE progress tick so frontend updates immediately
  if (job.draftId) {
    sseChannels.emit(job.draftId, {
      type: "mockup.progress",
      data: {
        mockupJobId,
        draftDesignId: job.draftDesignId ?? null,
        totalImages: job.totalImages,
        completedImages: job.completedImages,
        failedImages: job.failedImages,
        status:
          finishedImages >= job.totalImages
            ? job.failedImages > 0
              ? "failed"
              : "completed"
            : "running",
        source: "composite",
      },
    });
  }

  if (finishedImages < job.totalImages) return;

  const finalStatus = job.failedImages > 0 ? "failed" : "completed";
  await prisma.mockupJob.update({
    where: { id: mockupJobId },
    data: {
      status: finalStatus,
      errorMessage: job.failedImages > 0 ? "Some mockup images failed" : null,
    },
  });
}
