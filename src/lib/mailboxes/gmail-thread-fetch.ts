import { prisma } from "@/lib/db";
import { createGmailAdapter } from "./gmail-client";
import { runGmailImapOperation } from "./gmail-imap-operation";
import type { GmailMessageMetadata } from "./types";

export type GmailThreadFetchResult = { messages: GmailMessageMetadata[] };

export type GmailThreadFetchAdapter = Pick<
  ReturnType<typeof createGmailAdapter>,
  "closeActiveConnection"
>;

export type GmailThreadFetchOptions = {
  timeoutMs?: number;
  timeoutMessage?: string;
  onAdapterReady?: (adapter: GmailThreadFetchAdapter) => void;
};

export type GmailThreadFetchInput = {
  mailboxId: string;
  email: string;
  appPassword: string;
  gmailThreadId: string;
};

const inFlightGmailThreadFetches = new Map<string, Promise<GmailThreadFetchResult>>();

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  onTimeout?: () => void | Promise<void>,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => {
          void Promise.resolve()
            .then(() => onTimeout?.())
            .catch(() => undefined);
          reject(new Error(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function fetchGmailThreadMessages(
  input: GmailThreadFetchInput,
  options: GmailThreadFetchOptions = {},
): Promise<GmailThreadFetchResult> {
  const key = `${input.mailboxId}:${input.gmailThreadId}`;
  const existing = inFlightGmailThreadFetches.get(key);
  if (existing) return existing;

  let gmailAdapter: ReturnType<typeof createGmailAdapter> | undefined;
  const fetchPromise = runGmailImapOperation(
    input.mailboxId,
    async () => {
      gmailAdapter = createGmailAdapter({
        email: input.email,
        appPassword: input.appPassword,
      });
      options.onAdapterReady?.(gmailAdapter);
      const operation = gmailAdapter.fetchThreadMessages(input.gmailThreadId);
      return options.timeoutMs == null
        ? operation
        : withTimeout(
            operation,
            options.timeoutMs,
            options.timeoutMessage ?? "Gmail thread fetch timed out",
            () => gmailAdapter?.closeActiveConnection(),
          );
    },
    {
      onLost: () => {
        void gmailAdapter?.closeActiveConnection();
      },
    },
  );
  inFlightGmailThreadFetches.set(key, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inFlightGmailThreadFetches.get(key) === fetchPromise) {
      inFlightGmailThreadFetches.delete(key);
    }
  }
}

export async function persistFetchedGmailThreadBodies(input: {
  mailboxId: string;
  conversationId: string;
  gmailThreadId: string;
  messages: GmailMessageMetadata[];
}): Promise<void> {
  const messageIds = input.messages.map((message) => message.gmailMessageId);
  if (messageIds.length === 0) return;

  const links = await prisma.gmailMessageLink.findMany({
    where: {
      mailboxId: input.mailboxId,
      conversationId: input.conversationId,
      gmailThreadId: input.gmailThreadId,
      gmailMessageId: { in: messageIds },
    },
    select: { id: true, gmailMessageId: true },
  });
  const linkIdByMessageId = new Map(links.map((link) => [link.gmailMessageId, link.id]));
  const updates = input.messages.flatMap((message) => {
    const id = linkIdByMessageId.get(message.gmailMessageId);
    return id
      ? [
          prisma.gmailMessageLink.update({
            where: { id },
            data: {
              fromName: message.fromName ?? null,
              fromEmail: message.fromEmail ?? null,
              toName: message.toName ?? null,
              toEmail: message.toEmail ?? null,
              body: message.body ?? null,
              contentType: message.contentType ?? null,
            },
          }),
        ]
      : [];
  });
  if (updates.length > 0) await prisma.$transaction(updates);
}
