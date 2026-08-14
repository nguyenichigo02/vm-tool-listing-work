import { describe, expect, it } from "vitest";
import { formatThreadParticipants } from "./thread-participants";

describe("formatThreadParticipants", () => {
  it("puts me first when the latest thread activity is the admin reply", () => {
    expect(formatThreadParticipants({
      contactName: "Trần",
      messageCount: 2,
      latestAdminReplyAt: "2026-08-12T10:00:00.000Z",
      updatedAt: "2026-08-12T10:00:00.000Z",
    })).toBe("me, Trần");
  });

  it("puts the contact first when a customer message follows the admin reply", () => {
    expect(formatThreadParticipants({
      contactName: "Trần",
      messageCount: 18,
      latestAdminReplyAt: "2026-08-10T10:00:00.000Z",
      updatedAt: "2026-08-12T10:00:00.000Z",
    })).toBe("Trần, me");
  });

  it("keeps a single-message thread to the contact identity", () => {
    expect(formatThreadParticipants({
      contactName: "Trần",
      messageCount: 1,
      latestAdminReplyAt: "2026-08-12T10:00:00.000Z",
      updatedAt: "2026-08-12T10:00:00.000Z",
    })).toBe("Trần");
  });
});
