import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";

export type InboundAttachmentDownloadRecord = {
  id: string;
  filename: string;
  contentType: string;
  byteSize: number;
  storagePath: string | null;
  state: string;
  mailboxId: string;
  gmailMessageLink: { mailboxId: string };
};

export type GmailInboundAttachmentDownloadDependencies = {
  findAttachment: (input: {
    attachmentId: string;
    mailboxId: string;
  }) => Promise<InboundAttachmentDownloadRecord | null>;
  getBuffer: (storagePath: string) => Promise<Buffer>;
};

export type GmailInboundAttachmentDownloadResult =
  | {
      ok: true;
      attachment: {
        id: string;
        filename: string;
        contentType: string;
        byteSize: number;
      };
      bytes: Buffer;
    }
  | { ok: false; reason: "NOT_FOUND" };

const defaultDependencies: GmailInboundAttachmentDownloadDependencies = {
  findAttachment: ({ attachmentId, mailboxId }) =>
    prisma.gmailMessageAttachment.findFirst({
      where: {
        id: attachmentId,
        mailboxId,
        state: "AVAILABLE",
        storagePath: { not: null },
      },
      select: {
        id: true,
        filename: true,
        contentType: true,
        byteSize: true,
        storagePath: true,
        state: true,
        mailboxId: true,
        gmailMessageLink: {
          select: { mailboxId: true },
        },
      },
    }),
  getBuffer: (storagePath) => getStorage().getBuffer(storagePath),
};

export async function loadInboundAttachmentForMailbox(
  input: { mailboxId: string; attachmentId: string },
  dependencies: GmailInboundAttachmentDownloadDependencies = defaultDependencies,
): Promise<GmailInboundAttachmentDownloadResult> {
  const row = await dependencies.findAttachment(input);
  if (
    !row
    || row.state !== "AVAILABLE"
    || row.mailboxId !== input.mailboxId
    || row.gmailMessageLink.mailboxId !== input.mailboxId
    || !row.storagePath
  ) {
    return { ok: false, reason: "NOT_FOUND" };
  }

  let bytes: Buffer;
  try {
    bytes = await dependencies.getBuffer(row.storagePath);
  } catch {
    return { ok: false, reason: "NOT_FOUND" };
  }
  if (bytes.byteLength !== row.byteSize) return { ok: false, reason: "NOT_FOUND" };

  return {
    ok: true,
    attachment: {
      id: row.id,
      filename: row.filename,
      contentType: row.contentType,
      byteSize: row.byteSize,
    },
    bytes,
  };
}
