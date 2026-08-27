import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchThreadMessages, runImapOperation } = vi.hoisted(() => ({
  fetchThreadMessages: vi.fn().mockResolvedValue({ messages: [] }),
  runImapOperation: vi.fn(),
}));

vi.mock("./gmail-client", () => ({
  createGmailAdapter: vi.fn().mockReturnValue({
    fetchThreadMessages,
    closeActiveConnection: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock("./gmail-imap-operation", () => ({ runGmailImapOperation: runImapOperation }));

import { fetchGmailThreadMessages } from "./gmail-thread-fetch";

describe("fetchGmailThreadMessages IMAP coordination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchThreadMessages.mockResolvedValue({ messages: [] });
    runImapOperation.mockImplementation(async (_mailboxId, operation) => operation());
  });

  it("does not open Gmail while the shared mailbox cooldown blocks the operation", async () => {
    const cooldown = new Error("gmail_imap_cooldown");
    runImapOperation.mockRejectedValueOnce(cooldown);

    await expect(
      fetchGmailThreadMessages({
        mailboxId: "mailbox-cooldown",
        email: "support@example.com",
        appPassword: "app-pass",
        gmailThreadId: "thread-1",
      }),
    ).rejects.toBe(cooldown);

    expect(fetchThreadMessages).not.toHaveBeenCalled();
  });
});
