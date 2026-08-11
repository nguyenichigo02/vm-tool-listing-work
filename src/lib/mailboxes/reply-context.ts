import { parseEmailIdentity } from "@/lib/mailboxes/identity";
import type { NormalizedThread } from "@/lib/rt/types";

export interface ReplyMessageLink {
  rfcMessageId: string | null;
  createdAt: Date | string;
}

export interface GmailReplyContext {
  to: string;
  subject: string;
  latestExternalMessageId: string;
  references: string[];
}

export interface CachedGmailReplyContextInput {
  mailboxEmail: string;
  customerEmail?: string | null;
  subject?: string | null;
  inboundMessageLinks: ReplyMessageLink[];
}

export interface LiveGmailReplyMessage {
  fromEmail?: string;
  subject?: string;
  rfcMessageId: string | null;
  internalDate: Date;
}

function normalizedAddress(value?: string | null): string {
  return parseEmailIdentity(value).email.toLowerCase();
}

function createdAtMs(value: Date | string): number {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function uniqueMessageIds(messageIds: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const messageId of messageIds) {
    const trimmed = messageId.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

export function buildCachedGmailReplyContext(
  input: CachedGmailReplyContextInput,
): GmailReplyContext | null {
  const mailboxEmail = normalizedAddress(input.mailboxEmail);
  const to = normalizedAddress(input.customerEmail);
  if (!to || to === mailboxEmail) return null;

  const inboundMessageIds = uniqueMessageIds(
    [...input.inboundMessageLinks]
      .sort((left, right) => createdAtMs(left.createdAt) - createdAtMs(right.createdAt))
      .map((link) => link.rfcMessageId ?? ""),
  );
  const latestExternalMessageId = inboundMessageIds.at(-1);
  if (!latestExternalMessageId) return null;

  return {
    to,
    subject: input.subject?.trim() || "(no subject)",
    latestExternalMessageId,
    references: inboundMessageIds.slice(0, -1),
  };
}

export async function resolveGmailOnlyReplyContext(input: CachedGmailReplyContextInput & {
  loadLiveMessages: () => Promise<LiveGmailReplyMessage[]>;
}): Promise<GmailReplyContext | null> {
  const cached = buildCachedGmailReplyContext(input);
  if (cached) return cached;

  const mailboxEmail = normalizedAddress(input.mailboxEmail);
  const inboundMessages = (await input.loadLiveMessages())
    .filter((message) => normalizedAddress(message.fromEmail) !== mailboxEmail && message.rfcMessageId)
    .sort((left, right) => left.internalDate.getTime() - right.internalDate.getTime());
  const latestInbound = inboundMessages.at(-1);
  if (!latestInbound?.fromEmail || !latestInbound.rfcMessageId) return null;

  return {
    to: normalizedAddress(latestInbound.fromEmail),
    subject: latestInbound.subject?.trim() || input.subject?.trim() || "(no subject)",
    latestExternalMessageId: latestInbound.rfcMessageId,
    references: uniqueMessageIds(
      inboundMessages
        .slice(0, -1)
        .map((message) => message.rfcMessageId ?? ""),
    ),
  };
}

export function buildGmailReplyContext(input: {
  mailboxEmail: string;
  ticketId: number;
  threads: NormalizedThread[];
  inboundMessageLinks: ReplyMessageLink[];
  fallbackCustomerEmail?: string | null;
  fallbackSubject?: string | null;
}): GmailReplyContext | null {
  const mailboxEmail = input.mailboxEmail.trim().toLowerCase();
  const orderedThreads = [...input.threads].sort((left, right) => {
    const leftTime = Date.parse(left.createdAt);
    const rightTime = Date.parse(right.createdAt);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return leftTime - rightTime;
    }
    return left.id - right.id;
  });
  const customerThread = [...orderedThreads].reverse().find((thread) => {
    if (thread.internal) return false;
    const from = normalizedAddress(thread.from);
    return Boolean(from) && from !== mailboxEmail;
  });
  return buildCachedGmailReplyContext({
    mailboxEmail,
    customerEmail: customerThread?.from || input.fallbackCustomerEmail,
    subject: customerThread?.subject || input.fallbackSubject?.trim() || `Ticket #${input.ticketId}`,
    inboundMessageLinks: input.inboundMessageLinks,
  });
}
