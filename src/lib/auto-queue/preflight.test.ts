import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBatchColorChange,
  computeMaxColorsForSizes,
  evaluatePreflightGates,
  filterLightColors,
  inferToneFromHex,
  sanitizeTrademarkTitle,
} from "./preflight";

const TONE_MAP = {
  White: "light" as const,
  Natural: "light" as const,
  Black: "dark" as const,
  Navy: "dark" as const,
};

test("evaluatePreflightGates returns READY_DRAFT when all checks pass", () => {
  const res = evaluatePreflightGates({
    title: "Autumn Warbler Vintage Bird Unisex Tee",
    dpi: 300,
    selectedColors: ["White", "Natural"],
    colorToneMap: TONE_MAP,
    retailPriceUsd: 32.99,
    costPriceUsd: 9.04,
  });
  assert.equal(res.status, "READY_DRAFT");
  assert.equal(res.gates.dpi, "pass");
  assert.equal(res.gates.trademark, "pass");
  assert.equal(res.gates.pair, "pass");
});

test("evaluatePreflightGates blocks trademark keywords and sanitizeTrademarkTitle cleans them", () => {
  const res = evaluatePreflightGates({
    title: "Disney Inspired Vintage Forest Tee",
    dpi: 300,
    selectedColors: ["White"],
    colorToneMap: TONE_MAP,
    retailPriceUsd: 32.99,
    costPriceUsd: 9.04,
  });
  assert.equal(res.status, "BLOCKED");
  assert.equal(res.issueType, "trademark");
  assert.equal(res.flaggedKeyword, "disney");

  const cleaned = sanitizeTrademarkTitle("Disney Inspired Vintage Forest Tee", "disney");
  assert.equal(cleaned, "Vintage Forest Tee");

  // Substrings inside normal words (e.g. "nfl" in "Sunflower") must NOT trigger trademark block
  const sunflower = evaluatePreflightGates({
    title: "Vintage Sunflower Garden T-shirt",
    dpi: 300,
    selectedColors: ["White"],
    colorToneMap: TONE_MAP,
    retailPriceUsd: 32.99,
    costPriceUsd: 9.04,
  });
  assert.equal(sunflower.status, "READY_DRAFT");
  assert.equal(sunflower.gates.trademark, "pass");
});

test("evaluatePreflightGates flags dark shirts without dark pair and filterLightColors resolves it", () => {
  const res = evaluatePreflightGates({
    title: "Heron Minimalist Graphic Tee",
    dpi: 300,
    selectedColors: ["White", "Black", "Navy"],
    colorToneMap: TONE_MAP,
    hasDarkPair: false,
    retailPriceUsd: 32.99,
    costPriceUsd: 9.04,
  });
  assert.equal(res.status, "FLAGGED");
  assert.equal(res.issueType, "missing_dark_pair");

  const lightOnly = filterLightColors(["White", "Black", "Navy"], TONE_MAP);
  assert.deepEqual(lightOnly, ["White"]);
});

test("applyBatchColorChange enforces Printify max color cap and keeps at least 1 color", () => {
  assert.equal(computeMaxColorsForSizes(8), 12);
  assert.deepEqual(applyBatchColorChange(["White"], ["Black", "Navy"], "add", 2), ["White", "Black"]);
  assert.deepEqual(applyBatchColorChange(["White", "Black"], ["White", "Black"], "remove", 12), [
    "White",
  ]);
  assert.equal(inferToneFromHex("#ffffff", "auto"), "light");
  assert.equal(inferToneFromHex("#111111", "auto"), "dark");
});
