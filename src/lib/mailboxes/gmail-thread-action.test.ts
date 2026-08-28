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

import * as gmailThreadActions from "./gmail-thread-action";

const { runGmailThreadAction } = gmailThreadActions;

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

  it("resolves mailbox credentials only when a queued action is processed", async () => {
    const processGmailThreadActionJob = (
      gmailThreadActions as {
        processGmailThreadActionJob?: (
          input: {
            mailboxId: string;
            conversationId: string;
            gmailThreadId: string;
            action: "MARK_READ";
          },
          dependencies: {
            findMailbox: (mailboxId: string) => Promise<{
              id: string;
              email: string;
              isActive: boolean;
            } | null>;
            getAppPassword: (mailboxId: string) => Promise<string>;
            runAction: typeof runGmailThreadAction;
          },
        ) => Promise<unknown>;
      }
    ).processGmailThreadActionJob;
    expect(processGmailThreadActionJob).toBeTypeOf("function");
    if (!processGmailThreadActionJob) return;

    const findMailbox = vi.fn().mockResolvedValue({
      id: "mailbox-1",
      email: "support@example.com",
      isActive: true,
    });
    const getAppPassword = vi.fn().mockResolvedValue("app-pass");
    const runAction = vi.fn().mockResolvedValue(undefined);
    const input = {
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      gmailThreadId: "thread-1",
      action: "MARK_READ" as const,
    };

    await expect(
      processGmailThreadActionJob(input, {
        findMailbox,
        getAppPassword,
        runAction,
      }),
    ).resolves.toEqual(input);
    expect(findMailbox).toHaveBeenCalledWith("mailbox-1");
    expect(getAppPassword).toHaveBeenCalledWith("mailbox-1");
    expect(runAction).toHaveBeenCalledWith({
      mailboxId: "mailbox-1",
      email: "support@example.com",
      appPassword: "app-pass",
      gmailThreadId: "thread-1",
      action: "MARK_READ",
    });
  });
});
