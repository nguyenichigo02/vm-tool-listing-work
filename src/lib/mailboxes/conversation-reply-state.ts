export type ConversationReplyState = {
  kind: "REPLIED";
  repliedAt: Date;
};

export function deriveConversationReplyState(input: {
  lastCustomerMessageAt: Date | null;
  latestAdminReplyAt: Date | null;
}): ConversationReplyState | null {
  if (!input.lastCustomerMessageAt || !input.latestAdminReplyAt) return null;
  if (input.latestAdminReplyAt.getTime() < input.lastCustomerMessageAt.getTime()) return null;
  return { kind: "REPLIED", repliedAt: input.latestAdminReplyAt };
}
