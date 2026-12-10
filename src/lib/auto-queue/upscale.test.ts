import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import {
  AI_TOP_OFFSET_RATIO,
  DEFAULT_TOP_OFFSET_RATIO,
  detectDesignFlow,
  getTopOffsetRatioForFlow,
  liftLowDesignToTop,
  upscaleDesignToPrintSize,
} from "./upscale";

test("detectDesignFlow returns STANDARD for 4200x4800 and 4500x5400 designs without upscale note", () => {
  assert.equal(detectDesignFlow({ width: 4200, height: 4800 }), "STANDARD");
  assert.equal(detectDesignFlow({ width: 4500, height: 5400, sheetNote: "Designer export" }), "STANDARD");
});

test("detectDesignFlow returns AI_UPSCALE for small 1000x1200 images automatically", () => {
  assert.equal(detectDesignFlow({ width: 1000, height: 1200 }), "AI_UPSCALE");
  assert.equal(detectDesignFlow({ width: 2048, height: 2048 }), "AI_UPSCALE");
});

test("detectDesignFlow honors explicit Sheet note even on larger images", () => {
  assert.equal(
    detectDesignFlow({ width: 4200, height: 4800, sheetNote: "AI_GEN - need upscale check" }),
    "AI_UPSCALE",
  );
  assert.equal(
    detectDesignFlow({ width: 4200, height: 4800, sheetNote: "NEED_UPSCALE" }),
    "AI_UPSCALE",
  );
});

test("upscaleDesignToPrintSize aligns artwork flush to top edge after auto-trim", async () => {
  // Create a 200x100 solid red rectangle centered inside a 400x400 transparent PNG
  const redBox = await sharp({
    create: { width: 200, height: 100, channels: 4, background: { r: 220, g: 40, b: 40, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const input = await sharp({
    create: { width: 400, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: redBox, left: 100, top: 150 }])
    .png()
    .toBuffer();

  const out = await upscaleDesignToPrintSize({
    inputBuffer: input,
    targetWidth: 420,
    targetHeight: 480,
    targetDpi: 300,
    autoTrim: true,
  });

  assert.equal(out.width, 420);
  assert.equal(out.height, 480);

  const expectedTop = Math.round(480 * DEFAULT_TOP_OFFSET_RATIO);
  const { data } = await sharp(out.buffer).raw().toBuffer({ resolveWithObject: true });
  const artworkPixelAlpha = data[((expectedTop + 10) * 420 + 210) * 4 + 3];
  assert.equal(expectedTop, 0);
  assert.ok(artworkPixelAlpha > 200);
});

test("upscaleDesignToPrintSize aligns AI_UPSCALE artwork flush to top edge (top = 0)", async () => {
  assert.equal(getTopOffsetRatioForFlow("AI_UPSCALE"), AI_TOP_OFFSET_RATIO);
  assert.equal(AI_TOP_OFFSET_RATIO, 0);

  const redBox = await sharp({
    create: { width: 200, height: 100, channels: 4, background: { r: 220, g: 40, b: 40, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const input = await sharp({
    create: { width: 400, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: redBox, left: 100, top: 150 }])
    .png()
    .toBuffer();

  const out = await upscaleDesignToPrintSize({
    inputBuffer: input,
    targetWidth: 420,
    targetHeight: 480,
    targetDpi: 300,
    autoTrim: true,
    topOffsetRatio: getTopOffsetRatioForFlow("AI_UPSCALE"),
  });

  assert.equal(out.width, 420);
  assert.equal(out.height, 480);

  const { data } = await sharp(out.buffer).raw().toBuffer({ resolveWithObject: true });
  const topRowCenterAlpha = data[(0 * 420 + 210) * 4 + 3];
  assert.ok(topRowCenterAlpha > 200, "Expected artwork to start flush at y = 0");
});

test("liftLowDesignToTop shifts low-sitting artwork upward without resizing", async () => {
  const blueBox = await sharp({
    create: { width: 200, height: 100, channels: 4, background: { r: 30, g: 120, b: 220, alpha: 1 } },
  })
    .png()
    .toBuffer();

  // Artwork placed 200px down inside a 420x480 canvas (~41.6% empty top whitespace)
  const lowInput = await sharp({
    create: { width: 420, height: 480, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: blueBox, left: 110, top: 200 }])
    .png()
    .toBuffer();

  const lifted = await liftLowDesignToTop(lowInput, { maxTopPaddingRatio: 0.03 });
  assert.equal(lifted.lifted, true);
  assert.equal(lifted.width, 420);
  assert.equal(lifted.height, 480);
  assert.ok(lifted.shiftedPx > 150, "Expected artwork to be shifted up significantly");

  const { data } = await sharp(lifted.buffer).raw().toBuffer({ resolveWithObject: true });
  const nearTopAlpha = data[(15 * 420 + 210) * 4 + 3];
  assert.ok(nearTopAlpha > 200, "Expected lifted artwork near top of canvas");

  // Re-running on already lifted artwork should be a no-op
  const secondPass = await liftLowDesignToTop(lifted.buffer, { maxTopPaddingRatio: 0.03 });
  assert.equal(secondPass.lifted, false);
});
