export interface ComposerAttachmentForThread {
  id: string;
  gmailMessageId: string | null;
  filename: string;
  contentType: string;
  byteSize: number;
  storagePath: string;
}

export interface InboundAttachmentForThread {
  id: string;
  gmailMessageId: string | null;
  filename: string;
  contentType: string;
  byteSize: number;
}

export interface GmailThreadAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: string;
  url: string;
}

function appendAttachment(
  grouped: Map<string, GmailThreadAttachment[]>,
  gmailMessageId: string | null,
  attachment: GmailThreadAttachment,
) {
  const messageId = gmailMessageId?.trim();
  if (!messageId) return;

  const current = grouped.get(messageId) ?? [];
  current.push(attachment);
  grouped.set(messageId, current);
}

export function groupComposerAttachmentsByMessageId(
  attachments: readonly ComposerAttachmentForThread[],
  getPublicUrl: (storagePath: string) => string,
): Map<string, GmailThreadAttachment[]> {
  const grouped = new Map<string, GmailThreadAttachment[]>();

  for (const attachment of attachments) {
    appendAttachment(grouped, attachment.gmailMessageId, {
      id: attachment.id,
      filename: attachment.filename,
      contentType: attachment.contentType,
      size: String(attachment.byteSize),
      url: getPublicUrl(attachment.storagePath),
    });
  }

  return grouped;
}

export function groupInboundAttachmentsByMessageId(
  attachments: readonly InboundAttachmentForThread[],
  getAuthenticatedUrl: (attachmentId: string) => string,
): Map<string, GmailThreadAttachment[]> {
  const grouped = new Map<string, GmailThreadAttachment[]>();

  for (const attachment of attachments) {
    appendAttachment(grouped, attachment.gmailMessageId, {
      id: attachment.id,
      filename: attachment.filename,
      contentType: attachment.contentType,
      size: String(attachment.byteSize),
      url: getAuthenticatedUrl(attachment.id),
    });
  }

  return grouped;
}

export function mergeThreadAttachmentsByMessageId(
  ...maps: ReadonlyMap<string, GmailThreadAttachment[]>[]
): Map<string, GmailThreadAttachment[]> {
  const merged = new Map<string, GmailThreadAttachment[]>();
  for (const map of maps) {
    for (const [gmailMessageId, attachments] of map) {
      const current = merged.get(gmailMessageId) ?? [];
      const seen = new Set(current.map(attachmentIdentity));
      for (const attachment of attachments) {
        const identity = attachmentIdentity(attachment);
        if (seen.has(identity)) continue;
        current.push(attachment);
        seen.add(identity);
      }
      merged.set(gmailMessageId, current);
    }
  }
  return merged;
}

function attachmentIdentity(attachment: GmailThreadAttachment): string {
  return [
    attachment.filename.normalize("NFKC").trim().toLowerCase(),
    attachment.contentType.trim().toLowerCase(),
    attachment.size,
  ].join("\u0000");
}
