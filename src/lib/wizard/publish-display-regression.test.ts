import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { ModuleKind, ScriptTarget, transpile } from "typescript";
import { needsShopifySyncAttention, progressObject } from "../publish/manual-republish-policy";
import { hasActivePublishRetry, isRunnablePublishJob } from "./publish-retry-state";

// Exercise the actual UI adapters without mounting the authenticated wizard.
function adapters() {
  const list = readFileSync("src/app/(authed)/wizard/WizardListClient.tsx", "utf8");
  const step = readFileSync("src/app/(authed)/wizard/[draftId]/step-5/page.tsx", "utf8");
  const context = createContext({
    hasActivePublishRetry,
    isRunnablePublishJob,
    needsShopifySyncAttention,
    progressObject,
    STEP_LABELS: ["Store", "Design", "Preview", "Content", "Review"],
    publishJobErrorMessage: () => "Publish failed",
    getPublishPhaseLabel: () => "Pending",
  });
  const code =
    list.slice(
      list.indexOf("function getCurrentPublishJobs"),
      list.indexOf("function getDraftStoreLabel"),
    ) +
    step.slice(
      step.indexOf("function hasPublishedPrintify"),
      step.indexOf("interface PublishResponseEntry"),
    ) +
    step.slice(
      step.indexOf("function compactPublishLogs"),
      step.indexOf("function initialLogsFromPublishResponse"),
    );
  runInContext(
    transpile(code, { target: ScriptTarget.ES2020, module: ModuleKind.CommonJS }),
    context,
  );
  return context;
}

test("list and Step 5 agree on live retries and terminal failures", () => {
  const ui = adapters();
  for (const status of ["FAILED", "PARTIAL_FAILURE"]) {
    for (const jobStatus of ["RETRY_SCHEDULED", "WAITING_EXTERNAL", "FAILED"]) {
      const listing = {
        id: "listing",
        status,
        activePublishAttemptId: "attempt",
        publishJobs: [
          { stage: "PRINTIFY", status: "SUCCEEDED", publishAttemptId: "attempt" },
          { stage: "SHOPIFY", status: jobStatus, publishAttemptId: "attempt" },
        ],
      };
      const draft = { status: "PUBLISHING", currentStep: 5, listings: [listing] };
      assert.equal(
        ui.getDraftPublishDisplayStatus(draft).key,
        jobStatus === "FAILED" ? "PUBLISH_FAILED" : "QUEUED_SHOPIFY",
      );
      assert.equal(
        ui.publishDisplayLabel(ui.publishStateFromPersistedListing(listing)),
        jobStatus === "FAILED" ? "Cần xử lý" : "Chờ đồng bộ Shopify",
      );
    }
  }
});

test("list uses compact Shopify progress and separates queued sync from active sync", () => {
  const ui = adapters();
  const createDraft = (shopifyStatus: string) => ({
    status: "PUBLISHING",
    currentStep: 5,
    listings: [
      {
        id: "listing",
        status: "PUBLISHING",
        activePublishAttemptId: "attempt",
        publishJobs: [
          { stage: "PRINTIFY", status: "SUCCEEDED", publishAttemptId: "attempt" },
          { stage: "SHOPIFY", status: shopifyStatus, publishAttemptId: "attempt" },
        ],
      },
    ],
  });

  const active = ui.getDraftPublishDisplayStatus(createDraft("RUNNING"));
  assert.equal(active.key, "SYNCING_SHOPIFY");
  assert.equal(active.subLabel, "Printify ✓ · Shopify 0/1");
  assert.equal(active.running, true);
  assert.equal(
    ui.getDraftPublishDisplayStatus(createDraft("RETRY_SCHEDULED")).key,
    "QUEUED_SHOPIFY",
  );
  assert.equal(
    ui.getDraftPublishDisplayStatus(createDraft("WAITING_EXTERNAL")).key,
    "QUEUED_SHOPIFY",
  );
});

test("Step 5 exposes manual retry after 30 minutes and keeps background polling active", () => {
  const ui = adapters();
  const listing = {
    id: "hoodie",
    status: "PUBLISHING",
    activePublishAttemptId: "attempt",
    publishJobs: [
      { stage: "PRINTIFY", status: "SUCCEEDED", publishAttemptId: "attempt" },
      {
        stage: "SHOPIFY",
        status: "WAITING_EXTERNAL",
        phase: "WAITING_EXTERNAL",
        publishAttemptId: "attempt",
        progressData: {
          externalReconcile: { waitingSince: new Date(Date.now() - 31 * 60_000).toISOString() },
        },
      },
    ],
  };
  const state = ui.publishStateFromPersistedListing(listing);
  assert.equal(state.status, "PUBLISHING");
  assert.equal(state.syncNeedsAttention, true);
  assert.equal(ui.publishDisplayLabel(state), "Cần xử lý");
  assert.ok(state.logs.some((log: { message: string }) => log.message.includes("bấm Retry")));
});
