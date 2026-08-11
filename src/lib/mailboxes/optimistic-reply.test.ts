import { describe, expect, it } from "vitest";
import {
  mergeOptimisticReplies,
  parsePendingReplySnapshot,
  removePersistedOptimisticReplies,
  resolveReplyTrackingLoss,
  serializePendingReplySnapshot,
  updateOptimisticReplyStatus,
  updatePendingReplySnapshotStatus,
} from "./optimistic-reply";

const baseThread = {
  id: "gmail-inbound-1",
  conversationId: "gmail:conversation-1",
  createdAt: "2026-08-11T10:00:00.000Z",
};

const pendingReply = {
  id: "optimistic-reply-1",
  conversationId: "gmail:conversation-1",
  createdAt: "2026-08-11T10:01:00.000Z",
  optimistic: true,
  optimisticStatus: "QUEUED" as const,
};

describe("optimistic mailbox replies", () => {
  it("appends a pending reply in chronological order without mutating fetched threads", () => {
    const result = mergeOptimisticReplies([baseThread], [pendingReply]);

    expect(result.map((thread) => thread.id)).toEqual(["gmail-inbound-1", "optimistic-reply-1"]);
    expect(result[0]).toEqual(baseThread);
  });

  it("updates only the matching optimistic reply status", () => {
    const result = updateOptimisticReplyStatus(
      [pendingReply, { ...pendingReply, id: "optimistic-reply-2" }],
      "optimistic-reply-1",
      "FAILED",
      "SMTP rejected the message",
    );

    expect(result[0]).toMatchObject({
      id: "optimistic-reply-1",
      optimisticStatus: "FAILED",
      optimisticError: "SMTP rejected the message",
    });
    expect(result[1]).toMatchObject({ id: "optimistic-reply-2", optimisticStatus: "QUEUED" });
  });

  it("represents Gmail confirmation as a distinct verifying state", () => {
    const result = updateOptimisticReplyStatus([pendingReply], "optimistic-reply-1", "VERIFYING");

    expect(result[0]).toMatchObject({
      id: "optimistic-reply-1",
      optimisticStatus: "VERIFYING",
    });
  });

  it("keeps delivery SENT while storing an independent confirmation warning", () => {
    const result = updateOptimisticReplyStatus(
      [pendingReply],
      "optimistic-reply-1",
      "SENT",
      "Gmail accepted the email but verification failed. Check Sent.",
      "UNKNOWN",
    );

    expect(result[0]).toMatchObject({
      optimisticStatus: "SENT",
      optimisticError: "Gmail accepted the email but verification failed. Check Sent.",
      confirmationStatus: "UNKNOWN",
    });
  });

  it("round-trips a pending reply snapshot for refresh recovery", () => {
    const snapshot = {
      job: {
        jobId: "reply-job-1",
        conversationId: "gmail:conversation-1",
        storeId: "store-1",
        mailboxId: "mailbox-1",
        startedAt: 1_750_000_000_000,
        optimisticThreadId: "optimistic-reply-1",
      },
      reply: pendingReply,
    };

    expect(parsePendingReplySnapshot(serializePendingReplySnapshot(snapshot))).toEqual(snapshot);
  });

  it("persists SMTP acceptance so refresh recovery does not lock the composer again", () => {
    const snapshot = {
      job: {
        jobId: "reply-job-1",
        conversationId: "gmail:conversation-1",
        storeId: "store-1",
        mailboxId: "mailbox-1",
        startedAt: 1_750_000_000_000,
        optimisticThreadId: "optimistic-reply-1",
      },
      reply: pendingReply,
    };

    expect(updatePendingReplySnapshotStatus(snapshot, "SENT", undefined, "PENDING")).toMatchObject({
      job: { smtpAccepted: true },
      reply: {
        optimisticStatus: "SENT",
        confirmationStatus: "PENDING",
      },
    });
  });

  it("never downgrades SMTP-accepted delivery when confirmation tracking expires", () => {
    expect(resolveReplyTrackingLoss(true)).toEqual({
      status: "SENT",
      error: "Gmail accepted the email but verification failed. Check Sent.",
      confirmationStatus: "UNKNOWN",
    });
  });

  it("rejects malformed pending reply snapshots", () => {
    expect(parsePendingReplySnapshot('{"job":{}}' as string)).toBeNull();
  });

  it("removes an optimistic reply after the persisted Gmail message appears", () => {
    const result = removePersistedOptimisticReplies(
      [{ ...pendingReply, gmailMessageId: "gmail-message-1" }],
      [
        {
          id: "gmail-gmail-message-1",
          conversationId: "gmail:conversation-1",
          createdAt: pendingReply.createdAt,
        },
      ],
    );

    expect(result).toEqual([]);
  });
});
