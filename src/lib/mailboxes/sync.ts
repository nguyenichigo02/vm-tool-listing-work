import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
import { prisma } from "@/lib/db";
import { findMailgateIdentity, getTicket, setTicketGmailLabels } from "@/lib/rt/client";
import { provisionMailbox } from "@/lib/rt/provisioning";
import { getDecryptedAppPassword } from "./credentials";
import { isAutomatedInboundMessage, shouldRefreshConversationCustomer } from "./customer-identity";
import { htmlToReadableText, isHtmlEmail } from "./email-body-renderer";
import { createGmailAdapter } from "./gmail-client";
import { recordGmailImapCooldown } from "./gmail-cooldown";
import { GMAIL_RATE_LIMIT_ERROR_CODE, gmailErrorDetails, isGmailRateLimitError } from "./gmail-errors";
import { persistInboundGmailAttachments, type GmailAttachmentPersistenceSummary } from "./gmail-inbound-attachments";
import { parseEmailIdentity } from "./identity";
import {
  acquireMailboxImapLock,
  isMailboxImapRetryableError,
  type MailboxImapLease,
} from "./imap-lock";
import { enqueueGmailLabelOperation, enqueueMailboxBackfill } from "./queue";
import { mailboxResponseMetrics } from "./response-metrics";
import { writeRuntimeMailboxConfig } from "./runtime-config";
import {
  enqueueShopifyOrderArchiveOperations,
  shopifyOrderAutoArchiveEnabled,
  shopifyOrderThreadIds,
} from "./shopify-order-auto-archive";
import type { GmailLabelDescriptor, GmailMessageMetadata } from "./types";

const execFileAsync = promisify(execFile);
const DEFAULT_RUNTIME_DIR = process.env.MAILBOX_RUNTIME_DIR ?? "/run/mockupai-mailboxes";
const GETMAIL_TIMEOUT_MS = Number(process.env.MAILBOX_GETMAIL_TIMEOUT_MS ?? 600_000);
const MAILBOX_PERSIST_TRANSACTION_TIMEOUT_MS = Number(process.env.MAILBOX_PERSIST_TRANSACTION_TIMEOUT_MS ?? 60_000);
const MAILBOX_SYNC_LEASE_MS = Number(process.env.MAILBOX_SYNC_LEASE_MS ?? 90_000);
const MAILBOX_BACKFILL_CHUNK_SIZE = Number(process.env.MAILBOX_BACKFILL_CHUNK_SIZE ?? 20);
const RECENT_ORPHAN_BACKFILL_LIMIT = Number(process.env.MAILBOX_RECENT_ORPHAN_BACKFILL_LIMIT ?? 0);
const ORPHAN_BACKFILL_FETCH_BATCH_SIZE = Number(process.env.MAILBOX_ORPHAN_BACKFILL_FETCH_BATCH_SIZE ?? 100);

function safeGetmailDiagnostic(value: unknown): string | undefined {
  if (typeof value !== "string" && !Buffer.isBuffer(value)) return undefined;
  const normalized = String(value)
    .replace(/(password(?:eval)?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return normalized ? normalized.slice(0, 1_000) : undefined;
}

export async function runGetmailCommand(
  configPath: string,
  execute: typeof execFileAsync = execFileAsync,
): Promise<void> {
  try {
    await execute(
      "getmail",
      [`--getmaildir=${dirname(configPath)}`, `--rcfile=${basename(configPath)}`],
      {
        timeout: GETMAIL_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: { ...process.env, GETMAIL_VERBOSE: "0" },
      },
    );
  } catch (error) {
    const candidate = error as {
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
      stderr?: unknown;
      message?: unknown;
    } | null;
    const timedOut = candidate?.killed === true;
    const missingBinary = candidate?.code === "ENOENT";
    const failure = new Error(
      missingBinary
        ? "getmail_not_found"
        : timedOut
          ? "getmail_timeout"
          : "getmail_delivery_failed",
    ) as Error & { code?: string; reason?: string; signal?: string };
    const code =
      typeof candidate?.code === "string" || typeof candidate?.code === "number"
        ? String(candidate.code)
        : undefined;
    const signal = typeof candidate?.signal === "string" ? candidate.signal : undefined;
    const reason =
      safeGetmailDiagnostic(candidate?.stderr) ?? safeGetmailDiagnostic(candidate?.message);
    if (code) failure.code = code;
    if (signal) failure.signal = signal;
    if (reason) failure.reason = reason;
    throw failure;
  }
}

export interface MailboxBackfillCursor {
  mailboxId: string;
  folder?: "INBOX" | "SENT";
  lastCommittedUid?: string;
}

export interface MailboxSyncDeps {
  findMailbox(mailboxId: string): Promise<SyncMailboxRecord | null>;
  getAppPassword(mailboxId: string): Promise<string>;
  scanInbox(input: {
    email: string;
    appPassword: string;
    initialSyncAfter: Date;
    lastCommittedUid: bigint;
    limit?: number | null;
    oldestFirst?: boolean;
  }): Promise<{ uidValidity: bigint; messages: GmailMessageMetadata[]; recentInboxUids?: bigint[] }>;
  findMissingInboxUids?(input: { mailboxId: string; uids: bigint[] }): Promise<bigint[]>;
  fetchInboxByUids?(input: {
    email: string;
    appPassword: string;
    uids: bigint[];
  }): Promise<{ uidValidity: bigint; messages: GmailMessageMetadata[] }>;
  scanSent?(input: {
    email: string;
    appPassword: string;
    initialSyncAfter: Date;
    lastCommittedUid?: bigint;
    limit?: number | null;
    oldestFirst?: boolean;
  }): Promise<{ uidValidity: bigint; messages: GmailMessageMetadata[] }>;
  loadSkippedSenders?(mailboxId: string): Promise<Set<string>>;
  moveInboxMessagesToSpam?(input: {
    email: string;
    appPassword: string;
    uids: number[];
  }): Promise<void>;
  discoverLabels(input: { email: string; appPassword: string }): Promise<GmailLabelDescriptor[]>;
  persistLabelCatalog(mailboxId: string, labels: GmailLabelDescriptor[]): Promise<void>;
  reconcileInboxState(input: {
    mailbox: SyncMailboxRecord;
    messages: GmailMessageMetadata[];
    suppressInboxThreadIds?: ReadonlySet<string>;
  }): Promise<void>;
  persist(input: {
    mailbox: SyncMailboxRecord;
    uidValidity: bigint;
    messages: GmailMessageMetadata[];
    suppressInboxThreadIds?: ReadonlySet<string>;
  }): Promise<{
    imported: number;
    inherited: number;
    lastCommittedUid: bigint;
    responseMetricInputs: Array<{
      tenantId: string;
      storeId: string;
      mailboxId: string;
      conversationId: string;
      customerMessageLinkId: string;
      messageAt: Date;
    }>;
    adminReplyMetricInputs: Array<{
      conversationId: string;
      adminReplyMessageLinkId: string;
      actorUserId: string | null;
      repliedAt: Date;
    }>;
  }>;
  persistAttachments?(input: {
    tenantId: string;
    mailboxId: string;
    messages: GmailMessageMetadata[];
  }): Promise<GmailAttachmentPersistenceSummary>;
  recordCustomerMessage(input: {
    tenantId: string;
    storeId: string;
    mailboxId: string;
    conversationId: string;
    customerMessageLinkId?: string | null;
    messageAt: Date;
  }): Promise<unknown>;
  recordAdminReply(input: {
    conversationId: string;
    adminReplyMessageLinkId?: string | null;
    actorUserId: string | null;
    repliedAt: Date;
  }): Promise<unknown>;
  provisionMailbox(mailboxId: string): Promise<
    { status: "ACTIVE"; queueId: number } | { status: "DEGRADED"; errorCode: string }
  >;
  enqueueBackfill?(mailboxId: string): Promise<unknown>;
  materializeConfig(input: {
    mailbox: SyncMailboxRecord;
    lastCommittedUid: bigint;
  }): Promise<string>;
  runGetmail(configPath: string): Promise<void>;
  acquireLease(mailboxId: string, owner: string, expiresAt: Date): Promise<boolean>;
  releaseLease(mailboxId: string, owner: string): Promise<void>;
  acquireImapLock?(mailboxId: string): Promise<MailboxImapLease | null>;
  markError(mailboxId: string, code: string, degraded: boolean): Promise<void>;
  autoArchiveEnabled?(): boolean;
  enqueueShopifyOrderArchives?(input: {
    mailboxId: string;
    gmailThreadIds: Iterable<string>;
    trigger: "SHOPIFY_ORDER_SUBJECT";
  }): Promise<{ requested: number; queued: number; missing: number }>;
}

export interface SyncMailboxRecord {
  id: string;
  tenantId: string;
  storeId: string;
  email: string;
  initialSyncAfter: Date;
  rtQueueId: number | null;
  isActive: boolean;
  shopifyStoreName: string | null;
  shopifyConnected?: boolean;
  syncCursor: { lastCommittedUid: bigint; uidValidity: bigint | null } | null;
}

export interface SyncMailboxResult {
  mailboxId: string;
  skipped: boolean;
  imported: number;
  inherited: number;
  lastCommittedUid: bigint;
  backfillNext?: MailboxBackfillCursor;
  backfillDone?: boolean;
}

function normalizeObservedLabel(name: string): string {
  return name
    .replace(/^\\/, "")
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase("en-US");
}

export function observedGmailLabelNames(
  message: GmailMessageMetadata,
  options: { suppressInbox?: boolean } = {},
): string[] {
  const sourceLabels = message.sourceFolder === "INBOX" ? ["inbox"] : [];
  const observed = [...new Set([...sourceLabels, ...message.labels.map(normalizeObservedLabel)])];
  return options.suppressInbox ? observed.filter((name) => name !== "inbox") : observed;
}

function isUnreadInboxMessage(message: GmailMessageMetadata): boolean {
  return !message.flags.includes("\\Seen") && !isOutboundGmailMessage(message);
}

function isOutboundGmailMessage(message: GmailMessageMetadata): boolean {
  return message.labels.map(normalizeObservedLabel).includes("sent");
}

function summarizeMessagePreview(message: Pick<GmailMessageMetadata, "body" | "contentType">): string | null {
  const body = message.body?.trim();
  if (!body) return null;
  const text = (isHtmlEmail(message.contentType, body) ? htmlToReadableText(body) : body)
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > 180 ? `${text.slice(0, 180)}...` : text;
}

function normalizedSenderEmail(message: GmailMessageMetadata): string {
  return message.fromEmail?.trim().toLowerCase() ?? "";
}

function maxMessageUid(messages: GmailMessageMetadata[]): bigint {
  return messages.reduce((max, message) => message.uid > max ? message.uid : max, BigInt(0));
}

function shopifyOrderAutoArchiveThreadIds(
  deps: MailboxSyncDeps,
  mailbox: SyncMailboxRecord,
  messages: GmailMessageMetadata[],
): Set<string> {
  if (!(deps.autoArchiveEnabled?.() ?? true)) return new Set<string>();
  if (mailbox.shopifyConnected && !mailbox.shopifyStoreName) {
    console.error(JSON.stringify({
      component: "MailboxSync",
      event: "shopify_order_auto_archive_skipped",
      mailboxId: mailbox.id,
      storeId: mailbox.storeId,
      reason: "shopify_store_name_missing",
    }));
    return new Set<string>();
  }
  return mailbox.shopifyStoreName
    ? shopifyOrderThreadIds(messages, mailbox.shopifyStoreName)
    : new Set<string>();
}

async function enqueueShopifyOrderArchives(
  deps: MailboxSyncDeps,
  input: {
    mailboxId: string;
    gmailThreadIds: ReadonlySet<string>;
  },
) {
  if (input.gmailThreadIds.size === 0) return;
  if (!deps.enqueueShopifyOrderArchives) {
    throw new Error("shopify_order_auto_archive_unavailable");
  }
  const result = await deps.enqueueShopifyOrderArchives({
    mailboxId: input.mailboxId,
    gmailThreadIds: input.gmailThreadIds,
    trigger: "SHOPIFY_ORDER_SUBJECT",
  });
  console.log(
    `[MailboxSync] shopify_order_auto_archive mailboxId=${input.mailboxId} matchedThreads=${result.requested} queued=${result.queued} missing=${result.missing}`,
  );
}

async function recordResponseMetrics(
  deps: MailboxSyncDeps,
  input: {
    mailboxId: string;
    responseMetricInputs: Awaited<ReturnType<MailboxSyncDeps["persist"]>>["responseMetricInputs"];
    adminReplyMetricInputs: Awaited<ReturnType<MailboxSyncDeps["persist"]>>["adminReplyMetricInputs"];
  },
) {
  const events = [
    ...input.responseMetricInputs.map((metric) => ({
      kind: "CUSTOMER" as const,
      at: metric.messageAt,
      sourceId: metric.customerMessageLinkId,
      metric,
    })),
    ...input.adminReplyMetricInputs.map((metric) => ({
      kind: "ADMIN" as const,
      at: metric.repliedAt,
      sourceId: metric.adminReplyMessageLinkId,
      metric,
    })),
  ].sort((left, right) => {
    const byTime = left.at.getTime() - right.at.getTime();
    if (byTime !== 0) return byTime;
    if (left.kind !== right.kind) return left.kind === "CUSTOMER" ? -1 : 1;
    return left.sourceId.localeCompare(right.sourceId);
  });

  for (const event of events) {
    if (event.kind === "CUSTOMER") {
      await deps.recordCustomerMessage(event.metric);
    } else {
      await deps.recordAdminReply(event.metric);
    }
  }
}

function ticketSenderIdentity(ticket: Awaited<ReturnType<typeof getTicket>>) {
  if (!ticket.ok || !ticket.data) return { name: "", email: "" };
  const requestor = Array.isArray(ticket.data.Requestor) ? ticket.data.Requestor[0] : ticket.data.Requestor;
  const raw = requestor?.EmailAddress
    ? `${requestor.Name || requestor.EmailAddress} <${requestor.EmailAddress}>`
    : requestor?.Name || requestor?.id;
  return parseEmailIdentity(raw);
}

export async function backfillRecentOrphanLinks(mailbox: SyncMailboxRecord, appPassword?: string) {
  if (!mailbox.rtQueueId || RECENT_ORPHAN_BACKFILL_LIMIT <= 0) return;
  const startedAt = Date.now();
  const links = await prisma.gmailMessageLink.findMany({
    where: {
      mailboxId: mailbox.id,
      OR: [
        { conversationId: null },
        { conversation: { is: { rtTicketId: null } } },
      ],
      rfcMessageId: { not: null },
      direction: "INBOUND",
    },
    orderBy: [{ gmailInternalDate: "desc" }, { imapUid: "desc" }],
    take: RECENT_ORPHAN_BACKFILL_LIMIT,
    select: {
      id: true,
      gmailThreadId: true,
      rfcMessageId: true,
      imapUid: true,
      gmailInternalDate: true,
      conversationId: true,
    },
  });
  console.log(
    `[MailboxSync] orphan_backfill_start mailboxId=${mailbox.id} queueId=${mailbox.rtQueueId} links=${links.length} limit=${RECENT_ORPHAN_BACKFILL_LIMIT}`,
  );
  if (links.length === 0) return;

  const gmailMessageByUid = new Map<string, GmailMessageMetadata>();
  if (appPassword) {
    const gmail = createGmailAdapter({ email: mailbox.email, appPassword });
    for (let index = 0; index < links.length; index += ORPHAN_BACKFILL_FETCH_BATCH_SIZE) {
      const batch = links.slice(index, index + ORPHAN_BACKFILL_FETCH_BATCH_SIZE);
      const gmailMessages = await gmail.fetchInboxByUids(batch.map((link) => link.imapUid));
      for (const message of gmailMessages.messages) {
        gmailMessageByUid.set(message.uid.toString(), message);
      }
    }
  }

  let checked = 0;
  let found = 0;
  let missing = 0;
  let updated = 0;
  for (const link of links) {
    if (!link.rfcMessageId) continue;
    checked += 1;
    const identity = await findMailgateIdentity({
      messageId: link.rfcMessageId,
      queueId: mailbox.rtQueueId,
    });
    if (!identity) {
      missing += 1;
      continue;
    }
    found += 1;
    const ticket = await getTicket(identity.ticketId);
    const sender = ticketSenderIdentity(ticket);
    const gmailMessage = gmailMessageByUid.get(link.imapUid.toString());
    const gmailUnread = gmailMessage ? isUnreadInboxMessage(gmailMessage) : undefined;
    const senderName = gmailMessage?.fromName ?? sender.name;
    const senderEmail = gmailMessage?.fromEmail ?? sender.email;
    await prisma.$transaction(async (tx) => {
      const inboxLabel = await tx.gmailLabel.findFirst({
        where: { mailboxId: mailbox.id, type: "INBOX", state: "ACTIVE" },
        select: { id: true },
      });
      const existingByThread = await tx.mailboxConversation.findUnique({
        where: {
          mailboxId_gmailThreadId: {
            mailboxId: mailbox.id,
            gmailThreadId: link.gmailThreadId,
          },
        },
      });
      const existingByTicket = await tx.mailboxConversation.findUnique({
        where: {
          mailboxId_rtTicketId: {
            mailboxId: mailbox.id,
            rtTicketId: identity.ticketId,
          },
        },
      });
      const conversationPatch = {
        gmailThreadId: link.gmailThreadId,
        subject: ticket.ok ? ticket.data?.Subject ?? undefined : undefined,
        senderName: senderName || undefined,
        senderEmail: senderEmail || undefined,
            ...(gmailUnread == null ? {} : { isUnread: gmailUnread }),
            rtLastUpdatedAt: link.gmailInternalDate,
            lastActivityAt: link.gmailInternalDate,
            lastCustomerMessageAt: link.gmailInternalDate,
      };
      const conversation = existingByThread
        ? await tx.mailboxConversation.update({
            where: { id: existingByThread.id },
            data: {
              rtTicketId: existingByThread.rtTicketId ?? identity.ticketId,
              ...conversationPatch,
            },
          })
        : existingByTicket
          ? await tx.mailboxConversation.update({
              where: { id: existingByTicket.id },
              data: conversationPatch,
            })
          : await tx.mailboxConversation.create({
              data: {
                mailboxId: mailbox.id,
                rtTicketId: identity.ticketId,
                gmailThreadId: link.gmailThreadId,
                subject: conversationPatch.subject ?? null,
                senderName: senderName || null,
                senderEmail: senderEmail || null,
                    ...(gmailUnread == null ? {} : { isUnread: gmailUnread }),
                    articleCount: 1,
                    rtLastUpdatedAt: link.gmailInternalDate,
                    lastActivityAt: link.gmailInternalDate,
                    lastCustomerMessageAt: link.gmailInternalDate,
              },
            });
      if (inboxLabel) {
        await tx.conversationLabel.upsert({
          where: {
            conversationId_labelId: {
              conversationId: conversation.id,
              labelId: inboxLabel.id,
            },
          },
          create: { conversationId: conversation.id, labelId: inboxLabel.id },
          update: { confirmedAt: new Date() },
        });
      }
      await tx.gmailMessageLink.update({
        where: { id: link.id },
        data: {
          conversationId: conversation.id,
          rtTicketId: identity.ticketId,
          rtTransactionId: identity.transactionId,
        },
      });
    });
    updated += 1;
  }
  console.log(
    `[MailboxSync] orphan_backfill_done mailboxId=${mailbox.id} checked=${checked}/${links.length} found=${found} missing=${missing} updated=${updated} gmailFetched=${gmailMessageByUid.size} elapsedMs=${Date.now() - startedAt}`,
  );
}

export async function syncMailbox(
  mailboxId: string,
  deps: MailboxSyncDeps = prismaMailboxSyncDeps,
): Promise<SyncMailboxResult> {
  const startedAt = Date.now();
  let mailbox = await deps.findMailbox(mailboxId);
  if (!mailbox || !mailbox.isActive) {
    console.log(
      `[MailboxSync] skip mailboxId=${mailboxId} reason=${mailbox ? "inactive" : "missing"}`,
    );
    return { mailboxId, skipped: true, imported: 0, inherited: 0, lastCommittedUid: BigInt(0) };
  }
  const activeMailboxId = mailbox.id;
  console.log(
    `[MailboxSync] start mailboxId=${mailbox.id} storeId=${mailbox.storeId} rtQueueId=${mailbox.rtQueueId ?? "none"} lastCommittedUid=${mailbox.syncCursor?.lastCommittedUid ?? BigInt(0)}`,
  );

  const leaseOwner = randomUUID();
  const acquired = await deps.acquireLease(
    mailbox.id,
    leaseOwner,
    new Date(Date.now() + MAILBOX_SYNC_LEASE_MS),
  );
  if (!acquired) {
    console.log(`[MailboxSync] skip mailboxId=${mailbox.id} reason=lease_active`);
    return {
      mailboxId,
      skipped: true,
      imported: 0,
      inherited: 0,
      lastCommittedUid: mailbox.syncCursor?.lastCommittedUid ?? BigInt(0),
    };
  }

  let imapLease: MailboxImapLease | null = null;
  const acquireImapLease = async () => {
    if (!deps.acquireImapLock) return true;
    imapLease = await deps.acquireImapLock(activeMailboxId);
    return Boolean(imapLease);
  };
  const assertImapOwnership = async () => imapLease?.assertOwned();
  const releaseImapLease = async () => {
    const lease = imapLease;
    imapLease = null;
    await lease?.release().catch((error) => {
      console.warn(
        `[MailboxSync] imap_lock_release_failed mailboxId=${mailboxId} message=${gmailErrorDetails(error).message}`,
      );
    });
  };
  try {
    if (!mailbox.rtQueueId) {
      console.log(
        `[MailboxSync] optional_rt_provision mailboxId=${mailbox.id} email=${mailbox.email} reason=missing_rt_queue`,
      );
      try {
        const provisioned = await deps.provisionMailbox(mailbox.id);
        if (provisioned.status === "ACTIVE") {
          await deps.enqueueBackfill?.(mailbox.id);
          const refreshed = await deps.findMailbox(mailbox.id);
          if (refreshed && refreshed.isActive) {
            mailbox = refreshed;
          }
        } else {
          console.warn(
            `[MailboxSync] rt_provision_skipped mailboxId=${mailbox.id} errorCode=${provisioned.errorCode} continuing_gmail_only=true`,
          );
        }
      } catch (error) {
        console.warn(
          `[MailboxSync] rt_provision_skipped mailboxId=${mailbox.id} message=${gmailErrorDetails(error).message} continuing_gmail_only=true`,
        );
      }
    }

    const skippedSenders = deps.loadSkippedSenders
      ? await deps.loadSkippedSenders(mailbox.id)
      : new Set<string>();
    if (!(await acquireImapLease())) {
      console.log(`[MailboxSync] skip mailboxId=${mailbox.id} reason=imap_lock_active`);
      return {
        mailboxId: mailbox.id,
        skipped: true,
        imported: 0,
        inherited: 0,
        lastCommittedUid: mailbox.syncCursor?.lastCommittedUid ?? BigInt(0),
      };
    }
    const appPassword = await deps.getAppPassword(mailbox.id);
    const discoveredLabels = await deps.discoverLabels({ email: mailbox.email, appPassword });
    console.log(
      `[MailboxSync] labels_discovered mailboxId=${mailbox.id} count=${discoveredLabels.length}`,
    );
    await backfillRecentOrphanLinks(mailbox, appPassword);
    let effectiveLastCommittedUid = mailbox.syncCursor?.lastCommittedUid ?? BigInt(0);
    let scan = await deps.scanInbox({
      email: mailbox.email,
      appPassword,
      initialSyncAfter: mailbox.initialSyncAfter,
      lastCommittedUid: effectiveLastCommittedUid,
    });
    console.log(
      `[MailboxSync] inbox_scanned mailboxId=${mailbox.id} messages=${scan.messages.length} uidValidity=${scan.uidValidity} lastCommittedUid=${effectiveLastCommittedUid}`,
    );
    if (
      mailbox.syncCursor?.uidValidity &&
      mailbox.syncCursor.uidValidity !== scan.uidValidity &&
      mailbox.syncCursor.lastCommittedUid > BigInt(0)
    ) {
      effectiveLastCommittedUid = BigInt(0);
      scan = await deps.scanInbox({
        email: mailbox.email,
        appPassword,
        initialSyncAfter: mailbox.initialSyncAfter,
        lastCommittedUid: effectiveLastCommittedUid,
      });
      console.log(
        `[MailboxSync] inbox_rescanned mailboxId=${mailbox.id} reason=uid_validity_changed messages=${scan.messages.length} uidValidity=${scan.uidValidity}`,
      );
    }
    if (
      scan.recentInboxUids &&
      scan.recentInboxUids.length > 0 &&
      effectiveLastCommittedUid > BigInt(0) &&
      deps.findMissingInboxUids &&
      deps.fetchInboxByUids
    ) {
      const candidateUids = scan.recentInboxUids.filter((uid) => uid <= effectiveLastCommittedUid);
      if (candidateUids.length > 0) {
        try {
          const missingUids = await deps.findMissingInboxUids({
            mailboxId: mailbox.id,
            uids: candidateUids,
          });
          if (missingUids.length > 0) {
            const toFetch = missingUids.slice(-20);
            const healed = await deps.fetchInboxByUids({
              email: mailbox.email,
              appPassword,
              uids: toFetch,
            });
            if (healed.messages.length > 0) {
              const seenIds = new Set(scan.messages.map((message) => message.gmailMessageId));
              const merged = [...scan.messages];
              for (const message of healed.messages) {
                if (!seenIds.has(message.gmailMessageId)) {
                  seenIds.add(message.gmailMessageId);
                  merged.push(message);
                }
              }
              merged.sort((left, right) => Number(left.uid - right.uid));
              scan = { ...scan, messages: merged };
            }
            console.log(
              `[MailboxSync] inbox_gap_healed mailboxId=${mailbox.id} missing=${missingUids.length} fetched=${healed.messages.length}`,
            );
          }
        } catch (error) {
          console.warn(
            `[MailboxSync] inbox_gap_heal_failed mailboxId=${mailbox.id} message=${gmailErrorDetails(error).message}`,
          );
        }
      }
    }
    let sentScan: { uidValidity: bigint; messages: GmailMessageMetadata[] } = {
      uidValidity: scan.uidValidity,
      messages: [],
    };
    if (deps.scanSent) {
      try {
        sentScan = await deps.scanSent({
          email: mailbox.email,
          appPassword,
          initialSyncAfter: mailbox.initialSyncAfter,
        });
      } catch (error) {
        // ponytail: Sent scan is best-effort; never drop already-scanned Inbox messages because Gmail closed this connection.
        console.warn(
          `[MailboxSync] sent_scan_failed mailboxId=${mailbox.id} message=${gmailErrorDetails(error).message}`,
        );
      }
    }
    console.log(
      `[MailboxSync] sent_scanned mailboxId=${mailbox.id} messages=${sentScan.messages.length}`,
    );
    if (skippedSenders.size > 0) {
      const skippedMessages = scan.messages.filter((message) =>
        skippedSenders.has(normalizedSenderEmail(message)),
      );
      if (skippedMessages.length > 0) {
        if (!deps.moveInboxMessagesToSpam) throw new Error("gmail_spam_move_unavailable");
        await deps.moveInboxMessagesToSpam({
          email: mailbox.email,
          appPassword,
          uids: skippedMessages.map((message) => Number(message.uid)),
        });
        console.log(
          `[MailboxSync] skipped_senders_moved mailboxId=${mailbox.id} count=${skippedMessages.length}`,
        );
        scan = {
          ...scan,
          messages: scan.messages.filter((message) => !skippedMessages.includes(message)),
        };
        if (scan.messages.length === 0) {
          effectiveLastCommittedUid = maxMessageUid(skippedMessages);
        }
      }
    }
    await assertImapOwnership();
    await releaseImapLease();
    await deps.persistLabelCatalog(mailbox.id, discoveredLabels);
    const suppressInboxThreadIds = shopifyOrderAutoArchiveThreadIds(deps, mailbox, scan.messages);
    const mailboxAtEffectiveCursor: SyncMailboxRecord = {
      ...mailbox,
      syncCursor:
        mailbox.syncCursor || effectiveLastCommittedUid > BigInt(0)
          ? {
              uidValidity: mailbox.syncCursor?.uidValidity ?? null,
              lastCommittedUid: effectiveLastCommittedUid,
            }
          : null,
    };
    const indexed = await deps.persist({
      mailbox: mailboxAtEffectiveCursor,
      uidValidity: scan.uidValidity,
      messages: [...scan.messages, ...sentScan.messages],
      suppressInboxThreadIds,
    });
    await deps.persistAttachments?.({
      tenantId: mailbox.tenantId,
      mailboxId: mailbox.id,
      messages: [...scan.messages, ...sentScan.messages],
    });
    console.log(
      `[MailboxSync] persisted mailboxId=${mailbox.id} imported=${indexed.imported} inherited=${indexed.inherited} lastCommittedUid=${indexed.lastCommittedUid}`,
    );
    await recordResponseMetrics(deps, { mailboxId: mailbox.id, ...indexed });
    await deps.reconcileInboxState({
      mailbox: mailboxAtEffectiveCursor,
      messages: scan.messages,
      suppressInboxThreadIds,
    });
    await enqueueShopifyOrderArchives(deps, {
      mailboxId: mailbox.id,
      gmailThreadIds: suppressInboxThreadIds,
    });
    const hasNewMessages = scan.messages.some((message) => message.uid > effectiveLastCommittedUid);
    if (!hasNewMessages) {
      console.log(
        `[MailboxSync] done mailboxId=${mailbox.id} reason=no_new_messages elapsedMs=${Date.now() - startedAt}`,
      );
      return { mailboxId, skipped: false, ...indexed };
    }

    const configPath = await deps.materializeConfig({
      mailbox,
      lastCommittedUid: effectiveLastCommittedUid,
    });
    if (!(await acquireImapLease())) {
      throw new Error("gmail_imap_lock_busy");
    }
    await assertImapOwnership();
    console.log(
      `[MailboxSync] getmail_start mailboxId=${mailbox.id} config=${basename(configPath)}`,
    );
    await deps.runGetmail(configPath);
    console.log(`[MailboxSync] getmail_done mailboxId=${mailbox.id}`);
    await assertImapOwnership();
    await releaseImapLease();
    const reconciled = await deps.persist({
      mailbox: mailboxAtEffectiveCursor,
      uidValidity: scan.uidValidity,
      messages: [...scan.messages, ...sentScan.messages],
      suppressInboxThreadIds,
    });
    await deps.persistAttachments?.({
      tenantId: mailbox.tenantId,
      mailboxId: mailbox.id,
      messages: [...scan.messages, ...sentScan.messages],
    });
    await recordResponseMetrics(deps, { mailboxId: mailbox.id, ...reconciled });
    await deps.reconcileInboxState({
      mailbox: mailboxAtEffectiveCursor,
      messages: scan.messages,
      suppressInboxThreadIds,
    });
    console.log(
      `[MailboxSync] done mailboxId=${mailbox.id} reason=getmail_completed imported=${indexed.imported} inherited=${indexed.inherited} lastCommittedUid=${reconciled.lastCommittedUid} elapsedMs=${Date.now() - startedAt}`,
    );
    return {
      mailboxId,
      skipped: false,
      imported: indexed.imported,
      inherited: indexed.inherited,
      lastCommittedUid: reconciled.lastCommittedUid,
    };
  } catch (error) {
    if (isMailboxImapRetryableError(error)) {
      console.log(
        `[MailboxSync] deferred mailboxId=${mailboxId} reason=${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    const code = safeSyncErrorCode(error);
    const details = gmailErrorDetails(error);
    console.log(
      `[MailboxSync] failed mailboxId=${mailboxId} code=${code} errorCode=${details.code ?? ""} reason=${details.reason ?? ""} message=${details.message} elapsedMs=${Date.now() - startedAt}`,
    );
    await deps.markError(mailboxId, code, isPermanentSyncError(code));
    if (isGmailRateLimitError(error)) {
      try {
        await recordGmailImapCooldown(mailboxId);
      } catch (cooldownError) {
        console.warn(
          `[MailboxSync] cooldown_record_failed mailboxId=${mailboxId} message=${gmailErrorDetails(cooldownError).message}`,
        );
      }
    }
    if (code === GMAIL_RATE_LIMIT_ERROR_CODE) {
      return {
        mailboxId,
        skipped: true,
        imported: 0,
        inherited: 0,
        lastCommittedUid: mailbox?.syncCursor?.lastCommittedUid ?? BigInt(0),
      };
    }
    throw error;
  } finally {
    await releaseImapLease();
    if (mailbox) await deps.releaseLease(mailbox.id, leaseOwner).catch(() => undefined);
  }
}

export async function backfillMailbox(
  input: string | MailboxBackfillCursor,
  deps: MailboxSyncDeps = prismaMailboxSyncDeps,
): Promise<SyncMailboxResult> {
  const startedAt = Date.now();
  const mailboxId = typeof input === "string" ? input : input.mailboxId;
  const folder = typeof input === "string" ? "INBOX" : input.folder ?? "INBOX";
  const cursor = BigInt(typeof input === "string" ? "0" : input.lastCommittedUid ?? "0");
  const mailbox = await deps.findMailbox(mailboxId);
  if (!mailbox || !mailbox.isActive) {
    console.log(`[MailboxBackfill] skip mailboxId=${mailboxId} reason=${mailbox ? "inactive" : "missing"}`);
    return { mailboxId, skipped: true, imported: 0, inherited: 0, lastCommittedUid: BigInt(0) };
  }

  const leaseOwner = `backfill:${randomUUID()}`;
  const acquired = await deps.acquireLease(
    mailbox.id,
    leaseOwner,
    new Date(Date.now() + MAILBOX_SYNC_LEASE_MS),
  );
  if (!acquired) {
    console.log(`[MailboxBackfill] skip mailboxId=${mailbox.id} folder=${folder} cursor=${cursor} reason=lease_active`);
    throw new Error("mailbox_backfill_lease_active");
  }

  let imapLease: MailboxImapLease | null = null;
  try {
    if (deps.acquireImapLock) {
      imapLease = await deps.acquireImapLock(mailbox.id);
      if (!imapLease) {
        console.log(`[MailboxBackfill] skip mailboxId=${mailbox.id} reason=imap_lock_active`);
        return {
          mailboxId,
          skipped: true,
          imported: 0,
          inherited: 0,
          lastCommittedUid: mailbox.syncCursor?.lastCommittedUid ?? BigInt(0),
        };
      }
    }
    const assertImapOwnership = async () => imapLease?.assertOwned();
    const appPassword = await deps.getAppPassword(mailbox.id);
    if (folder === "INBOX" && cursor === BigInt(0)) {
      const discoveredLabels = await deps.discoverLabels({ email: mailbox.email, appPassword });
      await assertImapOwnership();
      await deps.persistLabelCatalog(mailbox.id, discoveredLabels);
    }

    if (folder === "SENT" && !deps.scanSent) {
      return {
        mailboxId,
        skipped: false,
        imported: 0,
        inherited: 0,
        lastCommittedUid: mailbox.syncCursor?.lastCommittedUid ?? BigInt(0),
        backfillDone: true,
      };
    }

    const scan = folder === "SENT" && deps.scanSent
      ? await deps.scanSent({
          email: mailbox.email,
          appPassword,
          initialSyncAfter: mailbox.initialSyncAfter,
          lastCommittedUid: cursor,
          limit: MAILBOX_BACKFILL_CHUNK_SIZE,
          oldestFirst: true,
        })
      : await deps.scanInbox({
        email: mailbox.email,
        appPassword,
        initialSyncAfter: mailbox.initialSyncAfter,
        lastCommittedUid: cursor,
        limit: MAILBOX_BACKFILL_CHUNK_SIZE,
        oldestFirst: true,
      });
    console.log(
      `[MailboxBackfill] scanned mailboxId=${mailbox.id} folder=${folder} cursor=${cursor} messages=${scan.messages.length}`,
    );
    const nextCursor = scan.messages.length > 0 ? maxMessageUid(scan.messages) : cursor;
    const suppressInboxThreadIds = folder === "INBOX"
      ? shopifyOrderAutoArchiveThreadIds(deps, mailbox, scan.messages)
      : new Set<string>();
    const mailboxAtEffectiveCursor: SyncMailboxRecord = {
      ...mailbox,
      syncCursor: mailbox.syncCursor || cursor > BigInt(0)
        ? { uidValidity: mailbox.syncCursor?.uidValidity ?? null, lastCommittedUid: cursor }
        : null,
    };
    await assertImapOwnership();
    const persisted = await deps.persist({
      mailbox: mailboxAtEffectiveCursor,
      uidValidity: scan.uidValidity,
      messages: scan.messages,
      suppressInboxThreadIds,
    });
    await deps.persistAttachments?.({
      tenantId: mailbox.tenantId,
      mailboxId: mailbox.id,
      messages: scan.messages,
    });
    await recordResponseMetrics(deps, { mailboxId: mailbox.id, ...persisted });
    if (folder === "INBOX") {
      await enqueueShopifyOrderArchives(deps, {
        mailboxId: mailbox.id,
        gmailThreadIds: suppressInboxThreadIds,
      });
    }
    await assertImapOwnership();
    if (folder === "INBOX") {
      await deps.reconcileInboxState({
        mailbox: mailboxAtEffectiveCursor,
        messages: scan.messages,
        suppressInboxThreadIds,
      });
    }
    const hasMore = scan.messages.length >= MAILBOX_BACKFILL_CHUNK_SIZE;
    const backfillNext = hasMore
      ? { mailboxId, folder, lastCommittedUid: nextCursor.toString() }
      : folder === "INBOX"
        ? { mailboxId, folder: "SENT" as const, lastCommittedUid: "0" }
        : undefined;
    console.log(
      `[MailboxBackfill] chunk_done mailboxId=${mailbox.id} folder=${folder} messages=${scan.messages.length} next=${backfillNext ? `${backfillNext.folder}:${backfillNext.lastCommittedUid}` : "done"} imported=${persisted.imported} inherited=${persisted.inherited} lastCommittedUid=${persisted.lastCommittedUid} elapsedMs=${Date.now() - startedAt}`,
    );
    return { mailboxId, skipped: false, ...persisted, backfillNext, backfillDone: !backfillNext };
  } catch (error) {
    if (isMailboxImapRetryableError(error)) {
      console.log(
        `[MailboxBackfill] deferred mailboxId=${mailboxId} folder=${folder} reason=${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
    const code = safeSyncErrorCode(error);
    const details = gmailErrorDetails(error);
    console.log(
      `[MailboxBackfill] failed mailboxId=${mailboxId} code=${code} errorCode=${details.code ?? ""} reason=${details.reason ?? ""} message=${details.message} elapsedMs=${Date.now() - startedAt}`,
    );
    await deps.markError(mailboxId, code, isPermanentSyncError(code));
    throw error;
  } finally {
    await imapLease?.release().catch(() => undefined);
    await deps.releaseLease(mailbox.id, leaseOwner).catch(() => undefined);
  }
}

function safeSyncErrorCode(error: unknown): string {
  if (isGmailRateLimitError(error)) return GMAIL_RATE_LIMIT_ERROR_CODE;
  if (error instanceof Error && error.message && /^[a-z0-9_:-]+$/i.test(error.message)) {
    return error.message.slice(0, 120);
  }
  return "mailbox_sync_failed";
}

function isPermanentSyncError(code: string): boolean {
  return [
    "gmail_auth_failed",
    "gmail_extension_missing",
    "getmail_not_found",
    "mailbox_secret_missing",
    "mailbox_secret_invalid",
    "invalid_mailbox_email",
    "invalid_sync_date",
  ].includes(code);
}

const activeMailboxGmailAdapters = new Map<string, ReturnType<typeof createGmailAdapter>>();
const mailboxIdByEmail = new Map<string, string>();

async function withRegisteredGmailAdapter<T>(
  mailboxId: string,
  credentials: { email: string; appPassword: string },
  operation: (adapter: ReturnType<typeof createGmailAdapter>) => Promise<T>,
): Promise<T> {
  const adapter = createGmailAdapter(credentials);
  activeMailboxGmailAdapters.set(mailboxId, adapter);
  try {
    return await operation(adapter);
  } finally {
    if (activeMailboxGmailAdapters.get(mailboxId) === adapter) {
      activeMailboxGmailAdapters.delete(mailboxId);
    }
  }
}

export const prismaMailboxSyncDeps: MailboxSyncDeps = {
  findMailbox: async (mailboxId) => {
    const row = await prisma.mailbox.findUnique({
      where: { id: mailboxId },
      select: {
        id: true,
        tenantId: true,
        storeId: true,
        email: true,
        initialSyncAfter: true,
        rtQueueId: true,
        isActive: true,
        store: { select: { shopifyShopId: true, shopifyStoreName: true } },
        syncCursor: { select: { lastCommittedUid: true, uidValidity: true } },
      },
    });
    if (!row) return null;
    mailboxIdByEmail.set(row.email.trim().toLowerCase(), row.id);
    const { store, ...mailbox } = row;
    return {
      ...mailbox,
      shopifyConnected: Boolean(store.shopifyShopId),
      shopifyStoreName: store.shopifyStoreName,
    };
  },

  getAppPassword: getDecryptedAppPassword,
  provisionMailbox: (mailboxId) => provisionMailbox(mailboxId),
  enqueueBackfill: (mailboxId) => enqueueMailboxBackfill(mailboxId),
  autoArchiveEnabled: () => shopifyOrderAutoArchiveEnabled(),
  enqueueShopifyOrderArchives: (input) => enqueueShopifyOrderArchiveOperations(input),
  recordCustomerMessage: mailboxResponseMetrics.recordCustomerMessage,
  recordAdminReply: mailboxResponseMetrics.recordAdminReply,
  persistAttachments: persistInboundGmailAttachments,

  acquireImapLock: async (mailboxId) => {
    return acquireMailboxImapLock(mailboxId, {
      onLost: () => { void activeMailboxGmailAdapters.get(mailboxId)?.closeActiveConnection(); },
    });
  },

  scanInbox: ({ email, appPassword, initialSyncAfter, lastCommittedUid, limit, oldestFirst }) =>
    withRegisteredGmailAdapter(
      mailboxIdByEmail.get(email.trim().toLowerCase()) ?? email.trim().toLowerCase(),
      { email, appPassword },
      (adapter) => adapter.scanInbox({ initialSyncAfter, lastCommittedUid, limit, oldestFirst }),
    ),

  findMissingInboxUids: async ({ mailboxId, uids }) => {
    if (uids.length === 0) return [];
    const existing = await prisma.gmailMessageLink.findMany({
      where: {
        mailboxId,
        imapUid: { in: uids },
        direction: "INBOUND",
      },
      select: { imapUid: true },
    });
    const existingSet = new Set(existing.map((row) => row.imapUid.toString()));
    return uids.filter((uid) => !existingSet.has(uid.toString()));
  },

  fetchInboxByUids: ({ email, appPassword, uids }) =>
    withRegisteredGmailAdapter(
      mailboxIdByEmail.get(email.trim().toLowerCase()) ?? email.trim().toLowerCase(),
      { email, appPassword },
      (adapter) => adapter.fetchInboxByUids(uids),
    ),

  scanSent: ({ email, appPassword, initialSyncAfter, lastCommittedUid, limit, oldestFirst }) =>
    withRegisteredGmailAdapter(
      mailboxIdByEmail.get(email.trim().toLowerCase()) ?? email.trim().toLowerCase(),
      { email, appPassword },
      (adapter) => adapter.scanSent({ initialSyncAfter, lastCommittedUid, limit, oldestFirst }),
    ),

  discoverLabels: ({ email, appPassword }) =>
    withRegisteredGmailAdapter(
      mailboxIdByEmail.get(email.trim().toLowerCase()) ?? email.trim().toLowerCase(),
      { email, appPassword },
      (adapter) => adapter.listVisibleLabels(),
    ),

  loadSkippedSenders: async (mailboxId) => {
    const rows = await prisma.mailboxSkippedSender.findMany({
      where: { mailboxId },
      select: { senderEmail: true },
    });
    return new Set(rows.map((row) => row.senderEmail));
  },

  moveInboxMessagesToSpam: ({ email, appPassword, uids }) =>
    withRegisteredGmailAdapter(
      mailboxIdByEmail.get(email.trim().toLowerCase()) ?? email.trim().toLowerCase(),
      { email, appPassword },
      (adapter) => adapter.moveInboxMessagesToSpam(uids),
    ),

  persistLabelCatalog: async (mailboxId, labels) => {
    const inFlight = await prisma.gmailLabelOperation.findMany({
      where: {
        mailboxId,
        type: { in: ["CREATE", "RENAME", "DELETE"] },
        state: { in: ["PENDING", "RUNNING", "FAILED"] },
      },
      select: { desiredPayload: true, label: { select: { normalizedName: true } } },
    });
    const protectedNames = new Set<string>();
    for (const operation of inFlight) {
      if (operation.label?.normalizedName) protectedNames.add(operation.label.normalizedName);
      const payload = operation.desiredPayload as Record<string, unknown>;
      for (const value of [payload.name, payload.labelName, payload.newName]) {
        if (typeof value === "string") protectedNames.add(value.normalize("NFKC").trim().toLocaleLowerCase("en-US"));
      }
    }
    const syncable = labels.filter((label) => !protectedNames.has(label.normalizedName));
    if (syncable.length === 0) return;
    await prisma.$transaction(
      syncable.map((label) =>
        prisma.gmailLabel.upsert({
          where: {
            mailboxId_normalizedName: {
              mailboxId,
              normalizedName: label.normalizedName,
            },
          },
          create: {
            mailboxId,
            name: label.name,
            normalizedName: label.normalizedName,
            type: label.type,
            isMutable: label.mutable,
            state: "ACTIVE",
            confirmedAt: new Date(),
          },
          update: {
            name: label.name,
            type: label.type,
            isMutable: label.mutable,
            state: "ACTIVE",
            lastErrorCode: null,
            confirmedAt: new Date(),
          },
        }),
      ),
    );
  },

  reconcileInboxState: async ({ mailbox, messages, suppressInboxThreadIds }) => {
    const inboxLabel = await prisma.gmailLabel.findFirst({
      where: {
        mailboxId: mailbox.id,
        type: "INBOX",
        state: "ACTIVE",
      },
      select: { id: true },
    });
    if (!inboxLabel) return;

    const threadIds = [...new Set(messages.map((message) => message.gmailThreadId).filter(Boolean))];
    const conversations = threadIds.length > 0
      ? await prisma.mailboxConversation.findMany({
          where: {
            mailboxId: mailbox.id,
            gmailThreadId: { in: threadIds },
          },
          select: { id: true, gmailThreadId: true },
        })
      : [];
    const conversationIdByThreadId = new Map(
      conversations.map((conversation) => [conversation.gmailThreadId, conversation.id]),
    );

    const inboxConversationIds = new Set<string>();
    const unreadConversationIds = new Set<string>();
    for (const message of messages) {
      if (suppressInboxThreadIds?.has(message.gmailThreadId)) continue;
      const conversationId = conversationIdByThreadId.get(message.gmailThreadId);
      if (!conversationId) continue;
      inboxConversationIds.add(conversationId);
      if (isUnreadInboxMessage(message)) unreadConversationIds.add(conversationId);
    }

    const inboxIds = [...inboxConversationIds];
    const unreadIds = [...unreadConversationIds];

    await prisma.$transaction(async (tx) => {
      if (inboxIds.length > 0) {
        await Promise.all(
          inboxIds.map((conversationId) =>
            tx.conversationLabel.upsert({
              where: {
                conversationId_labelId: {
                  conversationId,
                  labelId: inboxLabel.id,
                },
              },
              create: {
                conversationId,
                labelId: inboxLabel.id,
              },
              update: {
                confirmedAt: new Date(),
              },
            }),
          ),
        );

        await tx.mailboxConversation.updateMany({
          where: {
            mailboxId: mailbox.id,
            id: { in: inboxIds },
          },
          data: { isUnread: false },
        });

        if (unreadIds.length > 0) {
          await tx.mailboxConversation.updateMany({
            where: {
              mailboxId: mailbox.id,
              id: { in: unreadIds },
            },
            data: { isUnread: true },
          });
        }

        // ponytail: runtime scans are bounded batches, not full Inbox snapshots.
        // Absence from this batch must not remove a thread from the Inbox view.
        return;
      }

      // Empty scans are also partial/no-new-message snapshots, so keep existing Inbox labels intact.
    });
  },

  materializeConfig: async ({ mailbox, lastCommittedUid }) => {
    const config = await writeRuntimeMailboxConfig({
      mailboxId: mailbox.id,
      email: mailbox.email,
      initialSyncAfter: mailbox.initialSyncAfter,
      lastCommittedUid,
    }, DEFAULT_RUNTIME_DIR);
    return config.getmailConfigPath;
  },

  runGetmail: runGetmailCommand,

  acquireLease: async (mailboxId, owner, expiresAt) => {
    await prisma.mailboxSyncCursor.upsert({
      where: { mailboxId },
      create: { mailboxId },
      update: {},
    });
    const acquired = await prisma.mailboxSyncCursor.updateMany({
      where: {
        mailboxId,
        OR: [
          { leaseExpiresAt: null },
          { leaseExpiresAt: { lt: new Date() } },
          { leaseOwner: owner },
        ],
      },
      data: { leaseOwner: owner, leaseExpiresAt: expiresAt },
    });
    return acquired.count === 1;
  },

  releaseLease: (mailboxId, owner) =>
    prisma.mailboxSyncCursor.updateMany({
      where: { mailboxId, leaseOwner: owner },
      data: { leaseOwner: null, leaseExpiresAt: null },
    }).then(() => undefined),

  persist: async ({ mailbox, uidValidity, messages, suppressInboxThreadIds }) => {
    if (messages.length === 0) {
      await prisma.mailbox.update({
        where: { id: mailbox.id },
        data: {
          syncStatus: "ACTIVE",
          lastSyncAt: new Date(),
          lastSyncErrorCode: null,
          syncCursor: {
            upsert: {
              create: { uidValidity, lastCommittedUid: mailbox.syncCursor?.lastCommittedUid ?? BigInt(0) },
              update: {
                uidValidity,
                lastCommittedUid: mailbox.syncCursor?.lastCommittedUid ?? BigInt(0),
                lastReconciledAt: new Date(),
              },
            },
          },
        },
      });
      return {
        imported: 0,
        inherited: 0,
        lastCommittedUid: mailbox.syncCursor?.lastCommittedUid ?? BigInt(0),
        responseMetricInputs: [],
        adminReplyMetricInputs: [],
      };
    }

    let imported = 0;
    let inherited = 0;
    let lastCommittedUid = mailbox.syncCursor?.lastCommittedUid ?? BigInt(0);
    let processed = 0;
    let existingLinked = 0;
    let gmailOnly = 0;
    const persistStartedAt = Date.now();
    const inheritedOperationIds: string[] = [];
    const touchedConversationIds = new Set<string>();
    const responseMetricInputs: Array<{
      tenantId: string;
      storeId: string;
      mailboxId: string;
      conversationId: string;
      customerMessageLinkId: string;
      messageAt: Date;
    }> = [];
    const adminReplyMetricInputs: Array<{
      conversationId: string;
      adminReplyMessageLinkId: string;
      actorUserId: string | null;
      repliedAt: Date;
    }> = [];
    const latestScannedMessageByConversation = new Map<string, GmailMessageMetadata>();

    console.log(
      `[MailboxSync] persist_start mailboxId=${mailbox.id} messages=${messages.length} cursor=${lastCommittedUid}`,
    );
    for (const message of [...messages].sort((left, right) => Number(right.uid - left.uid))) {
      const committedUid = await prisma.$transaction(
        async (tx) => {
          const messageIsOutbound = isOutboundGmailMessage(message);
          let link = await tx.gmailMessageLink.findUnique({
            where: { mailboxId_gmailMessageId: { mailboxId: mailbox.id, gmailMessageId: message.gmailMessageId } },
          });
          const isExistingLinked = Boolean(link?.conversationId && link.rtTicketId && link.rtTransactionId);
          if (isExistingLinked) existingLinked += 1;
          let conversation = await tx.mailboxConversation.findUnique({
            where: { mailboxId_gmailThreadId: { mailboxId: mailbox.id, gmailThreadId: message.gmailThreadId } },
            include: { labels: { include: { label: true } } },
          });
          if (!conversation) {
            const latestMessagePreview = summarizeMessagePreview(message);
            const useMessageCustomerIdentity = shouldRefreshConversationCustomer({
              mailboxEmail: mailbox.email,
              messageFromEmail: message.fromEmail,
              messageSubject: message.subject,
              messageIsOutbound,
              messageAt: message.internalDate,
              lastCustomerMessageAt: null,
            });
            conversation = await tx.mailboxConversation.create({
              data: {
                mailboxId: mailbox.id,
                gmailThreadId: message.gmailThreadId,
                subject: message.subject?.trim() || null,
                senderName: useMessageCustomerIdentity
                  ? message.fromName
                  : messageIsOutbound
                    ? message.toName
                    : null,
                senderEmail: useMessageCustomerIdentity
                  ? message.fromEmail
                  : messageIsOutbound
                    ? message.toEmail
                    : null,
                latestMessagePreview,
                isUnread: isUnreadInboxMessage(message),
                articleCount: 1,
                lastActivityAt: message.internalDate,
                lastCustomerMessageAt: useMessageCustomerIdentity ? message.internalDate : null,
              },
              include: { labels: { include: { label: true } } },
            });
            gmailOnly += 1;
          }

          if (!link) {
            const direction = messageIsOutbound ? "OUTBOUND" : "INBOUND";
            link = await tx.gmailMessageLink.create({
              data: {
                mailboxId: mailbox.id,
                conversationId: conversation?.id,
                gmailMessageId: message.gmailMessageId,
                gmailThreadId: message.gmailThreadId,
                rfcMessageId: message.rfcMessageId,
                imapUid: message.uid,
                uidValidity: message.uidValidity,
                rtTicketId: conversation?.rtTicketId,
                direction,
                gmailInternalDate: message.internalDate,
                fromName: message.fromName ?? null,
                fromEmail: message.fromEmail ?? null,
                toName: message.toName ?? null,
                toEmail: message.toEmail ?? null,
                body: message.body,
                contentType: message.contentType,
              },
            });
            imported += 1;

            if (conversation?.labels.length) {
              for (const join of conversation.labels) {
                const operation = await tx.gmailLabelOperation.upsert({
                  where: {
                    idempotencyKey: `inherit:${mailbox.id}:${conversation.id}:${join.labelId}:${message.gmailMessageId}`,
                  },
                  create: {
                    mailboxId: mailbox.id,
                    conversationId: conversation.id,
                    labelId: join.labelId,
                    type: "ASSIGN",
                    desiredPayload: { labelName: join.label.name, gmailMessageIds: [message.gmailMessageId] },
                    idempotencyKey: `inherit:${mailbox.id}:${conversation.id}:${join.labelId}:${message.gmailMessageId}`,
                  },
                  update: {},
                });
                if (operation.state === "PENDING") inheritedOperationIds.push(operation.id);
                inherited += 1;
              }
            }
          } else if (conversation && !link.conversationId) {
            link = await tx.gmailMessageLink.update({
              where: { id: link.id },
              data: {
                conversationId: conversation.id,
                rtTicketId: conversation.rtTicketId,
                rtTransactionId: link.rtTransactionId,
                fromName: message.fromName ?? link.fromName ?? null,
                fromEmail: message.fromEmail ?? link.fromEmail ?? null,
                toName: message.toName ?? link.toName ?? null,
                toEmail: message.toEmail ?? link.toEmail ?? null,
                body: message.body,
                contentType: message.contentType,
              },
            });
          } else {
            const direction = messageIsOutbound ? "OUTBOUND" : "INBOUND";
            const participantData = {
              ...(message.fromName && !link.fromName ? { fromName: message.fromName } : {}),
              ...(message.fromEmail && !link.fromEmail ? { fromEmail: message.fromEmail } : {}),
              ...(message.toName && !link.toName ? { toName: message.toName } : {}),
              ...(message.toEmail && !link.toEmail ? { toEmail: message.toEmail } : {}),
            };
            if (link.direction !== direction && direction === "OUTBOUND") {
              link = await tx.gmailMessageLink.update({
                where: { id: link.id },
                data: {
                  direction,
                  ...participantData,
                  body: message.body,
                  contentType: message.contentType,
                },
              });
            } else if (
              message.body ||
              message.contentType ||
              Object.keys(participantData).length > 0
            ) {
              link = await tx.gmailMessageLink.update({
                where: { id: link.id },
                data: {
                  ...participantData,
                  ...(message.body ? { body: message.body } : {}),
                  ...(message.contentType ? { contentType: message.contentType } : {}),
                },
              });
            }
          }

          if (!link.conversationId) return null;
          if (link.conversationId) {
            touchedConversationIds.add(link.conversationId);
            const scannedLatest = latestScannedMessageByConversation.get(link.conversationId);
            if (!scannedLatest || message.internalDate.getTime() > scannedLatest.internalDate.getTime()) {
              latestScannedMessageByConversation.set(link.conversationId, message);
            }
            const currentConversation = conversation?.id === link.conversationId
              ? conversation
              : await tx.mailboxConversation.findUnique({
                  where: { id: link.conversationId },
                  select: {
                    subject: true,
                    articleCount: true,
                    rtLastUpdatedAt: true,
                    lastActivityAt: true,
                    lastCustomerMessageAt: true,
                  },
                });
            const latestMessagePreview = summarizeMessagePreview(message);
            const isLatestMessage = message.internalDate.getTime()
              >= (currentConversation?.lastActivityAt?.getTime() ?? 0);
            const senderEmail = message.fromEmail?.trim().toLowerCase();
            const mailboxEmail = mailbox.email.trim().toLowerCase();
            const refreshCustomerIdentity = shouldRefreshConversationCustomer({
              mailboxEmail: mailbox.email,
              messageFromEmail: message.fromEmail,
              messageSubject: message.subject,
              messageIsOutbound,
              messageAt: message.internalDate,
              lastCustomerMessageAt: currentConversation?.lastCustomerMessageAt,
            });
            if (messageIsOutbound) {
              adminReplyMetricInputs.push({
                conversationId: link.conversationId,
                adminReplyMessageLinkId: link.id,
                actorUserId: null,
                repliedAt: message.internalDate,
              });
            } else if (
              senderEmail
              && senderEmail !== mailboxEmail
              && !isAutomatedInboundMessage({
                messageFromEmail: message.fromEmail,
                messageSubject: message.subject,
              })
            ) {
              responseMetricInputs.push({
                tenantId: mailbox.tenantId,
                storeId: mailbox.storeId,
                mailboxId: mailbox.id,
                conversationId: link.conversationId,
                customerMessageLinkId: link.id,
                messageAt: message.internalDate,
              });
            }
            await tx.mailboxConversation.update({
              where: { id: link.conversationId },
              data: {
                ...(isLatestMessage ? { subject: message.subject?.trim() || currentConversation?.subject } : {}),
                ...(refreshCustomerIdentity && message.fromName ? { senderName: message.fromName } : {}),
                ...(refreshCustomerIdentity && message.fromEmail ? { senderEmail: message.fromEmail } : {}),
                ...(isLatestMessage ? { isUnread: isUnreadInboxMessage(message) } : {}),
                articleCount: currentConversation && currentConversation.articleCount > 0
                  ? currentConversation.articleCount
                  : 1,
                rtLastUpdatedAt: currentConversation?.rtLastUpdatedAt ?? message.internalDate,
                ...(isLatestMessage ? { lastActivityAt: message.internalDate } : {}),
                ...(latestMessagePreview && isLatestMessage ? { latestMessagePreview } : {}),
              },
            });
            const observedNames = observedGmailLabelNames(message, {
              suppressInbox: suppressInboxThreadIds?.has(message.gmailThreadId) ?? false,
            });
            const observedLabels = await tx.gmailLabel.findMany({
              where: {
                mailboxId: mailbox.id,
                normalizedName: { in: observedNames },
                state: "ACTIVE",
              },
              select: { id: true },
            });
            for (const label of observedLabels) {
              await tx.conversationLabel.upsert({
                where: {
                  conversationId_labelId: {
                    conversationId: link.conversationId,
                    labelId: label.id,
                  },
                },
                create: { conversationId: link.conversationId, labelId: label.id },
                update: { confirmedAt: new Date() },
              });
            }
          }
          return message.sourceFolder === "INBOX" ? message.uid : null;
        },
        { timeout: MAILBOX_PERSIST_TRANSACTION_TIMEOUT_MS },
      );
      if (committedUid && committedUid > lastCommittedUid) lastCommittedUid = committedUid;
      processed += 1;
    }

    const touchedConversationIdsList = [...touchedConversationIds];
    const touchedLinks = touchedConversationIdsList.length > 0
      ? await prisma.gmailMessageLink.findMany({
          where: { mailboxId: mailbox.id, conversationId: { in: [...touchedConversationIds] } },
          orderBy: [
            { conversationId: "asc" },
            { gmailInternalDate: "asc" },
            { createdAt: "asc" },
          ],
          select: { conversationId: true, direction: true, gmailInternalDate: true, createdAt: true },
        })
      : [];
    const linksByConversationId = new Map<string, typeof touchedLinks>();
    for (const link of touchedLinks) {
      if (!link.conversationId) continue;
      const links = linksByConversationId.get(link.conversationId) ?? [];
      links.push(link);
      linksByConversationId.set(link.conversationId, links);
    }

    for (const conversationId of touchedConversationIdsList) {
      const links = linksByConversationId.get(conversationId) ?? [];
      const messageCount = links.length;
      const latestMessage = [...links].reverse()[0];
      const latestInboundMessage = [...links].reverse().find((link) => link.direction === "INBOUND");
      const latestScannedMessage = latestScannedMessageByConversation.get(conversationId);
      const latestMessagePreview = latestScannedMessage ? summarizeMessagePreview(latestScannedMessage) : null;
      await prisma.mailboxConversation.update({
        where: { id: conversationId },
        data: {
          articleCount: messageCount,
          ...(latestMessage ? { lastActivityAt: latestMessage.gmailInternalDate ?? latestMessage.createdAt } : {}),
          ...(latestInboundMessage
            ? { lastCustomerMessageAt: latestInboundMessage.gmailInternalDate ?? latestInboundMessage.createdAt }
            : {}),
          ...(latestMessagePreview ? { latestMessagePreview } : {}),
        },
      });
    }

    await prisma.mailbox.update({
      where: { id: mailbox.id },
      data: {
        syncStatus: "ACTIVE",
        lastSyncAt: new Date(),
        lastSyncErrorCode: null,
        syncCursor: {
          upsert: {
            create: { uidValidity, lastCommittedUid, lastReconciledAt: new Date() },
            update: { uidValidity, lastCommittedUid, lastReconciledAt: new Date() },
          },
        },
      },
    });

    await Promise.all(inheritedOperationIds.map((operationId) => enqueueGmailLabelOperation(operationId)));
    const touchedConversations = touchedConversationIds.size
      ? await prisma.mailboxConversation.findMany({
          where: { id: { in: [...touchedConversationIds] } },
          select: {
            rtTicketId: true,
            labels: { select: { label: { select: { name: true } } } },
          },
        })
      : [];
    await Promise.all(
      touchedConversations.map((conversation) =>
        conversation.rtTicketId == null
          ? Promise.resolve()
          : setTicketGmailLabels(
              conversation.rtTicketId,
              conversation.labels.map((join) => join.label.name),
            ).then((result) => {
              if (!result.ok) throw new Error(result.error ?? "rt_label_sync_failed");
            }),
      ),
    );
    console.log(
      `[MailboxSync] persist_done mailboxId=${mailbox.id} processed=${processed}/${messages.length} imported=${imported} inherited=${inherited} existingLinked=${existingLinked} gmailOnly=${gmailOnly} touchedConversations=${touchedConversationIds.size} lastCommittedUid=${lastCommittedUid} elapsedMs=${Date.now() - persistStartedAt}`,
    );
    return { imported, inherited, lastCommittedUid, responseMetricInputs, adminReplyMetricInputs };
  },

  markError: (mailboxId, code, degraded) =>
    prisma.mailbox.update({
      where: { id: mailboxId },
      data: {
        ...(degraded ? { syncStatus: "DEGRADED" as const } : {}),
        lastSyncErrorCode: code,
      },
    }).then(() => undefined),
};
