import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const generationSource = readFileSync(new URL("./generation.ts", import.meta.url), "utf8");
const pollWorkerSource = readFileSync(
  new URL("./printify-poll-worker.ts", import.meta.url),
  "utf8",
);
const variantCatalogSource = readFileSync(
  new URL("../printify/variant-catalog.ts", import.meta.url),
  "utf8",
);

test("wizard and mockup paths do not bypass the catalog cache", () => {
  assert.doesNotMatch(generationSource, /getBlueprintVariants/);
  assert.doesNotMatch(pollWorkerSource, /getBlueprintVariants/);
  assert.doesNotMatch(variantCatalogSource, /client\.getBlueprintVariants/);
  assert.match(generationSource, /buildVariantColorLookup/);
  assert.match(pollWorkerSource, /buildVariantColorLookup/);
});
