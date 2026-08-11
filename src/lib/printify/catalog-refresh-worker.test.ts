import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workerSource = readFileSync(new URL("./catalog-refresh-worker.ts", import.meta.url), "utf8");
const pollWorkerSource = readFileSync(
  new URL("../mockup/printify-poll-worker.ts", import.meta.url),
  "utf8",
);
const standaloneWorkerSource = readFileSync(
  new URL("../../../start-worker.ts", import.meta.url),
  "utf8",
);

test("catalog refresh worker is attached to the standalone worker without a second import path", () => {
  assert.match(workerSource, /concurrency: 1/);
  assert.match(workerSource, /processPrintifyCatalogRefreshJob/);
  assert.match(pollWorkerSource, /export \{ startPrintifyCatalogRefreshWorker \}/);
  assert.match(standaloneWorkerSource, /startPrintifyCatalogRefreshWorker\(\)/);
});
