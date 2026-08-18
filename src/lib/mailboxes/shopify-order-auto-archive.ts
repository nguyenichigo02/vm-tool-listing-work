import { prisma } from "@/lib/db";
import { createArchiveOperation } from "./labels";

export type ShopifyOrderSubjectMatch = {
  orderReference: string;
};

export type ShopifyOrderArchiveTrigger =
  | "SHOPIFY_ORDER_SUBJECT"
  | "SHOPIFY_ORDER_BACKFILL";

export interface ShopifyOrderArchiveDeps {
  findConversations(input: {
    mailboxId: string;
    gmailThreadIds: string[];
  }): Promise<Array<{
    id: string;
    gmailThreadId: string;
    lastActivityAt: Date | null;
  }>>;
  createArchive(input: {
    mailboxId: string;
    conversationId: string;
    actorUserId: null;
    gmailThreadId: string;
    lastActivityAt: Date | null;
    trigger: ShopifyOrderArchiveTrigger;
  }): Promise<unknown>;
}

const prismaShopifyOrderArchiveDeps: ShopifyOrderArchiveDeps = {
  findConversations: ({ mailboxId, gmailThreadIds }) =>
    prisma.mailboxConversation.findMany({
      where: {
        mailboxId,
        gmailThreadId: { in: gmailThreadIds },
      },
      select: {
        id: true,
        gmailThreadId: true,
        lastActivityAt: true,
      },
    }),
  createArchive: createArchiveOperation,
};

export async function enqueueShopifyOrderArchiveOperations(
  input: {
    mailboxId: string;
    gmailThreadIds: Iterable<string>;
    trigger: ShopifyOrderArchiveTrigger;
  },
  deps: ShopifyOrderArchiveDeps = prismaShopifyOrderArchiveDeps,
): Promise<{ requested: number; queued: number; missing: number }> {
  const gmailThreadIds = [...new Set(input.gmailThreadIds)].filter(Boolean);
  if (gmailThreadIds.length === 0) return { requested: 0, queued: 0, missing: 0 };

  const conversations = await deps.findConversations({
    mailboxId: input.mailboxId,
    gmailThreadIds,
  });
  for (const conversation of conversations) {
    await deps.createArchive({
      mailboxId: input.mailboxId,
      conversationId: conversation.id,
      actorUserId: null,
      gmailThreadId: conversation.gmailThreadId,
      lastActivityAt: conversation.lastActivityAt,
      trigger: input.trigger,
    });
  }
  return {
    requested: gmailThreadIds.length,
    queued: conversations.length,
    missing: gmailThreadIds.length - conversations.length,
  };
}

export function matchShopifyOrderSubject(
  subject: string | null | undefined,
  shopifyStoreName: string | null | undefined,
): ShopifyOrderSubjectMatch | null {
  const canonicalName = shopifyStoreName?.normalize("NFKC").trim();
  const normalizedSubject = subject?.normalize("NFKC");
  if (!canonicalName || !normalizedSubject) return null;

  const prefix = `[${canonicalName}] Order #`;
  if (!normalizedSubject.startsWith(prefix)) return null;

  const remainder = normalizedSubject.slice(prefix.length);
  const orderReference = /^([^\s]+)(?:\s|$)/.exec(remainder)?.[1];
  return orderReference ? { orderReference } : null;
}

export function shopifyOrderThreadIds(
  messages: ReadonlyArray<{ gmailThreadId: string; subject?: string | null }>,
  shopifyStoreName: string | null | undefined,
): Set<string> {
  return new Set(
    messages
      .filter((message) => matchShopifyOrderSubject(message.subject, shopifyStoreName))
      .map((message) => message.gmailThreadId)
      .filter(Boolean),
  );
}

export function shopifyOrderAutoArchiveEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED !== "true";
}
