import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("standalone worker statically imports workers after loading standalone environment", () => {
  const source = readFileSync(join(process.cwd(), "start-worker.ts"), "utf8");
  const envSource = readFileSync(
    join(process.cwd(), "src/lib/env/standalone-worker-env.ts"),
    "utf8",
  );

  assert.match(envSource, /dotenv\.config\(\{ path: "\.env" \}\)/);
  assert.match(envSource, /process\.env\.NODE_ENV !== "production"/);
  assert.match(envSource, /dotenv\.config\(\{ path: "\.env\.local", override: true \}\)/);
  assert.match(source, /import "\.\/src\/lib\/env\/standalone-worker-env"/);
  assert.match(
    source,
    /import \{[\s\S]*startPrintifyMockupPollWorker[\s\S]*\} from "\.\/src\/lib\/mockup\/printify-poll-worker"/,
  );
  assert.doesNotMatch(source, /import\(/);
  assert.match(source, /startPrintifyMockupPollWorker/);
  assert.match(source, /printifyMockupPollWorker\s*=\s*startPrintifyMockupPollWorker\(\)/);
  assert.match(source, /printifyMockupPollWorker\?\.close\(\)/);
  assert.match(source, /startListingAssetRetentionWorker\(\)/);
  assert.match(source, /listingAssetRetentionWorker\?\.close\(\)/);
});

test("PM2 ecosystem includes a dedicated worker process", () => {
  const source = readFileSync(join(process.cwd(), "ecosystem.config.js"), "utf8");

  assert.match(source, /name:\s*["']mockupai-worker["']/);
  assert.match(source, /args:\s*["']run worker["']/);
  assert.match(source, /NODE_ENV:\s*["']production["']/);
  assert.match(source, /LISTING_ASSET_RETENTION_SCHEDULER_ENABLED:[\s\S]*\|\|\s*["']true["']/);
  assert.match(source, /LISTING_ASSET_RETENTION_DELETE_ENABLED:[\s\S]*\|\|\s*["']false["']/);
});

test("PM2 web and worker share the same absolute upload directory", () => {
  const source = readFileSync(join(process.cwd(), "ecosystem.config.js"), "utf8");

  assert.match(
    source,
    /const UPLOAD_DIR = process\.env\.UPLOAD_DIR \|\| path\.join\(__dirname,\s*"uploads"\)/,
  );
  assert.match(source, /name:\s*"mockupai"[\s\S]*UPLOAD_DIR/);
  assert.match(source, /name:\s*"mockupai-worker"[\s\S]*UPLOAD_DIR/);
});
