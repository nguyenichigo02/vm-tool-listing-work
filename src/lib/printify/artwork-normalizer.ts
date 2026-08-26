import sharp from "sharp";

export const PRINTIFY_ARTWORK_WIDTH_PX = 4200;
export const PRINTIFY_ARTWORK_HEIGHT_PX = 4800;
export const PRINTIFY_ARTWORK_DENSITY_DPI = 300;
export const PRINTIFY_ALPHA_THRESHOLD = 8;

export interface NormalizedPrintifyArtwork {
  buffer: Buffer;
  width: typeof PRINTIFY_ARTWORK_WIDTH_PX;
  height: typeof PRINTIFY_ARTWORK_HEIGHT_PX;
  sourceWidth: number;
  sourceHeight: number;
  contentBounds: { left: number; top: number; width: number; height: number };
}

export class PrintifyArtworkValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrintifyArtworkValidationError";
  }
}

export async function normalizePrintifyArtwork(source: Buffer): Promise<NormalizedPrintifyArtwork> {
  let sourceWidth: number;
  let sourceHeight: number;

  try {
    const metadata = await sharp(source).metadata();
    sourceWidth = metadata.width ?? 0;
    sourceHeight = metadata.height ?? 0;
  } catch {
    throw new PrintifyArtworkValidationError("Printify artwork source is unreadable.");
  }

  if (sourceWidth < PRINTIFY_ARTWORK_WIDTH_PX || sourceHeight < PRINTIFY_ARTWORK_HEIGHT_PX) {
    throw new PrintifyArtworkValidationError(
      `Printify artwork source must be at least ${PRINTIFY_ARTWORK_WIDTH_PX} x ${PRINTIFY_ARTWORK_HEIGHT_PX} pixels.`,
    );
  }

  const { data, info } = await sharp(source).ensureAlpha().raw().toBuffer({
    resolveWithObject: true,
  });
  let minX = info.width;
  let minY = info.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      if (data[(y * info.width + x) * 4 + 3] < PRINTIFY_ALPHA_THRESHOLD) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  if (maxX < 0 || maxY < 0) {
    throw new PrintifyArtworkValidationError("Printify artwork contains no visible artwork.");
  }

  const contentBounds = {
    left: minX,
    top: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
  const resizeScale = Math.min(
    PRINTIFY_ARTWORK_WIDTH_PX / contentBounds.width,
    PRINTIFY_ARTWORK_HEIGHT_PX / contentBounds.height,
  );
  if (resizeScale > 1) {
    const effectiveDpi = Math.floor(PRINTIFY_ARTWORK_DENSITY_DPI / resizeScale);
    throw new PrintifyArtworkValidationError(
      `Printify visible artwork resolution is insufficient: approximately ${effectiveDpi} DPI available; ${PRINTIFY_ARTWORK_DENSITY_DPI} DPI required.`,
    );
  }

  const resized = await sharp(source)
    .ensureAlpha()
    .extract(contentBounds)
    .resize({
      width: PRINTIFY_ARTWORK_WIDTH_PX,
      height: PRINTIFY_ARTWORK_HEIGHT_PX,
      fit: "inside",
      withoutEnlargement: false,
    })
    .png()
    .toBuffer({ resolveWithObject: true });
  const left = Math.floor((PRINTIFY_ARTWORK_WIDTH_PX - resized.info.width) / 2);
  const right = PRINTIFY_ARTWORK_WIDTH_PX - resized.info.width - left;
  const bottom = PRINTIFY_ARTWORK_HEIGHT_PX - resized.info.height;
  const buffer = await sharp(resized.data)
    .extend({
      top: 0,
      bottom,
      left,
      right,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .ensureAlpha()
    .withMetadata({ density: PRINTIFY_ARTWORK_DENSITY_DPI })
    .png()
    .toBuffer();

  return {
    buffer,
    width: PRINTIFY_ARTWORK_WIDTH_PX,
    height: PRINTIFY_ARTWORK_HEIGHT_PX,
    sourceWidth,
    sourceHeight,
    contentBounds,
  };
}
