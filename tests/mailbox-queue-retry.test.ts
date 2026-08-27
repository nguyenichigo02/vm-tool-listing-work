import { DelayedError } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import * as mailboxQueue from "../src/lib/mailboxes/queue";

describe("mailbox queue contention handling", () => {
  it("moves a contended mailbox job to delayed without consuming a retry attempt", async () => {
    const job = {
      data: { mailboxId: "mailbox-1" },
      moveToDelayed: vi.fn().mockResolvedValue(undefined),
    };
    const startedAt = Date.now();

    await expect(
      mailboxQueue.deferMailboxJob(
        job,
        "worker-token",
        new Error("gmail_imap_lock_busy"),
      ),
    ).rejects.toBeInstanceOf(DelayedError);

    const [timestamp, token] = job.moveToDelayed.mock.calls[0] ?? [];
    expect(token).toBe("worker-token");
    expect(timestamp).toBeGreaterThanOrEqual(startedAt + 5_000);
    expect(timestamp).toBeLessThanOrEqual(startedAt + 15 * 60_000);
  });

  it("requeues one failed transport confirmation for read-only reconciliation", async () => {
    const job = {
      id: "reply-confirm-1",
      data: {
        mailboxId: "mailbox-1",
        conversationId: "conversation-1",
        rfcMessageId: "<reply@example.com>",
      },
      failedReason: "Unexpected close",
      updateData: vi.fn().mockResolvedValue(undefined),
      retry: vi.fn().mockResolvedValue(undefined),
    };
    const queue = {
      getJobs: vi.fn().mockResolvedValue([job]),
    };
    const reconcile = (mailboxQueue as unknown as {
      reconcileFailedMailboxReplyConfirmations: (queue: unknown) => Promise<unknown>;
    }).reconcileFailedMailboxReplyConfirmations;

    await expect(reconcile(queue)).resolves.toEqual({ scanned: 1, requeued: 1 });
    expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({ reconciliationAttempts: 1 }));
    expect(job.retry).toHaveBeenCalledWith("failed", { resetAttemptsMade: true });
  });
});
