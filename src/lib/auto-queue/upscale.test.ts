import assert from "node:assert/strict";
import test from "node:test";
import { detectDesignFlow } from "./upscale";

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
