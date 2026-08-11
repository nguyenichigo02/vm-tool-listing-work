import { describe, expect, it } from "vitest";
import { shouldRefreshConversationCustomer } from "./customer-identity";

describe("mailbox conversation customer identity", () => {
  it("never replaces the customer with an outbound mailbox sender", () => {
    expect(shouldRefreshConversationCustomer({
      mailboxEmail: "support@example.test",
      messageFromEmail: "support@example.test",
      messageIsOutbound: true,
      messageAt: new Date("2026-08-11T10:00:00.000Z"),
      lastCustomerMessageAt: new Date("2026-08-10T10:00:00.000Z"),
    })).toBe(false);
  });

  it("uses the newest inbound customer identity but rejects older inbound messages", () => {
    expect(shouldRefreshConversationCustomer({
      mailboxEmail: "support@example.test",
      messageFromEmail: "new-customer@example.test",
      messageIsOutbound: false,
      messageAt: new Date("2026-08-11T10:00:00.000Z"),
      lastCustomerMessageAt: new Date("2026-08-10T10:00:00.000Z"),
    })).toBe(true);

    expect(shouldRefreshConversationCustomer({
      mailboxEmail: "support@example.test",
      messageFromEmail: "old-customer@example.test",
      messageIsOutbound: false,
      messageAt: new Date("2026-08-09T10:00:00.000Z"),
      lastCustomerMessageAt: new Date("2026-08-10T10:00:00.000Z"),
    })).toBe(false);
  });
});
