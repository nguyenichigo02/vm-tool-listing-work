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
 * Subtle vertical top margin ratio inside the front print area (2.5% of 4800px = 120px)
 * for STANDARD designs, shifting trimmed artwork slightly below the collar without shrinking its size.
 */
export const DEFAULT_TOP_OFFSET_RATIO = 0.025;
/**
 * AI_UPSCALE designs are shifted down by 1% of the 4200x4800 print frame (top = 48px)
 * so artwork sits cleanly below the T-shirt collar.
 */
export const AI_TOP_OFFSET_RATIO = 0.01;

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

  const output = await sharp({
    create: {
      width: targetWidth,
      height: targetHeight,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      {
        input: artworkRaw,
        raw: {
          width: artworkInfo.width,
          height: artworkInfo.height,
          channels: artworkInfo.channels,
        },
        left: leftPx,
        top: topOffsetPx,
      },
    ])
    .withMetadata({ density: targetDpi })
    .png({ compressionLevel: 6 })
    .toBuffer();

  return {
    buffer: output,
    width: targetWidth,
    height: targetHeight,
    dpi: targetDpi,
    engine,
  };
}
