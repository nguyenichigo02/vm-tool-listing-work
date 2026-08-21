export interface ComposerAttachmentForThread {
  id: string;
  gmailMessageId: string | null;
  filename: string;
  byteSize: number;
  storagePath: string;
}

export interface GmailThreadAttachment {
  id: string;
  filename: string;
  size: string;
  url: string;
}

export function groupComposerAttachmentsByMessageId(
  attachments: readonly ComposerAttachmentForThread[],
  getPublicUrl: (storagePath: string) => string,
): Map<string, GmailThreadAttachment[]> {
  const grouped = new Map<string, GmailThreadAttachment[]>();

  for (const attachment of attachments) {
    const gmailMessageId = attachment.gmailMessageId?.trim();
    if (!gmailMessageId) continue;

    const current = grouped.get(gmailMessageId) ?? [];
    current.push({
      id: attachment.id,
      filename: attachment.filename,
      size: String(attachment.byteSize),
      url: getPublicUrl(attachment.storagePath),
    });
    grouped.set(gmailMessageId, current);
  }

  return grouped;
}
