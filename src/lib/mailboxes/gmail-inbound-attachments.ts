import { basename, extname } from "node:path";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";
import { GMAIL_ATTACHMENT_SCAN_VERSION } from "./gmail-attachment-scan-policy";
import type { GmailMessageMetadata, GmailParsedAttachment } from "./types";

export const GMAIL_ATTACHMENT_MAX_COUNT = 10;
export const GMAIL_ATTACHMENT_MAX_FILE_BYTES = 15 * 1024 * 1024;
export const GMAIL_ATTACHMENT_MAX_MESSAGE_BYTES = 30 * 1024 * 1024;

type AttachmentState = "AVAILABLE" | "REJECTED" | "FAILED";

type InboundAttachmentLink = {
  id: string;
  gmailMessageId: string;
  direction: "INBOUND" | "OUTBOUND";
  conversationId: string | null;
};

type AttachmentWriteInput = {
  mailboxId: string;
  gmailMessageLinkId: string;
  partPath: string;
  filename: string;
  contentType: string;
  byteSize: number;
  disposition: string | null;
  contentId: string | null;
  storagePath: string | null;
  state: AttachmentState;
  failureCode: string | null;
};

type AttachmentUpdateInput = {
  id: string;
  storagePath: string | null;
  state: AttachmentState;
  failureCode: string | null;
};

export type GmailAttachmentPersistenceInput = {
  tenantId: string;
  mailboxId: string;
  messages: GmailMessageMetadata[];
};

export type GmailAttachmentPersistenceSummary = {
  available: number;
  rejected: number;
  failed: number;
  scannedMessageIds: string[];
};

export type GmailInboundAttachmentDependencies = {
  findMessageLinks: (input: {
    mailboxId: string;
    messageIds: string[];
  }) => Promise<InboundAttachmentLink[]>;
  upsertAttachment: (input: AttachmentWriteInput) => Promise<{ id: string }>;
  updateAttachment: (input: AttachmentUpdateInput) => Promise<void>;
  markLinkScanned: (linkId: string, scannedAt: Date, scanVersion: number) => Promise<void>;
  putBuffer: (storagePath: string, bytes: Buffer, contentType: string) => Promise<void>;
};

const defaultDependencies: GmailInboundAttachmentDependencies = {
  findMessageLinks: ({ mailboxId, messageIds }) =>
    prisma.gmailMessageLink.findMany({
      where: {
        mailboxId,
        gmailMessageId: { in: messageIds },
      },
      select: {
        id: true,
        gmailMessageId: true,
        direction: true,
        conversationId: true,
      },
    }),
  upsertAttachment: async (input) => {
    const row = await prisma.gmailMessageAttachment.upsert({
      where: {
        gmailMessageLinkId_partPath: {
          gmailMessageLinkId: input.gmailMessageLinkId,
          partPath: input.partPath,
        },
      },
      create: input,
      update: {
        mailboxId: input.mailboxId,
        filename: input.filename,
        contentType: input.contentType,
        byteSize: input.byteSize,
        disposition: input.disposition,
        contentId: input.contentId,
        storagePath: input.storagePath,
        state: input.state,
        failureCode: input.failureCode,
      },
      select: { id: true },
    });
    return row;
  },
  updateAttachment: async (input) => {
    await prisma.gmailMessageAttachment.update({
      where: { id: input.id },
      data: {
        storagePath: input.storagePath,
        state: input.state,
        failureCode: input.failureCode,
      },
    });
  },
  markLinkScanned: async (linkId, scannedAt, scanVersion) => {
    await prisma.gmailMessageLink.update({
      where: { id: linkId },
      data: {
        attachmentsScannedAt: scannedAt,
        attachmentScanVersion: scanVersion,
      },
    });
  },
  putBuffer: (storagePath, bytes, contentType) =>
    getStorage().putBuffer(storagePath, bytes, contentType),
};

function safeStorageSegment(value: string, fallback: string): string {
  const normalized = value
    .normalize("NFKC")
    .replace(/[\\/]+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 160);
  return normalized || fallback;
}

export function safeInboundAttachmentFilename(value: string, partPath: string): string {
  const fallback = `attachment-${safeStorageSegment(partPath, "1")}`;
  const filename = safeStorageSegment(basename(value || ""), fallback);
  if (filename.length <= 180) return filename;

  const extension = extname(filename).slice(0, 24);
  const stem = filename.slice(0, Math.max(1, 180 - extension.length));
  return `${stem}${extension}`;
}

export function inboundAttachmentStoragePath(input: {
  tenantId: string;
  mailboxId: string;
  conversationId: string;
  gmailMessageId: string;
  partPath: string;
  attachmentId: string;
  filename: string;
}): string {
  const filename = safeInboundAttachmentFilename(input.filename, input.partPath);
  return [
    "mailboxes",
    safeStorageSegment(input.tenantId, "tenant"),
    safeStorageSegment(input.mailboxId, "mailbox"),
    safeStorageSegment(input.conversationId, "conversation"),
    "inbound-attachments",
    safeStorageSegment(input.gmailMessageId, "message"),
    `${safeStorageSegment(input.partPath, "1")}-${safeStorageSegment(input.attachmentId, "attachment")}-${filename}`,
  ].join("/");
}

function attachmentWriteInput(input: {
  mailboxId: string;
  linkId: string;
  attachment: GmailParsedAttachment;
  state: AttachmentState;
  failureCode: string | null;
}): AttachmentWriteInput {
  return {
    mailboxId: input.mailboxId,
    gmailMessageLinkId: input.linkId,
    partPath: input.attachment.partPath,
    filename: safeInboundAttachmentFilename(input.attachment.filename, input.attachment.partPath),
    contentType: input.attachment.contentType || "application/octet-stream",
    byteSize: input.attachment.bytes.byteLength,
    disposition: input.attachment.disposition,
    contentId: input.attachment.contentId,
    storagePath: null,
    state: input.state,
    failureCode: input.failureCode,
  };
}

function messageAttachments(message: GmailMessageMetadata): GmailParsedAttachment[] {
  return Array.isArray(message.attachments) ? message.attachments : [];
}

function rejectionCode(
  index: number,
  attachment: GmailParsedAttachment,
  acceptedBytes: number,
): string | null {
  if (index >= GMAIL_ATTACHMENT_MAX_COUNT) return "too_many_attachments";
  if (attachment.bytes.byteLength > GMAIL_ATTACHMENT_MAX_FILE_BYTES) return "file_too_large";
  if (acceptedBytes + attachment.bytes.byteLength > GMAIL_ATTACHMENT_MAX_MESSAGE_BYTES) {
    return "message_total_too_large";
  }
  return null;
}

async function persistRejectedAttachment(
  input: {
    mailboxId: string;
    linkId: string;
    attachment: GmailParsedAttachment;
    failureCode: string;
  },
  dependencies: GmailInboundAttachmentDependencies,
): Promise<void> {
  await dependencies.upsertAttachment(
    attachmentWriteInput({
      mailboxId: input.mailboxId,
      linkId: input.linkId,
      attachment: input.attachment,
      state: "REJECTED",
      failureCode: input.failureCode,
    }),
  );
}

async function persistAcceptedAttachment(
  input: {
    tenantId: string;
    mailboxId: string;
    conversationId: string;
    gmailMessageId: string;
    linkId: string;
    attachment: GmailParsedAttachment;
  },
  dependencies: GmailInboundAttachmentDependencies,
): Promise<boolean> {
  const pending = await dependencies.upsertAttachment(
    attachmentWriteInput({
      mailboxId: input.mailboxId,
      linkId: input.linkId,
      attachment: input.attachment,
      state: "FAILED",
      failureCode: "storage_write_pending",
    }),
  );
  const storagePath = inboundAttachmentStoragePath({
    tenantId: input.tenantId,
    mailboxId: input.mailboxId,
    conversationId: input.conversationId,
    gmailMessageId: input.gmailMessageId,
    partPath: input.attachment.partPath,
    attachmentId: pending.id,
    filename: input.attachment.filename,
  });

  try {
    await dependencies.putBuffer(
      storagePath,
      input.attachment.bytes,
      input.attachment.contentType || "application/octet-stream",
    );
    await dependencies.updateAttachment({
      id: pending.id,
      storagePath,
      state: "AVAILABLE",
      failureCode: null,
    });
    return true;
  } catch {
    await dependencies.updateAttachment({
      id: pending.id,
      storagePath: null,
      state: "FAILED",
      failureCode: "storage_write_failed",
    });
    return false;
  }
}

async function persistMessageAttachments(
  input: {
    tenantId: string;
    mailboxId: string;
    message: GmailMessageMetadata;
    link: InboundAttachmentLink;
  },
  dependencies: GmailInboundAttachmentDependencies,
): Promise<{
  available: number;
  rejected: number;
  failed: number;
  scanned: boolean;
}> {
  if (!input.link.conversationId) {
    return { available: 0, rejected: 0, failed: 0, scanned: false };
  }

  const result = { available: 0, rejected: 0, failed: 0, scanned: true };
  let acceptedBytes = 0;
  for (const [index, attachment] of messageAttachments(input.message).entries()) {
    const failureCode = rejectionCode(index, attachment, acceptedBytes);
    if (failureCode) {
      await persistRejectedAttachment(
        {
          mailboxId: input.mailboxId,
          linkId: input.link.id,
          attachment,
          failureCode,
        },
        dependencies,
      );
      result.rejected += 1;
      continue;
    }

    acceptedBytes += attachment.bytes.byteLength;
    const available = await persistAcceptedAttachment(
      {
        tenantId: input.tenantId,
        mailboxId: input.mailboxId,
        conversationId: input.link.conversationId,
        gmailMessageId: input.message.gmailMessageId,
        linkId: input.link.id,
        attachment,
      },
      dependencies,
    );
    if (available) result.available += 1;
    else {
      result.failed += 1;
      result.scanned = false;
    }
  }
  return result;
}

export async function persistInboundGmailAttachments(
  input: GmailAttachmentPersistenceInput,
  dependencies: GmailInboundAttachmentDependencies = defaultDependencies,
): Promise<GmailAttachmentPersistenceSummary> {
  const messagesById = new Map(input.messages.map((message) => [message.gmailMessageId, message]));
  const links = await dependencies.findMessageLinks({
    mailboxId: input.mailboxId,
    messageIds: [...messagesById.keys()],
  });
  const linkByMessageId = new Map(links.map((link) => [link.gmailMessageId, link]));
  const summary: GmailAttachmentPersistenceSummary = {
    available: 0,
    rejected: 0,
    failed: 0,
    scannedMessageIds: [],
  };

  for (const message of messagesById.values()) {
    const link = linkByMessageId.get(message.gmailMessageId);
    if (!link) continue;
    const result = await persistMessageAttachments(
      {
        tenantId: input.tenantId,
        mailboxId: input.mailboxId,
        message,
        link,
      },
      dependencies,
    );
    summary.available += result.available;
    summary.rejected += result.rejected;
    summary.failed += result.failed;
    if (result.scanned) {
      await dependencies.markLinkScanned(link.id, new Date(), GMAIL_ATTACHMENT_SCAN_VERSION);
      summary.scannedMessageIds.push(message.gmailMessageId);
    }
  }

  return summary;
}
