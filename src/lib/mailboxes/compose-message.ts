export const COMPOSE_MAX_ATTACHMENTS = 10;
export const COMPOSE_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const COMPOSE_MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseComposeRecipients(value: string): string[] {
  const seen = new Set<string>();
  const recipients: string[] = [];
  for (const candidate of value.split(/[;,\s]+/)) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const key = trimmed.toLocaleLowerCase("en-US");
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push(trimmed);
  }
  return recipients;
}

export function invalidComposeRecipient(recipients: readonly string[]): string | null {
  return recipients.find((recipient) => !EMAIL_ADDRESS_PATTERN.test(recipient)) ?? null;
}

export function composeAttachmentError(
  files: readonly Pick<File, "name" | "size">[],
): string | null {
  if (files.length > COMPOSE_MAX_ATTACHMENTS) {
    return `Attach up to ${COMPOSE_MAX_ATTACHMENTS} files.`;
  }
  const oversized = files.find((file) => file.size > COMPOSE_MAX_ATTACHMENT_BYTES);
  if (oversized) return `${oversized.name || "Attachment"} must be 15MB or smaller.`;
  if (files.some((file) => file.size <= 0)) return "Attachments cannot be empty.";
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > COMPOSE_MAX_TOTAL_ATTACHMENT_BYTES) {
    return "Attachments must total 25MB or less.";
  }
  return null;
}
