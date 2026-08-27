import { describe, expect, it, vi } from "vitest";

const { markThreadRead, runImapOperation } = vi.hoisted(() => ({
  markThreadRead: vi.fn().mockResolvedValue(undefined),
  runImapOperation: vi.fn(async (_mailboxId, operation) => operation()),
}));

vi.mock("./gmail-client", () => ({
  createGmailAdapter: vi.fn().mockReturnValue({
    markThreadRead,
    closeActiveConnection: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock("./gmail-imap-operation", () => ({ runGmailImapOperation: runImapOperation }));

import { runGmailThreadAction } from "./gmail-thread-action";

describe("runGmailThreadAction", () => {
  it("executes mailbox actions inside the shared IMAP operation", async () => {
    await runGmailThreadAction({
      mailboxId: "mailbox-1",
      email: "support@example.com",
      appPassword: "app-pass",
      gmailThreadId: "thread-1",
      action: "MARK_READ",
    });

    expect(runImapOperation).toHaveBeenCalledWith(
      "mailbox-1",
      expect.any(Function),
      expect.objectContaining({ onLost: expect.any(Function) }),
    );
    expect(markThreadRead).toHaveBeenCalledWith("thread-1");
  });
});
