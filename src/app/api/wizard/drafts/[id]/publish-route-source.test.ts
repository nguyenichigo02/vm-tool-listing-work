import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync(new URL("./publish/route.ts", import.meta.url), "utf8");

describe("wizard publish route queue contract", () => {
  it("guards initial publish by tenant and draft before creating listings", () => {
    assert.match(
      source,
      /pg_advisory_xact_lock\(hashtext\(\$\{session\.tenantId\}\), hashtext\(\$\{draftId\}\)\)/,
    );
    assert.match(source, /prisma\.\$transaction/);
    assert.match(source, /FROM wizard_drafts[\s\S]*FOR UPDATE/);
  });

  it("creates publish attempts, attempt-scoped jobs, and outbox rows", () => {
    assert.match(source, /publishAttempt\.create/);
    assert.match(source, /publishAttemptId:\s*attempt\.id/);
    assert.match(source, /idempotencyKey:\s*`\$\{input\.listing\.id\}:\$\{attempt\.id\}:SHOPIFY`/);
    assert.match(source, /idempotencyKey:\s*`\$\{input\.listing\.id\}:\$\{attempt\.id\}:PRINTIFY`/);
    assert.match(source, /publishOutbox\.create/);
    assert.match(source, /activePublishAttemptId:\s*attempt\.id/);
  });

  it("carries forward latest succeeded stage jobs deterministically", () => {
    assert.match(source, /latestSucceededJobForStage/);
    assert.match(source, /orderBy:\s*\{\s*createdAt:\s*"desc"\s*\}/);
    assert.match(source, /shopifyResumeFromAttemptId/);
    assert.match(source, /printifyResumeFromAttemptId/);
  });

  it("does not treat stale active attempt pointers on terminal listings as running", () => {
    assert.match(source, /function isTerminalListingStatus/);
    assert.match(source, /\["ACTIVE", "FAILED", "PARTIAL_FAILURE"\]\.includes\(status\)/);
    assert.match(source, /if \(isTerminalListingStatus\(listing\.status\)\) return false/);
    assert.match(source, /"RETRY_SCHEDULED"/);
  });

  it("does not run publish workers inline in the web process", () => {
    assert.doesNotMatch(source, /runPublishWorker/);
    assert.doesNotMatch(source, /runPublishWorkersWithConcurrency/);
  });

  it("locks design assets and refuses publish after retention purge", () => {
    assert.match(source, /assetRetentionState !== "RETAINED"/);
    assert.match(source, /lockDesignAssetRetention\(tx, retentionDesignIds\)/);
    assert.match(source, /DesignAssetsPurgedError/);
  });

  it("runs variant preflight before the transaction", () => {
    const preflightIndex = source.indexOf("await loadDraftVariantPreflight");
    const transactionIndex = source.indexOf("await prisma.$transaction");

    assert.ok(preflightIndex >= 0);
    assert.ok(transactionIndex >= 0);
    assert.ok(preflightIndex < transactionIndex);
    assert.match(source, /status:\s*422/);
    assert.match(source, /status:\s*503/);
  });
});
