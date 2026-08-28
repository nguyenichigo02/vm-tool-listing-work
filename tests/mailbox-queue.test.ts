import { describe, expect, it, vi } from "vitest";
import * as mailboxQueue from "../src/lib/mailboxes/queue";
import {
  dispatchStaleGmailAttachmentRepairs,
  enqueueGmailLabelOperation,
  enqueueGmailThreadRepair,
  enqueueMailboxReply,
  enqueueMailboxReplyConfirmation,
  enqueueMailboxResponseMetricsRebuild,
  enqueueMailboxSync,
  MAILBOX_SYNC_POLL_INTERVAL_MS,
  MAILBOX_SYNC_SCHEDULER_JOB_ID,
  scheduleMailboxSyncDispatcher,
} from "../src/lib/mailboxes/queue";
import {
  MAILBOX_REPLY_CONFIRMATION_QUEUE_NAME,
  MAILBOX_REPLY_QUEUE_NAME,
} from "../src/lib/queue/queue";

describe("mailbox queue contracts", () => {
  it("coalesces interactive Gmail thread actions while preserving the latest desired state", async () => {
    const enqueueGmailThreadAction = (mailboxQueue as {
      enqueueGmailThreadAction?: (
        input: {
          mailboxId: string;
          conversationId: string;
          gmailThreadId: string;
          action: "MARK_READ" | "MARK_UNREAD" | "REPORT_SPAM" | "MOVE_TO_TRASH";
        },
        queue: unknown,
      ) => Promise<unknown>;
    }).enqueueGmailThreadAction;
    expect(enqueueGmailThreadAction).toBeTypeOf("function");
    if (!enqueueGmailThreadAction) return;

    const queue = { add: vi.fn().mockResolvedValue({ id: "thread-action-1" }) };
    const input = {
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      gmailThreadId: "thread-1",
      action: "MARK_UNREAD" as const,
    };

    await enqueueGmailThreadAction(input, queue);

    expect(queue.add).toHaveBeenCalledWith(
      "gmail-thread-action",
      input,
      expect.objectContaining({
        delay: 250,
        priority: 1,
        attempts: 8,
        backoff: { type: "fixed", delay: 5_000 },
        deduplication: {
          id: "gmail-thread-action-mailbox-1-thread-1",
          replace: true,
          keepLastIfActive: true,
        },
        removeOnComplete: 100,
        removeOnFail: 100,
      }),
    );
  });

  it("enqueues replies with a stable idempotency job id and no retry by default", async () => {
    const queue = { add: vi.fn().mockResolvedValue({ id: "reply-key-1" }) };
    const input = {
      tenantId: "tenant-1",
      actorUserId: "user-1",
      storeId: "store-1",
      mailboxId: "mailbox-1",
      conversationToken: "gmail:conversation-1",
      idempotencyKey: "key-1",
      text: "Hello",
      html: "<p>Hello</p>",
      attachmentIds: ["attachment-1"],
    };

    await enqueueMailboxReply(input, queue as never);

    expect(queue.add).toHaveBeenCalledWith(
      "send-mailbox-reply",
      input,
      expect.objectContaining({
        jobId: "reply-key-1",
        attempts: 1,
        removeOnComplete: 100,
        removeOnFail: 100,
      }),
    );
  });

  it("isolates slow Gmail confirmation from SMTP send capacity", () => {
    expect(MAILBOX_REPLY_CONFIRMATION_QUEUE_NAME).not.toBe(MAILBOX_REPLY_QUEUE_NAME);
  });

  it("gives confirmation readback a longer exponential retry window", async () => {
    const queue = { add: vi.fn().mockResolvedValue({ id: "confirmation-1" }) };
    const input = {
      sendJobId: "reply-send-1",
      tenantId: "tenant-1",
      actorUserId: "user-1",
      storeId: "store-1",
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      gmailThreadId: "thread-1",
      rfcMessageId: "<reply@example.com>",
      text: "Hello",
      contentType: "text/plain",
      attachmentIds: [],
    };

    await enqueueMailboxReplyConfirmation(input, queue as never);

    expect(queue.add).toHaveBeenCalledWith(
      "confirm-mailbox-reply",
      input,
      expect.objectContaining({
        attempts: 8,
        backoff: { type: "exponential", delay: 5_000 },
      }),
    );
  });

  it("dedupes mailbox sync jobs by mailbox while keeping per-operation label jobs deduped", async () => {
    const syncQueue = { add: vi.fn() };
    const labelQueue = { add: vi.fn() };

    await enqueueMailboxSync("mailbox-1", syncQueue as never);
    await enqueueMailboxSync("mailbox-1", syncQueue as never);
    await enqueueGmailLabelOperation("op-1", labelQueue as never);

    const firstSyncOptions = syncQueue.add.mock.calls[0]?.[2];
    const secondSyncOptions = syncQueue.add.mock.calls[1]?.[2];
    expect(firstSyncOptions.jobId).toBe("sync-mailbox-1");
    expect(secondSyncOptions.jobId).toBe("sync-mailbox-1");
    expect(syncQueue.add).toHaveBeenNthCalledWith(
      1,
      "sync-mailbox",
      { mailboxId: "mailbox-1" },
      expect.objectContaining({
        attempts: 5,
        backoff: { type: "exponential", delay: 30_000 },
        removeOnComplete: true,
        removeOnFail: true,
      }),
    );
    expect(labelQueue.add).toHaveBeenCalledWith(
      "gmail-label-operation",
      { operationId: "op-1" },
      expect.objectContaining({
        jobId: "label-op-1",
        attempts: 5,
        backoff: { type: "exponential", delay: 30_000 },
      }),
    );
  });

  it("queues response metric rebuild chunks by scope and cursor", async () => {
    const queue = { add: vi.fn() };

    await enqueueMailboxResponseMetricsRebuild({
      mailboxId: "mailbox-1",
      cursorId: "conversation-9",
      batchSize: 200,
    }, queue as never);

    expect(queue.add).toHaveBeenCalledWith(
      "rebuild-mailbox-response-metrics",
      { mailboxId: "mailbox-1", cursorId: "conversation-9", batchSize: 200 },
      expect.objectContaining({
        jobId: "response-metrics-mailbox-1-conversation-9",
        attempts: 5,
        removeOnComplete: true,
      }),
    );
  });

  it("deduplicates Gmail thread repairs by mailbox and thread while retaining jobs briefly", async () => {
    const queue = { add: vi.fn().mockResolvedValue({ id: "repair-1" }) };
    const input = {
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      gmailThreadId: "thread-1",
    };

    await enqueueGmailThreadRepair(input, queue as never);
    await enqueueGmailThreadRepair(input, queue as never);

    expect(queue.add).toHaveBeenNthCalledWith(
      1,
      "repair-gmail-thread",
      input,
      expect.objectContaining({
        jobId: "gmail-thread-repair-mailbox-1-thread-1",
        attempts: 5,
        backoff: { type: "fixed", delay: 30_000 },
        removeOnComplete: expect.objectContaining({ age: expect.any(Number) }),
        removeOnFail: expect.objectContaining({ age: expect.any(Number) }),
      }),
    );
    expect(queue.add).toHaveBeenCalledTimes(2);
    expect(queue.add.mock.calls[1]?.[2]?.jobId).toBe("gmail-thread-repair-mailbox-1-thread-1");
  });

  it("uses one repeat dispatcher every minute", async () => {
    const queue = { add: vi.fn() };
    await scheduleMailboxSyncDispatcher(queue as never);
    expect(queue.add).toHaveBeenCalledWith(
      "dispatch-active-mailboxes",
      {},
      expect.objectContaining({
        jobId: MAILBOX_SYNC_SCHEDULER_JOB_ID,
        repeat: { every: MAILBOX_SYNC_POLL_INTERVAL_MS },
      }),
    );
  });

  it("drains stale attachment scans in bounded repair batches", async () => {
    const enqueueRepair = vi.fn().mockResolvedValue(undefined);
    const findStaleConversations = vi.fn().mockResolvedValue([
      {
        mailboxId: "mailbox-1",
        conversationId: "conversation-1",
        gmailThreadId: "thread-1",
      },
      {
        mailboxId: "mailbox-2",
        conversationId: "conversation-2",
        gmailThreadId: "thread-2",
      },
    ]);

    const result = await dispatchStaleGmailAttachmentRepairs({
      findStaleConversations,
      enqueueRepair,
    });

    expect(findStaleConversations).toHaveBeenCalledWith({ scanVersion: 1, take: 100 });
    expect(enqueueRepair).toHaveBeenNthCalledWith(1, {
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      gmailThreadId: "thread-1",
    });
    expect(enqueueRepair).toHaveBeenNthCalledWith(2, {
      mailboxId: "mailbox-2",
      conversationId: "conversation-2",
      gmailThreadId: "thread-2",
    });
    expect(result).toEqual({ enqueued: 2 });
  });
});
