import { prisma } from "@/lib/db";
import { getDecryptedAppPassword } from "./credentials";
import {
  fetchGmailThreadMessages,
  type GmailThreadFetchAdapter,
  persistFetchedGmailThreadBodies,
} from "./gmail-thread-fetch";
import { acquireMailboxImapLock } from "./imap-lock";
import type { GmailThreadRepairJobPayload } from "./queue";

type RepairMailbox = { id: string; email: string };

export type GmailThreadRepairResult =
  | { status: "REPAIRED"; messageCount: number }
  | { status: "SKIPPED"; reason: "mailbox_not_found"; messageCount: 0 };

export type GmailThreadRepairDependencies = {
  findMailbox?: (mailboxId: string) => Promise<RepairMailbox | null>;
  getAppPassword?: typeof getDecryptedAppPassword;
  acquireLock?: typeof acquireMailboxImapLock;
  fetchThreadMessages?: typeof fetchGmailThreadMessages;
  persistBodies?: typeof persistFetchedGmailThreadBodies;
};

async function findMailbox(mailboxId: string): Promise<RepairMailbox | null> {
  return prisma.mailbox.findFirst({
    where: { id: mailboxId, isActive: true },
    select: { id: true, email: true },
  });
}

export async function repairGmailThread(
  input: GmailThreadRepairJobPayload,
  dependencies: GmailThreadRepairDependencies = {},
): Promise<GmailThreadRepairResult> {
  const find = dependencies.findMailbox ?? findMailbox;
  const getPassword = dependencies.getAppPassword ?? getDecryptedAppPassword;
  const acquireLock = dependencies.acquireLock ?? acquireMailboxImapLock;
  const fetchThread = dependencies.fetchThreadMessages ?? fetchGmailThreadMessages;
  const persistBodies = dependencies.persistBodies ?? persistFetchedGmailThreadBodies;

  const mailbox = await find(input.mailboxId);
  if (!mailbox) {
    return { status: "SKIPPED", reason: "mailbox_not_found", messageCount: 0 };
  }

  const appPassword = await getPassword(mailbox.id);
  let gmailAdapter: GmailThreadFetchAdapter | undefined;
  const imapLease = await acquireLock(mailbox.id, {
    onLost: () => {
      void gmailAdapter?.closeActiveConnection();
    },
  });

  try {
    await imapLease.assertOwned();
    const result = await fetchThread(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        appPassword,
        gmailThreadId: input.gmailThreadId,
      },
      {
        onAdapterReady: (adapter) => {
          gmailAdapter = adapter;
        },
      },
    );
    await imapLease.assertOwned();
    await persistBodies({
      mailboxId: mailbox.id,
      conversationId: input.conversationId,
      gmailThreadId: input.gmailThreadId,
      messages: result.messages,
    });
    return { status: "REPAIRED", messageCount: result.messages.length };
  } finally {
    await imapLease.release();
  }
}
