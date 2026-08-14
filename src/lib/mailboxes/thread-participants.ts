export interface ThreadParticipantDisplayInput {
  contactName: string;
  messageCount: number;
  latestAdminReplyAt?: string | null;
  updatedAt?: string | null;
}

export function formatThreadParticipants({
  contactName,
  messageCount,
  latestAdminReplyAt,
  updatedAt,
}: ThreadParticipantDisplayInput): string {
  const contact = contactName.trim() || "Unknown sender";
  if (messageCount <= 1 || !latestAdminReplyAt) return contact;

  const replyAt = Date.parse(latestAdminReplyAt);
  const latestActivityAt = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  if (!Number.isFinite(replyAt) || !Number.isFinite(latestActivityAt) || replyAt >= latestActivityAt) {
    return `me, ${contact}`;
  }
  return `${contact}, me`;
}
