import { createGmailAdapter } from "./gmail-client";
import { runGmailImapOperation } from "./gmail-imap-operation";

export type GmailThreadAction = "MARK_READ" | "MARK_UNREAD" | "REPORT_SPAM" | "MOVE_TO_TRASH";

export async function runGmailThreadAction(input: {
  mailboxId: string;
  email: string;
  appPassword: string;
  gmailThreadId: string;
  action: GmailThreadAction;
}): Promise<void> {
  const gmail = createGmailAdapter({ email: input.email, appPassword: input.appPassword });
  await runGmailImapOperation(
    input.mailboxId,
    async () => {
      switch (input.action) {
        case "MARK_READ":
          await gmail.markThreadRead(input.gmailThreadId);
          return;
        case "MARK_UNREAD":
          await gmail.markThreadUnread(input.gmailThreadId);
          return;
        case "REPORT_SPAM":
          await gmail.reportThreadSpam(input.gmailThreadId);
          return;
        case "MOVE_TO_TRASH":
          await gmail.moveThreadToTrash(input.gmailThreadId);
      }
    },
    {
      onLost: () => {
        void gmail.closeActiveConnection();
      },
    },
  );
}
