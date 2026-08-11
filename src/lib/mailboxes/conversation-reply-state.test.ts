import { describe, expect, it } from "vitest";
import { deriveConversationReplyState } from "./conversation-reply-state";

describe("deriveConversationReplyState", () => {
  const customerAt = new Date("2026-08-11T01:00:00.000Z");
  const repliedAt = new Date("2026-08-11T01:05:00.000Z");

  it("returns REPLIED when the latest admin reply covers the latest customer message", () => {
    expect(deriveConversationReplyState({ lastCustomerMessageAt: customerAt, latestAdminReplyAt: repliedAt }))
      .toEqual({ kind: "REPLIED", repliedAt });
  });

  it("clears REPLIED after a newer customer message", () => {
    expect(deriveConversationReplyState({ lastCustomerMessageAt: repliedAt, latestAdminReplyAt: customerAt }))
      .toBeNull();
  });

  it("accepts equal timestamps and rejects missing timestamps", () => {
    expect(deriveConversationReplyState({ lastCustomerMessageAt: customerAt, latestAdminReplyAt: customerAt }))
      .toEqual({ kind: "REPLIED", repliedAt: customerAt });
    expect(deriveConversationReplyState({ lastCustomerMessageAt: null, latestAdminReplyAt: repliedAt }))
      .toBeNull();
    expect(deriveConversationReplyState({ lastCustomerMessageAt: customerAt, latestAdminReplyAt: null }))
      .toBeNull();
  });
});
