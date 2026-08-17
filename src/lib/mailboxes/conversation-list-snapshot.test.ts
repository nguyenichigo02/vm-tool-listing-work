import { describe, expect, it } from "vitest";
import { normalizeMailboxConversationListRow } from "./conversation-list-snapshot";

function row(overrides: Record<string, unknown> = {}) {
  const timestamp = new Date("2026-08-17T08:00:00.000Z");
  return normalizeMailboxConversationListRow({
    id: "conversation-1",
    mailboxId: "mailbox-1",
    rtTicketId: null,
    subject: "Customer question",
    status: "active",
    isUnread: true,
    articleCount: 1,
    senderName: "Customer",
    senderEmail: "customer@example.com",
    latestMessagePreview: "Hello",
    lastActivityAt: timestamp,
    lastCustomerMessageAt: timestamp,
    rtCreatedAt: null,
    rtLastUpdatedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    labels: [],
    responseMetric: {
      responseStartedAt: timestamp,
      latestAdminReplyAt: null,
      responseDurationMs: null,
      currentCycle: null,
    },
    ...overrides,
  });
}

describe("conversation list response metric visibility", () => {
  it("hides response metrics for automated delivery and notification mail", () => {
    const normalized = row({
      subject: "Delivery Status Notification (Failure)",
      senderEmail: "mailer-daemon@googlemail.com",
    });

    expect(normalized.responseMetric).toBeNull();
  });

  it("keeps a pending response metric for a real customer with no reply", () => {
    const normalized = row();

    expect(normalized.responseMetric).toMatchObject({
      state: "PENDING",
      latestAdminReplyAt: null,
      responseDurationMs: null,
    });
  });
});
