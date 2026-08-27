import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import {
  normalizePrintifyArtwork,
  PRINTIFY_ALPHA_THRESHOLD,
  PRINTIFY_ARTWORK_DENSITY_DPI,
  PRINTIFY_ARTWORK_HEIGHT_PX,
  PRINTIFY_ARTWORK_WIDTH_PX,
} from "./artwork-normalizer";

interface Bounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

async function rectangle(width: number, height: number, alpha = 255): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 25, g: 50, b: 75, alpha: alpha / 255 },
    },
  })
    .png()
    .toBuffer();
}

async function buildFixture(input: {
  canvas: { width: number; height: number };
  content?: Bounds;
  noise?: { left: number; top: number; alpha: number };
}): Promise<Buffer> {
  const composites: sharp.OverlayOptions[] = [];
  if (input.content) {
    composites.push({
      input: await rectangle(input.content.width, input.content.height),
      left: input.content.left,
      top: input.content.top,
    });
  }
  if (input.noise) {
    composites.push({
      input: await rectangle(1, 1, input.noise.alpha),
      left: input.noise.left,
      top: input.noise.top,
    });
  }

  return sharp({
    create: {
      width: input.canvas.width,
      height: input.canvas.height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(composites)
    .png()
    .toBuffer();
}

async function readVisibleBounds(buffer: Buffer, threshold: number): Promise<Bounds | null> {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({
    resolveWithObject: true,
  });
  let minX = info.width;
  let minY = info.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      if (data[(y * info.width + x) * 4 + 3] < threshold) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  if (maxX < 0 || maxY < 0) return null;
  return {
    left: minX,
    top: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}

test("normalizes the production-shaped padded design to a 4200 x 4800 canvas", async () => {
  const sourceBounds = { left: 37, top: 34, width: 4426, height: 3165 };
  const source = await buildFixture({
    canvas: { width: 4500, height: 5400 },
    content: sourceBounds,
  });

  const result = await normalizePrintifyArtwork(source);
  const metadata = await sharp(result.buffer).metadata();
  const outputBounds = await readVisibleBounds(result.buffer, PRINTIFY_ALPHA_THRESHOLD);

  assert.equal(metadata.width, PRINTIFY_ARTWORK_WIDTH_PX);
  assert.equal(metadata.height, PRINTIFY_ARTWORK_HEIGHT_PX);
  assert.equal(metadata.channels, 4);
  assert.equal(metadata.density, PRINTIFY_ARTWORK_DENSITY_DPI);
  assert.deepEqual(result.contentBounds, sourceBounds);
  assert.ok(outputBounds);
  assert.equal(outputBounds?.top, 0);
  assert.equal(outputBounds?.left, 0);
  assert.equal(outputBounds?.width, PRINTIFY_ARTWORK_WIDTH_PX);
  assert.ok(
    Math.abs((outputBounds?.width ?? 0) / (outputBounds?.height ?? 1) - 4426 / 3165) < 0.002,
  );
});

test("centers narrow visible artwork without stretching it", async () => {
  const source = await buildFixture({
    canvas: { width: 4500, height: 5400 },
    content: { left: 600, top: 200, width: 3300, height: 4950 },
  });

  const result = await normalizePrintifyArtwork(source);
  const outputBounds = await readVisibleBounds(result.buffer, PRINTIFY_ALPHA_THRESHOLD);

  assert.ok(outputBounds);
  assert.equal(outputBounds?.top, 0);
  assert.ok(Math.abs((outputBounds?.left ?? 0) * 2 + (outputBounds?.width ?? 0) - 4200) <= 1);
  assert.ok(Math.abs((outputBounds?.width ?? 0) / (outputBounds?.height ?? 1) - 2 / 3) < 0.002);
});

test("ignores alpha noise below the configured threshold", async () => {
  const source = await buildFixture({
    canvas: { width: 4500, height: 5400 },
    content: { left: 150, top: 400, width: 4200, height: 2800 },
    noise: { left: 0, top: 0, alpha: PRINTIFY_ALPHA_THRESHOLD - 1 },
  });

  const result = await normalizePrintifyArtwork(source);

  assert.deepEqual(result.contentBounds, {
    left: 150,
    top: 400,
    width: 4200,
    height: 2800,
  });
});

test("rejects an empty source image", async () => {
  const empty = await buildFixture({ canvas: { width: 4500, height: 5400 } });

  await assert.rejects(() => normalizePrintifyArtwork(empty), /no visible artwork/i);
});

test("accepts a 4200 x 5000 source when its effective placement resolution is sufficient", async () => {
  const source = await buildFixture({
    canvas: { width: 4200, height: 5000 },
    content: { left: 0, top: 0, width: 4200, height: 5000 },
  });

  const result = await normalizePrintifyArtwork(source);
  const outputBounds = await readVisibleBounds(result.buffer, PRINTIFY_ALPHA_THRESHOLD);

  assert.ok(outputBounds);
  assert.equal(outputBounds?.top, 0);
  assert.equal(outputBounds?.width, 4032);
  assert.equal(outputBounds?.height, 4800);
  assert.equal(outputBounds?.left, 84);
});

test("normalizes visible artwork that needs upscaling so Printify can validate it", async () => {
  const lowResolutionContent = await buildFixture({
    canvas: { width: 4500, height: 5400 },
    content: { left: 1000, top: 1000, width: 2000, height: 2000 },
  });

  const result = await normalizePrintifyArtwork(lowResolutionContent);
  const metadata = await sharp(result.buffer).metadata();
  const outputBounds = await readVisibleBounds(result.buffer, PRINTIFY_ALPHA_THRESHOLD);

  assert.equal(metadata.width, PRINTIFY_ARTWORK_WIDTH_PX);
  assert.equal(metadata.height, PRINTIFY_ARTWORK_HEIGHT_PX);
  assert.equal(metadata.density, PRINTIFY_ARTWORK_DENSITY_DPI);
  assert.deepEqual(result.contentBounds, {
    left: 1000,
    top: 1000,
    width: 2000,
    height: 2000,
  });
  assert.deepEqual(outputBounds, { left: 0, top: 0, width: 4200, height: 4200 });
});
