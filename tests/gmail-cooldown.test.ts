import { describe, expect, it, vi } from "vitest";
import {
  GMAIL_IMAP_COOLDOWN_MAX_MS,
  gmailCooldownDelayMs,
  markGmailImapCooldown,
  recordedGmailImapCooldown,
  recordGmailImapCooldown,
} from "../src/lib/mailboxes/gmail-cooldown";

describe("shared Gmail IMAP cooldown", () => {
  it("uses bounded exponential delays for repeated account limits", () => {
    expect(gmailCooldownDelayMs(1)).toBe(60_000);
    expect(gmailCooldownDelayMs(2)).toBe(120_000);
    expect(gmailCooldownDelayMs(20)).toBe(GMAIL_IMAP_COOLDOWN_MAX_MS);
  });

  it("records a mailbox-wide cooldown in Redis", async () => {
    const redis = { eval: vi.fn().mockResolvedValue(120_000) };

    await expect(recordGmailImapCooldown("mailbox-1", { redis })).resolves.toBe(120_000);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("PEXPIRE"),
      2,
      "gmail-imap:v1:mailbox-1:cooldown-attempts",
      "gmail-imap:v1:mailbox-1:cooldown",
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
    );
  });

  it("does not escalate the same transport error twice in one worker pass", () => {
    const error = new Error("Unexpected close");

    markGmailImapCooldown(error, 120_000);

    expect(recordedGmailImapCooldown(error)).toBe(120_000);
  });
});
