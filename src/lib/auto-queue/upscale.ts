import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";

const execFileAsync = promisify(execFile);

export type DesignFlowType = "STANDARD" | "AI_UPSCALE";
export type UpscaleEngine = "realesrgan" | "sharp" | "none";

export interface ScaleMetadata {
  originalWidth: number;
  originalHeight: number;
  targetWidth: number;
  targetHeight: number;
  targetDpi: number;
  engine: UpscaleEngine;
  scaledStoragePath?: string;
  summary: string;
}

const AI_UPSCALE_NOTE_RE =
  /(?:^|\b)(?:ai(?:[_\-\s]?(?:design|gen|upscale|scale|flow))?|m[aẫ]u[_\-\s]?ai|need[_\-\s]?upscale|1000x1200)(?:\b|$)/i;
export const STANDARD_MIN_DIMENSION_PX = 3000;
export const DEFAULT_PRINT_WIDTH = 4200;
export const DEFAULT_PRINT_HEIGHT = 4800;
export const DEFAULT_PRINT_DPI = 300;
/**
 * Align artwork flush to the top edge of the 4200x4800 print frame (top = 0px)
 * so it sits right at the configured top edge of the mockup placement box.
 */
export const DEFAULT_TOP_OFFSET_RATIO = 0;
/**
 * AI_UPSCALE designs are also aligned flush to the top edge of the 4200x4800 print frame (top = 0px).
 */
export const AI_TOP_OFFSET_RATIO = 0;

export function getTopOffsetRatioForFlow(flowType: DesignFlowType): number {
  return flowType === "AI_UPSCALE" ? AI_TOP_OFFSET_RATIO : DEFAULT_TOP_OFFSET_RATIO;
}

/**
 * Determine whether a design follows the STANDARD flow (already print-ready, e.g. 4200x4800 / 4500x5400)
 * or the AI_UPSCALE flow (small AI-generated image e.g. 1000x1200, or explicitly flagged via Sheet note).
 */
export function detectDesignFlow(params: {
  width: number;
  height: number;
  sheetNote?: string | null;
}): DesignFlowType {
  if (params.sheetNote && AI_UPSCALE_NOTE_RE.test(params.sheetNote)) {
    return "AI_UPSCALE";
  }
  if (params.width < STANDARD_MIN_DIMENSION_PX || params.height < STANDARD_MIN_DIMENSION_PX) {
    return "AI_UPSCALE";
  }
  return "STANDARD";
}

function resolveRealEsrganBin(): string | null {
  // Only run Real-ESRGAN when explicitly opted-in via REALESRGAN_BIN (requires GPU;
  // software Vulkan lavapipe on CPU-only VPS spikes RAM and causes OOM 502).
  const fromEnv = process.env.REALESRGAN_BIN?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  return null;
}

async function runRealEsrgan4x(inputBuffer: Buffer, binPath: string): Promise<Buffer> {
  const workDir = await mkdtemp(join(tmpdir(), "vmg-upscale-"));
  const inPath = join(workDir, "in.png");
  const outPath = join(workDir, "out.png");
  const modelsDir = join(dirname(binPath), "models");
  const args = [
    "-i",
    inPath,
    "-o",
    outPath,
    "-s",
    "4",
    "-f",
    "png",
    ...(existsSync(modelsDir) ? ["-m", modelsDir, "-n", "realesrgan-x4plus"] : []),
  ];
  try {
    await writeFile(inPath, inputBuffer);
    await execFileAsync(binPath, args, {
      timeout: 90_000,
    });
    return await readFile(outPath);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

let upscaleQueueTail: Promise<void> = Promise.resolve();

/**
 * Serialize heavy 4200x4800 sharp pipelines to 1 at a time across the process so
 * parallel sync workers never spike RSS past PM2's 1G max_memory_restart limit (HTTP 502).
 */
async function withUpscaleLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = upscaleQueueTail;
  let release!: () => void;
  upscaleQueueTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Zero-token local upscaler to print-ready 4200x4800 @ 300 DPI PNG (transparent background).
 * Uses local Real-ESRGAN CLI if REALESRGAN_BIN is configured, falling back to sharp Lanczos3 + sharpen.
 */
export async function upscaleDesignToPrintSize(params: {
  inputBuffer: Buffer;
  targetWidth?: number;
  targetHeight?: number;
  targetDpi?: number;
  autoTrim?: boolean;
  topOffsetRatio?: number;
}): Promise<{
  buffer: Buffer;
  width: number;
  height: number;
  dpi: number;
  engine: "realesrgan" | "sharp";
}> {
  return withUpscaleLock(async () => {
    // Prevent libvips from caching decoded 4200x4800 RGBA buffers across sequential designs
    sharp.cache(false);

    const targetWidth = params.targetWidth ?? DEFAULT_PRINT_WIDTH;
    const targetHeight = params.targetHeight ?? DEFAULT_PRINT_HEIGHT;
    const targetDpi = params.targetDpi ?? DEFAULT_PRINT_DPI;
    const topOffsetRatio = Math.max(0, Math.min(0.35, params.topOffsetRatio ?? DEFAULT_TOP_OFFSET_RATIO));
    const topOffsetPx = Math.round(targetHeight * topOffsetRatio);
    const availableHeight = Math.max(1, targetHeight - topOffsetPx);
    const esrganBin = resolveRealEsrganBin();

    let workingBuffer = params.inputBuffer;
    let engine: "realesrgan" | "sharp" = "sharp";

    if (esrganBin) {
      try {
        workingBuffer = await runRealEsrgan4x(params.inputBuffer, esrganBin);
        engine = "realesrgan";
      } catch {
        // Fallback cleanly to sharp if local binary is unavailable
        workingBuffer = params.inputBuffer;
        engine = "sharp";
      }
    }

    let artworkPipeline = sharp(workingBuffer, { limitInputPixels: false });
    if (params.autoTrim !== false) {
      artworkPipeline = artworkPipeline.trim();
    }

    artworkPipeline = artworkPipeline.resize(targetWidth, availableHeight, {
      fit: "inside",
      kernel: "lanczos3",
    });

    if (engine === "sharp") {
      artworkPipeline = artworkPipeline.sharpen({ sigma: 1.2, m1: 1.0, m2: 2.0 });
    }

    const { data: artworkRaw, info: artworkInfo } = await artworkPipeline
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const leftPx = Math.max(0, Math.round((targetWidth - artworkInfo.width) / 2));
    const rightPx = Math.max(0, targetWidth - artworkInfo.width - leftPx);
    const bottomPx = Math.max(0, targetHeight - artworkInfo.height - topOffsetPx);

    const output = await sharp(artworkRaw, {
      raw: {
        width: artworkInfo.width,
        height: artworkInfo.height,
        channels: artworkInfo.channels,
      },
    })
      .extend({
        top: topOffsetPx,
        bottom: bottomPx,
        left: leftPx,
        right: rightPx,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .withMetadata({ density: targetDpi })
      .png({ compressionLevel: 4 })
      .toBuffer();

    return {
      buffer: output,
      width: targetWidth,
      height: targetHeight,
      dpi: targetDpi,
      engine,
    };
  });
}

/**
 * Inspect an already-sized design PNG (e.g. ORIGINAL 4200x4800) for excessive transparent
 * whitespace at the top (artwork sitting too low on the chest). If top empty padding exceeds
 * `maxTopPaddingRatio` (default 3%), shift pixels straight UP with zero resizing/quality loss.
 */
export async function liftLowDesignToTop(
  inputBuffer: Buffer,
  options?: { maxTopPaddingRatio?: number; targetDpi?: number },
): Promise<{
  buffer: Buffer;
  lifted: boolean;
  shiftedPx: number;
  width: number;
  height: number;
}> {
  const maxTopPaddingRatio = options?.maxTopPaddingRatio ?? 0.03;

  return withUpscaleLock(async () => {
    sharp.cache(false);

    const meta = await sharp(inputBuffer, { limitInputPixels: false }).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width < 2 || height < 2) {
      return { buffer: inputBuffer, lifted: false, shiftedPx: 0, width, height };
    }

    // Scan the full-resolution alpha channel row-by-row from top to find the EXACT first visible pixel.
    // Never use downsampled sharp.trim() here because threshold trimming can clip thin/distressed text.
    let firstNonEmptyRow = height;
    try {
      const { data: alphaData, info: alphaInfo } = await sharp(inputBuffer, {
        limitInputPixels: false,
      })
        .ensureAlpha()
        .extractChannel("alpha")
        .raw()
        .toBuffer({ resolveWithObject: true });

      const w = alphaInfo.width;
      const h = alphaInfo.height;
      // Ignore 1-5 stray dust/anti-alias specks left by background removal at the top of 4200px PNGs,
      // while still detecting even thin tips/distressed text (min 6 visible pixels on a 4200px row).
      const minPixelsInRow = Math.max(4, Math.round(w * 0.0015));
      for (let y = 0; y < h; y++) {
        const rowStart = y * w;
        const rowEnd = rowStart + w;
        let visibleCount = 0;
        for (let i = rowStart; i < rowEnd; i++) {
          if (alphaData[i]! >= 25) {
            visibleCount++;
            if (visibleCount >= minPixelsInRow) {
              firstNonEmptyRow = y;
              break;
            }
          }
        }
        if (firstNonEmptyRow < height) break;
      }
    } catch {
      return { buffer: inputBuffer, lifted: false, shiftedPx: 0, width, height };
    }

    // Fully transparent image or artwork already starts near the top
    if (firstNonEmptyRow >= height || firstNonEmptyRow / height <= maxTopPaddingRatio) {
      return { buffer: inputBuffer, lifted: false, shiftedPx: 0, width, height };
    }

    // Keep a 12px safety buffer above the first visible row so thin strokes/anti-aliased edges are never clipped
    const shiftPx = Math.min(height - 1, Math.max(0, firstNonEmptyRow - 12));
    if (shiftPx <= 0) {
      return { buffer: inputBuffer, lifted: false, shiftedPx: 0, width, height };
    }

    const liftedBuffer = await sharp(inputBuffer, { limitInputPixels: false })
      .ensureAlpha()
      .extract({
        left: 0,
        top: shiftPx,
        width,
        height: height - shiftPx,
      })
      .extend({
        top: 0,
        bottom: shiftPx,
        left: 0,
        right: 0,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .withMetadata({ density: options?.targetDpi ?? meta.density ?? DEFAULT_PRINT_DPI })
      .png({ compressionLevel: 4 })
      .toBuffer();

    return {
      buffer: liftedBuffer,
      lifted: true,
      shiftedPx: shiftPx,
      width,
      height,
    };
  });
}
