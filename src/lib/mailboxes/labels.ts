import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { UnrecoverableError } from "bullmq";
import { prisma } from "@/lib/db";
import { setTicketGmailLabels } from "@/lib/rt/client";
import { getDecryptedAppPassword } from "./credentials";
import { createGmailAdapter } from "./gmail-client";
import { markGmailImapCooldown, recordGmailImapCooldown } from "./gmail-cooldown";
import { GMAIL_RATE_LIMIT_ERROR_CODE, isGmailRateLimitError } from "./gmail-errors";
import {
  acquireMailboxImapLock,
  isMailboxImapRetryableError,
  type MailboxImapLease,
  mailboxImapRetryAfterMs,
} from "./imap-lock";
import { enqueueGmailLabelOperation } from "./queue";

type OperationType = "CREATE" | "RENAME" | "DELETE" | "ASSIGN" | "UNASSIGN" | "ARCHIVE";

export type ArchiveTrigger =
  | "MANUAL"
  | "SHOPIFY_ORDER_SUBJECT"
  | "SHOPIFY_ORDER_BACKFILL";

export function archiveOperationIdempotencyKey(input: {
  mailboxId: string;
  conversationId: string;
  lastActivityAt: Date | null;
}): string {
  const version = input.lastActivityAt?.toISOString() ?? "none";
  return createHash("sha256")
    .update(`archive:${input.mailboxId}:${input.conversationId}:${version}`)
    .digest("hex");
}

export function normalizeGmailLabelName(name: string): string {
  return name.normalize("NFKC").trim().toLocaleLowerCase("en-US");
}

export function assertUserLabelName(name: string): void {
  const normalized = normalizeGmailLabelName(name);
  if (!name.trim() || name.startsWith("\\") || ["inbox", "important", "starred"].includes(normalized)) {
    throw new Error("gmail_system_label_read_only");
  }
}

export function labelOperationIdempotencyKey(input: {
  mailboxId: string;
  conversationId?: string | null;
  type: OperationType;
  labelId?: string | null;
  desiredPayload: unknown;
  requestId: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
}

export async function createLabelOperation(input: {
  mailboxId: string;
  actorUserId?: string | null;
  conversationId?: string | null;
  labelId?: string | null;
  type: OperationType;
  desiredPayload: Prisma.InputJsonObject;
  requestId: string;
}) {
  const idempotencyKey = labelOperationIdempotencyKey(input);
  const operation = await prisma.gmailLabelOperation.upsert({
    where: { idempotencyKey },
    create: {
      mailboxId: input.mailboxId,
      actorUserId: input.actorUserId,
      conversationId: input.conversationId,
      labelId: input.labelId,
      type: input.type,
      desiredPayload: input.desiredPayload,
      idempotencyKey,
      state: "PENDING",
    },
    update: {},
  });
  if (operation.state === "PENDING") {
    await enqueueGmailLabelOperation(operation.id);
  }
  return operation;
}

export async function createArchiveOperation(input: {
  mailboxId: string;
  conversationId: string;
  actorUserId?: string | null;
  gmailThreadId: string;
  lastActivityAt: Date | null;
  trigger?: ArchiveTrigger;
}) {
  const idempotencyKey = archiveOperationIdempotencyKey(input);
  const operation = await prisma.$transaction(async (tx) => {
    const inboxLabel = await tx.gmailLabel.findFirst({
      where: { mailboxId: input.mailboxId, type: "INBOX", state: "ACTIVE" },
      select: { id: true },
    });
    const existingOrCreated = await tx.gmailLabelOperation.upsert({
      where: { idempotencyKey },
      create: {
        mailboxId: input.mailboxId,
        actorUserId: input.actorUserId ?? null,
        conversationId: input.conversationId,
        type: "ARCHIVE",
        desiredPayload: {
          gmailThreadId: input.gmailThreadId,
          archiveVersion: input.lastActivityAt?.toISOString() ?? "none",
          trigger: input.trigger ?? "MANUAL",
        },
        idempotencyKey,
        state: "PENDING",
      },
      update: {},
    });
    const operation = ["FAILED", "DEAD_LETTER"].includes(existingOrCreated.state)
      ? await tx.gmailLabelOperation.update({
          where: { id: existingOrCreated.id },
          data: {
            state: "PENDING",
            attemptCount: 0,
            errorCode: null,
            startedAt: null,
            completedAt: null,
            nextAttemptAt: null,
          },
        })
      : existingOrCreated;
    if (inboxLabel) {
      await tx.conversationLabel.deleteMany({
        where: { conversationId: input.conversationId, labelId: inboxLabel.id },
      });
    }
    return operation;
  });
  if (operation.state === "PENDING") {
    try {
      await enqueueGmailLabelOperation(operation.id);
    } catch (error) {
      await prisma.$transaction(async (tx) => {
        const inboxLabel = await tx.gmailLabel.findFirst({
          where: { mailboxId: input.mailboxId, type: "INBOX", state: "ACTIVE" },
          select: { id: true },
        });
        if (inboxLabel) {
          await tx.conversationLabel.upsert({
            where: {
              conversationId_labelId: {
                conversationId: input.conversationId,
                labelId: inboxLabel.id,
              },
            },
            create: { conversationId: input.conversationId, labelId: inboxLabel.id },
            update: {},
          });
        }
        await tx.gmailLabelOperation.update({
          where: { id: operation.id },
          data: {
            state: "FAILED",
            errorCode: "gmail_archive_enqueue_failed",
            nextAttemptAt: null,
            completedAt: null,
          },
        });
      });
      throw new Error("gmail_archive_enqueue_failed", { cause: error });
    }
  }
  return operation;
}

export async function processGmailLabelOperation(operationId: string) {
  const operation = await prisma.gmailLabelOperation.findUnique({
    where: { id: operationId },
    include: {
      mailbox: true,
      label: true,
      conversation: {
        include: {
          messages: true,
          labels: { include: { label: true } },
        },
      },
    },
  });
  if (!operation || ["SUCCEEDED", "DEAD_LETTER"].includes(operation.state)) return operation;
  if (!operation.mailbox.isActive) throw new Error("mailbox_disabled");

  let gmail: ReturnType<typeof createGmailAdapter> | undefined;
  let imapLease: MailboxImapLease | undefined;
  let attemptStarted = false;
  try {
    const appPassword = await getDecryptedAppPassword(operation.mailboxId);
    gmail = createGmailAdapter({ email: operation.mailbox.email, appPassword });
    imapLease = await acquireMailboxImapLock(operation.mailboxId, {
      onLost: () => { void gmail?.closeActiveConnection(); },
    });
    await imapLease.assertOwned();
    await prisma.gmailLabelOperation.update({
      where: { id: operation.id },
      data: { state: "RUNNING", startedAt: new Date(), attemptCount: { increment: 1 } },
    });
    attemptStarted = true;
    await applyOperationToGmail(operation, gmail);
    await imapLease.assertOwned();
    const rtUpdate = await confirmOperationInDb(operation.id);
    if (rtUpdate && operation.type !== "ARCHIVE") {
      try {
        const result = await setTicketGmailLabels(rtUpdate.ticketId, rtUpdate.names);
        if (!result.ok) {
          console.warn("[MailboxLabels] rt_label_sync_skipped", {
            operationId: operation.id,
            ticketId: rtUpdate.ticketId,
            error: result.error ?? "rt_label_sync_failed",
          });
        }
      } catch (rtError) {
        console.warn("[MailboxLabels] rt_label_sync_skipped", {
          operationId: operation.id,
          ticketId: rtUpdate.ticketId,
          error: rtError instanceof Error ? rtError.message : String(rtError),
        });
      }
    }
    await imapLease.assertOwned();
    await prisma.gmailLabelOperation.update({
      where: { id: operation.id },
      data: { state: "SUCCEEDED", errorCode: null, completedAt: new Date() },
    });
    return prisma.gmailLabelOperation.findUnique({ where: { id: operation.id } });
  } catch (error) {
    if (isMailboxImapRetryableError(error)) {
      const retryAfterMs = mailboxImapRetryAfterMs(error);
      await prisma.gmailLabelOperation.update({
        where: { id: operation.id },
        data: {
          state: "PENDING",
          errorCode: error instanceof Error ? error.message : "gmail_imap_lock_busy",
          startedAt: null,
          nextAttemptAt: new Date(Date.now() + retryAfterMs),
          ...(attemptStarted ? { attemptCount: { decrement: 1 } } : {}),
        },
      });
      throw error;
    }
    if (isGmailRateLimitError(error)) {
      let retryAfterMs = 60_000;
      try {
        retryAfterMs = await recordGmailImapCooldown(operation.mailboxId);
        markGmailImapCooldown(error, retryAfterMs);
      } catch (cooldownError) {
        console.warn("[MailboxLabels] cooldown_record_failed", {
          mailboxId: operation.mailboxId,
          operationId: operation.id,
          error: cooldownError instanceof Error ? cooldownError.message : String(cooldownError),
        });
      }
      await prisma.gmailLabelOperation.update({
        where: { id: operation.id },
        data: {
          state: "PENDING",
          errorCode: GMAIL_RATE_LIMIT_ERROR_CODE,
          startedAt: null,
          nextAttemptAt: new Date(Date.now() + retryAfterMs),
          ...(attemptStarted ? { attemptCount: { decrement: 1 } } : {}),
        },
      });
      throw error;
    }
    const attemptCount = operation.attemptCount + 1;
    const errorCode = safeLabelErrorCode(error);
    const permanent = errorCode === "gmail_system_label_read_only";
    const dead = permanent || attemptCount >= 5;
    let archiveReadback: "INBOX" | "NO_INBOX" | "UNKNOWN" = "UNKNOWN";
    if (
      dead
      && errorCode !== "gmail_imap_lock_lost"
      && operation.type === "ARCHIVE"
      && gmail
      && operation.conversation?.gmailThreadId
    ) {
      try {
        await imapLease?.assertOwned();
        archiveReadback = await gmail.threadHasInbox(operation.conversation.gmailThreadId)
          ? "INBOX"
          : "NO_INBOX";
      } catch (readbackError) {
        console.warn("[MailboxLabels] archive_readback_failed", {
          operationId: operation.id,
          error: readbackError instanceof Error ? readbackError.message : String(readbackError),
        });
      }
    }
    await prisma.$transaction(async (tx) => {
      const terminalState = dead && archiveReadback === "NO_INBOX" ? "SUCCEEDED" : dead ? "DEAD_LETTER" : "FAILED";
      await tx.gmailLabelOperation.update({
        where: { id: operation.id },
        data: {
          state: terminalState,
          errorCode: terminalState === "SUCCEEDED" ? null : errorCode,
          completedAt: terminalState === "DEAD_LETTER" || terminalState === "SUCCEEDED" ? new Date() : null,
          nextAttemptAt: terminalState === "FAILED" ? new Date(Date.now() + 30_000) : null,
        },
      });
      if (dead && operation.type === "ARCHIVE" && archiveReadback === "INBOX" && operation.conversationId) {
        const inboxLabel = await tx.gmailLabel.findFirst({
          where: { mailboxId: operation.mailboxId, type: "INBOX", state: "ACTIVE" },
          select: { id: true },
        });
        if (inboxLabel) {
          await tx.conversationLabel.upsert({
            where: {
              conversationId_labelId: {
                conversationId: operation.conversationId,
                labelId: inboxLabel.id,
              },
            },
            create: { conversationId: operation.conversationId, labelId: inboxLabel.id },
            update: {},
          });
        }
      }
      if (dead && operation.labelId && ["CREATE", "RENAME", "DELETE"].includes(operation.type)) {
        await tx.gmailLabel.update({
          where: { id: operation.labelId },
          data: { state: "FAILED", lastErrorCode: errorCode },
        });
      }
    });
    if (dead && operation.type === "ARCHIVE" && archiveReadback !== "UNKNOWN") {
      return prisma.gmailLabelOperation.findUnique({ where: { id: operation.id } });
    }
    if (permanent) throw new UnrecoverableError(errorCode);
    throw error;
  } finally {
    await imapLease?.release().catch(() => undefined);
  }
}

async function applyOperationToGmail(
  operation: NonNullable<Awaited<ReturnType<typeof prisma.gmailLabelOperation.findUnique>>> & {
    label: { name: string } | null;
    conversation: {
      gmailThreadId?: string | null;
      messages: Array<{ imapUid: bigint; direction: "INBOUND" | "OUTBOUND" }>;
    } | null;
  },
  gmail: ReturnType<typeof createGmailAdapter>,
) {
  const payload = operation.desiredPayload as Record<string, unknown>;
  if (operation.type === "ARCHIVE") {
    const gmailThreadId = String(payload.gmailThreadId ?? "");
    if (!gmailThreadId) throw new Error("gmail_thread_id_required");
    await gmail.archiveThread(gmailThreadId);
    return;
  }
  const labelName = operation.type === "RENAME"
    ? String(payload.labelName ?? "")
    : operation.label?.name ?? String(payload.labelName ?? "");
  if (["CREATE", "RENAME", "DELETE", "ASSIGN", "UNASSIGN"].includes(operation.type)) {
    assertUserLabelName(labelName || String(payload.name ?? ""));
  }

  if (operation.type === "CREATE") {
    await gmail.createLabel(String(payload.name));
    return;
  }
  if (operation.type === "RENAME") {
    await gmail.renameLabel(labelName, String(payload.newName));
    return;
  }
  if (operation.type === "DELETE") {
    await gmail.deleteLabel(labelName);
    return;
  }

  const gmailThreadId = operation.conversation?.gmailThreadId ?? String(payload.gmailThreadId ?? "");
  if (gmailThreadId && typeof gmail.assignLabelToThread === "function" && typeof gmail.unassignLabelFromThread === "function") {
    if (operation.type === "ASSIGN") await gmail.assignLabelToThread(gmailThreadId, labelName);
    if (operation.type === "UNASSIGN") await gmail.unassignLabelFromThread(gmailThreadId, labelName);
    return;
  }
  const uids = operation.conversation?.messages
    .filter((message) => message.direction === "INBOUND")
    .map((message) => Number(message.imapUid))
    .filter((uid) => Number.isInteger(uid) && uid > 0) ?? [];
  if (uids.length === 0) return;
  if (operation.type === "ASSIGN") await gmail.assignLabel(uids, labelName);
  if (operation.type === "UNASSIGN") await gmail.unassignLabel(uids, labelName);
}

async function confirmOperationInDb(operationId: string) {
  return prisma.$transaction(async (tx) => {
    const operation = await tx.gmailLabelOperation.findUnique({
      where: { id: operationId },
      include: {
        label: true,
        conversation: {
          include: { labels: { include: { label: true } } },
        },
      },
    });
    if (!operation) return null;
    const payload = operation.desiredPayload as Record<string, unknown>;

    if (operation.type === "CREATE") {
      const name = String(payload.name);
      await tx.gmailLabel.upsert({
        where: { mailboxId_normalizedName: { mailboxId: operation.mailboxId, normalizedName: normalizeGmailLabelName(name) } },
        create: {
          mailboxId: operation.mailboxId,
          name,
          normalizedName: normalizeGmailLabelName(name),
          type: "USER",
          isMutable: true,
          state: "ACTIVE",
          confirmedAt: new Date(),
        },
        update: { name, state: "ACTIVE", lastErrorCode: null, confirmedAt: new Date() },
      });
    }

    if (operation.type === "RENAME" && operation.labelId) {
      const newName = String(payload.newName);
      await tx.gmailLabel.update({
        where: { id: operation.labelId },
        data: {
          name: newName,
          normalizedName: normalizeGmailLabelName(newName),
          state: "ACTIVE",
          lastErrorCode: null,
          confirmedAt: new Date(),
        },
      });
    }

    if (operation.type === "DELETE" && operation.labelId) {
      await tx.conversationLabel.deleteMany({ where: { labelId: operation.labelId } });
      await tx.gmailLabel.delete({ where: { id: operation.labelId } });
    }

    if (operation.type === "ASSIGN" && operation.conversationId && operation.labelId) {
      await tx.conversationLabel.upsert({
        where: { conversationId_labelId: { conversationId: operation.conversationId, labelId: operation.labelId } },
        create: { conversationId: operation.conversationId, labelId: operation.labelId },
        update: { confirmedAt: new Date() },
      });
    }

    if (operation.type === "UNASSIGN" && operation.conversationId && operation.labelId) {
      await tx.conversationLabel.deleteMany({
        where: { conversationId: operation.conversationId, labelId: operation.labelId },
      });
    }

    if (operation.type === "ARCHIVE" && operation.conversationId) {
      const inboxLabel = await tx.gmailLabel.findFirst({
        where: { mailboxId: operation.mailboxId, type: "INBOX", state: "ACTIVE" },
        select: { id: true },
      });
      if (inboxLabel) {
        await tx.conversationLabel.deleteMany({
          where: { conversationId: operation.conversationId, labelId: inboxLabel.id },
        });
      }
    }

    const nextLabels = operation.conversationId
      ? await tx.conversationLabel.findMany({
          where: { conversationId: operation.conversationId },
          include: { label: true },
        })
      : [];

    return operation.conversation?.rtTicketId && operation.conversationId
      ? {
          ticketId: operation.conversation.rtTicketId,
          names: nextLabels.map((join) => join.label.name),
        }
      : null;
  });
}

function safeLabelErrorCode(error: unknown): string {
  if (error instanceof Error && /^[a-z0-9_:-]+$/i.test(error.message)) {
    return error.message.slice(0, 120);
  }
  return "gmail_label_operation_failed";
}
