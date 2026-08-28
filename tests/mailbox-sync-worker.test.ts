import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  GMAIL_LABEL_OPERATIONS_WORKER_CONCURRENCY,
  MAILBOX_REPLY_WORKER_CONCURRENCY,
  MAILBOX_REPLY_WORKER_LOCK_DURATION_MS,
  MAILBOX_SYNC_WORKER_CONCURRENCY,
  MAILBOX_SYNC_WORKER_LOCK_DURATION_MS,
  startMailboxReplyConfirmationWorker,
  serializeSyncMailboxResult,
} from "../src/lib/jobs/workers/mailbox-sync-worker";

describe("mailbox sync worker", () => {
  it("serializes sync results without BigInt values for BullMQ", () => {
    const result = serializeSyncMailboxResult({
      mailboxId: "mailbox-1",
      skipped: false,
      imported: 1,
      inherited: 0,
      lastCommittedUid: BigInt(42),
      nested: { uid: BigInt(101) },
    } as Parameters<typeof serializeSyncMailboxResult>[0] & { nested: { uid: bigint } });

    expect(result).toEqual({
      mailboxId: "mailbox-1",
      skipped: false,
      imported: 1,
      inherited: 0,
      lastCommittedUid: "42",
      nested: { uid: "101" },
    });
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it("uses conservative defaults for long-running mailbox sync jobs", () => {
    expect(MAILBOX_SYNC_WORKER_CONCURRENCY).toBe(1);
    expect(MAILBOX_SYNC_WORKER_LOCK_DURATION_MS).toBeGreaterThanOrEqual(900_000);
    expect(GMAIL_LABEL_OPERATIONS_WORKER_CONCURRENCY).toBeLessThanOrEqual(2);
    expect(MAILBOX_REPLY_WORKER_CONCURRENCY).toBe(1);
    expect(MAILBOX_REPLY_WORKER_LOCK_DURATION_MS).toBeGreaterThanOrEqual(900_000);
  });

  it("exposes a separate confirmation worker for IMAP readback", () => {
    expect(startMailboxReplyConfirmationWorker).toBeTypeOf("function");
  });

  it("registers a Gmail thread repair worker with the shared IMAP lock path", () => {
    const workerSource = readFileSync("src/lib/jobs/workers/mailbox-sync-worker.ts", "utf8");
    const entrypointSource = readFileSync("start-mailbox-worker.ts", "utf8");

    expect(workerSource).toContain("startGmailThreadRepairWorker");
    expect(workerSource).toContain("repairGmailThread");
    expect(workerSource).toContain("MAILBOX_GMAIL_THREAD_REPAIR_QUEUE_NAME");
    expect(entrypointSource).toContain("startGmailThreadRepairWorker");
  });

  it("registers the Gmail thread repair worker in the primary standalone entrypoint", () => {
    const entrypointSource = readFileSync("start-worker.ts", "utf8");

    expect(entrypointSource).toContain("startGmailThreadRepairWorker");
    expect(entrypointSource).toContain(
      "gmailThreadRepairWorker = startGmailThreadRepairWorker();",
    );
    expect(entrypointSource).toContain("gmailThreadRepairWorker?.close()");
  });

  it("registers the interactive Gmail thread action worker in both standalone entrypoints", () => {
    const workerSource = readFileSync("src/lib/jobs/workers/mailbox-sync-worker.ts", "utf8");
    const primaryEntrypoint = readFileSync("start-worker.ts", "utf8");
    const mailboxEntrypoint = readFileSync("start-mailbox-worker.ts", "utf8");

    expect(workerSource).toContain("startGmailThreadActionWorker");
    expect(workerSource).toContain("processGmailThreadActionJob");
    expect(workerSource).toContain("GMAIL_THREAD_ACTIONS_QUEUE_NAME");
    for (const entrypoint of [primaryEntrypoint, mailboxEntrypoint]) {
      expect(entrypoint).toContain("startGmailThreadActionWorker");
      expect(entrypoint).toContain("gmailThreadActionWorker = startGmailThreadActionWorker();");
      expect(entrypoint).toContain("gmailThreadActionWorker?.close()");
    }
  });
});
