import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workerSource = readFileSync(
  new URL("./commercial-refresh-worker.ts", import.meta.url),
  "utf8",
);
const pollWorkerSource = readFileSync(
  new URL("../mockup/printify-poll-worker.ts", import.meta.url),
  "utf8",
);
const standaloneWorkerSource = readFileSync(
  new URL("../../../start-worker.ts", import.meta.url),
  "utf8",
);

test("commercial refresh worker runs the store-scoped cache rebuild", () => {
  assert.match(workerSource, /concurrency: 1/);
  assert.match(workerSource, /ensureVariantCostCache/);
  assert.match(workerSource, /account\.close\(\)/);
  assert.match(pollWorkerSource, /export \{ startPrintifyCommercialRefreshWorker \}/);
  assert.match(standaloneWorkerSource, /startPrintifyCommercialRefreshWorker\(\)/);
});
