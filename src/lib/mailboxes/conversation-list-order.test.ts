import { describe, expect, it } from "vitest";
import { conversationListOrderBy } from "./conversation-list-order";

describe("conversationListOrderBy", () => {
  it.each([undefined, "INBOX", "USER", "IMPORTANT", "STARRED"] as const)(
    "uses inbound customer activity for %s",
    (labelType) => {
      expect(conversationListOrderBy(labelType)).toEqual([
        { lastCustomerMessageAt: { sort: "desc", nulls: "last" } },
        { createdAt: "desc" },
        { id: "desc" },
      ]);
    },
  );

  it("keeps Sent ordered by full activity", () => {
    expect(conversationListOrderBy("SENT")).toEqual([
      { lastActivityAt: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "desc" },
    ]);
  });
});
