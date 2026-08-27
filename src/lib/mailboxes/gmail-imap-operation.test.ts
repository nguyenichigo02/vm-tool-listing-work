import { describe, expect, it, vi } from "vitest";
import { runGmailImapOperation } from "./gmail-imap-operation";

describe("runGmailImapOperation", () => {
  it("holds one mailbox lease around the Gmail operation", async () => {
    const lease = {
      fencingToken: 1,
      assertOwned: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    };
    const acquireLock = vi.fn().mockResolvedValue(lease);
    const operation = vi.fn().mockResolvedValue("done");

    await expect(runGmailImapOperation("mailbox-1", operation, { acquireLock })).resolves.toBe(
      "done",
    );

    expect(lease.assertOwned).toHaveBeenCalledTimes(2);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("records a shared cooldown before propagating a Gmail account limit", async () => {
    const lease = {
      fencingToken: 1,
      assertOwned: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    };
    const rateLimit = Object.assign(new Error("Unexpected close"), {
      code: "ClosedAfterConnectTLS",
    });
    const recordCooldown = vi.fn().mockResolvedValue(120_000);

    await expect(
      runGmailImapOperation(
        "mailbox-1",
        async () => {
          throw rateLimit;
        },
        {
          acquireLock: vi.fn().mockResolvedValue(lease),
          recordCooldown,
        },
      ),
    ).rejects.toBe(rateLimit);

    expect(recordCooldown).toHaveBeenCalledWith("mailbox-1");
    expect(rateLimit).toMatchObject({ gmailImapCooldownDelayMs: 120_000 });
    expect(lease.release).toHaveBeenCalledTimes(1);
  });
});
