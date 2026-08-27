import { describe, expect, it, vi } from "vitest";
import {
  acquireMailboxImapLock,
  MailboxImapRetryableError,
} from "./imap-lock";

describe("mailbox IMAP lock", () => {
  it("returns a fencing token and verifies ownership before release", async () => {
    const redis = {
      eval: vi.fn()
        .mockResolvedValueOnce(7)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1),
    };

    const lease = await acquireMailboxImapLock("mailbox-1", {
      redis,
      ttlMs: 10_000,
      heartbeatMs: 30_000,
    });

    expect(lease.fencingToken).toBe(7);
    await expect(lease.assertOwned()).resolves.toBeUndefined();
    await expect(lease.release()).resolves.toBeUndefined();
    expect(redis.eval).toHaveBeenCalledTimes(3);
  });

  it("rejects when another process owns the mailbox lock", async () => {
    const redis = { eval: vi.fn().mockResolvedValueOnce(false) };

    await expect(acquireMailboxImapLock("mailbox-1", { redis })).rejects.toMatchObject({
      message: "gmail_imap_lock_busy",
      retryAfterMs: 5_000,
    });
  });

  it("rejects with the shared cooldown delay before trying to take the lock", async () => {
    const redis = { eval: vi.fn().mockResolvedValueOnce("cooldown:120000") };

    const error = await acquireMailboxImapLock("mailbox-1", { redis }).catch((value) => value);

    expect(error).toBeInstanceOf(MailboxImapRetryableError);
    expect(error).toMatchObject({
      message: "gmail_imap_cooldown",
      retryAfterMs: 120_000,
    });
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("PTTL"),
      3,
      "gmail-imap:v1:mailbox-1",
      "gmail-imap:v1:mailbox-1:fence",
      "gmail-imap:v1:mailbox-1:cooldown",
      expect.any(String),
      expect.any(Number),
    );
  });
});
