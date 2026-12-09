import { prisma } from "@/lib/db";
import { getDecryptedAppPassword } from "./credentials";
import { createGmailAdapter } from "./gmail-client";
import { runGmailImapOperation } from "./gmail-imap-operation";

export type GmailThreadAction =
  | "MARK_READ"
  | "MARK_UNREAD"
  | "REPORT_SPAM"
  | "MOVE_TO_TRASH"
  | "STAR"
  | "UNSTAR"
  | "UNARCHIVE";

export type GmailThreadActionJobInput = {
  mailboxId: string;
  conversationId: string;
  gmailThreadId: string;
  action: GmailThreadAction;
};

type GmailThreadActionJobDependencies = {
  findMailbox: (mailboxId: string) => Promise<{
    id: string;
    email: string;
    isActive: boolean;
  } | null>;
  getAppPassword: (mailboxId: string) => Promise<string>;
  runAction: typeof runGmailThreadAction;
};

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
          return;
        case "STAR":
          await gmail.starThread(input.gmailThreadId);
          return;
        case "UNSTAR":
          await gmail.unstarThread(input.gmailThreadId);
          return;
        case "UNARCHIVE":
          await gmail.unarchiveThread(input.gmailThreadId);
          return;
      }
    },
    {
      onLost: () => {
        void gmail.closeActiveConnection();
      },
    },
  );
}

const gmailThreadActionJobDependencies: GmailThreadActionJobDependencies = {
  findMailbox: (mailboxId) =>
    prisma.mailbox.findUnique({
      where: { id: mailboxId },
      select: { id: true, email: true, isActive: true },
    }),
  getAppPassword: getDecryptedAppPassword,
  runAction: runGmailThreadAction,
};

export async function processGmailThreadActionJob(
  input: GmailThreadActionJobInput,
  dependencies: GmailThreadActionJobDependencies = gmailThreadActionJobDependencies,
) {
  const mailbox = await dependencies.findMailbox(input.mailboxId);
  if (!mailbox) throw new Error("mailbox_not_found");
  if (!mailbox.isActive) throw new Error("mailbox_disabled");
  const appPassword = await dependencies.getAppPassword(mailbox.id);
  await dependencies.runAction({
    mailboxId: mailbox.id,
    email: mailbox.email,
    appPassword,
    gmailThreadId: input.gmailThreadId,
    action: input.action,
  });
  return input;
}
