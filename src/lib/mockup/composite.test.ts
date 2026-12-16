import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import sharp from "sharp";
import { compositeImageOnCustomMockup } from "./composite.js";
import {
  DEFAULT_MOCKUP_FRAME_TOP_DROP_RATIO,
  getMockupFrameTopDropRatio,
  THE_LUCKY_LOUNGE_MOCKUP_FRAME_TOP_DROP_RATIO,
} from "./top-drop.js";

async function withTempOutput(run: (outputPath: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "custom-mockup-composite-"));
  try {
    await run(join(dir, "output.webp"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("compositeImageOnCustomMockup keeps native mockup dimensions", async () => {
  const mockupBuffer = await sharp({
    create: {
      width: 800,
      height: 1000,
      channels: 3,
      background: "#ffffff",
    },
  }).jpeg().toBuffer();
  const designBuffer = await sharp({
    create: {
      width: 200,
      height: 200,
      channels: 4,
      background: "#ff0000",
    },
  }).png().toBuffer();

  await withTempOutput(async (outputPath) => {
    await compositeImageOnCustomMockup(
      mockupBuffer,
      designBuffer,
      { x: 100, y: 150, width: 300, height: 400, rotationDeg: 0 },
      outputPath,
    );

    const metadata = await sharp(await readFile(outputPath)).metadata();
    assert.equal(metadata.width, 800);
    assert.equal(metadata.height, 1000);
    assert.equal(metadata.format, "webp");
  });
});

test("compositeImageOnCustomMockup supports rotated designs", async () => {
  const mockupBuffer = await sharp({
    create: {
      width: 640,
      height: 640,
      channels: 3,
      background: "#eeeeee",
    },
  }).jpeg().toBuffer();
  const designBuffer = await sharp({
    create: {
      width: 160,
      height: 80,
      channels: 4,
      background: "#0000ff",
    },
  }).png().toBuffer();

  await withTempOutput(async (outputPath) => {
    await compositeImageOnCustomMockup(
      mockupBuffer,
      designBuffer,
      { x: 40, y: 60, width: 220, height: 160, rotationDeg: 45 },
      outputPath,
    );

    const metadata = await sharp(await readFile(outputPath)).metadata();
    assert.equal(metadata.width, 640);
    assert.equal(metadata.height, 640);
  });
});

test("getMockupFrameTopDropRatio returns 2% for The Lucky Lounge and 3% for other stores", () => {
  assert.equal(
    getMockupFrameTopDropRatio({ name: "The Lucky Lounge", shopifyDomain: "tll.myshopify.com" }),
    THE_LUCKY_LOUNGE_MOCKUP_FRAME_TOP_DROP_RATIO,
  );
  assert.equal(
    getMockupFrameTopDropRatio({ name: "TLL", shopifyDomain: "theluckylounge.myshopify.com" }),
    0.02,
  );
  assert.equal(
    getMockupFrameTopDropRatio({ name: "ThreadsMuse", shopifyDomain: "threadsmuse.myshopify.com" }),
    DEFAULT_MOCKUP_FRAME_TOP_DROP_RATIO,
  );
  assert.equal(getMockupFrameTopDropRatio(null), 0.03);
});

test("compositeImageOnCustomMockup honors custom topDropRatio (2% for The Lucky Lounge)", async () => {
  const mockupBuffer = await sharp({
    create: { width: 500, height: 1000, channels: 3, background: "#ffffff" },
  })
    .png()
    .toBuffer();
  const designBuffer = await sharp({
    create: { width: 100, height: 100, channels: 4, background: "#ff0000" },
  })
    .png()
    .toBuffer();

  await withTempOutput(async (outputPath) => {
    await compositeImageOnCustomMockup(
      mockupBuffer,
      designBuffer,
      { x: 100, y: 200, width: 100, height: 100, rotationDeg: 0 },
      outputPath,
      { width: 500, height: 1000 },
      0.02,
    );

    // At 2% of 1000px = 20px drop -> top = 220px. Row 215 should be white, row 225 should be red.
    const { data, info } = await sharp(await readFile(outputPath))
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => {
      const i = (y * info.width + x) * info.channels;
      return [data[i], data[i + 1], data[i + 2]];
    };
    const above = pixel(150, 215);
    const inside = pixel(150, 225);
    assert.ok(above[0] > 240 && above[1] > 240 && above[2] > 240, `Expected white at y=215, got ${above}`);
    assert.ok(inside[0] > 200 && inside[1] < 50 && inside[2] < 50, `Expected red at y=225, got ${inside}`);
  });
});
