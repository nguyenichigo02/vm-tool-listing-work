import { describe, expect, it, vi } from "vitest";
import { acquireMailboxImapLock } from "./imap-lock";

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

    await expect(acquireMailboxImapLock("mailbox-1", { redis })).rejects.toThrow("gmail_imap_lock_busy");
  });
});
