import type { Prisma } from "@prisma/client";

export type ConversationLabelType = "USER" | "INBOX" | "SENT" | "IMPORTANT" | "STARRED";

export function conversationListOrderBy(
  labelType?: ConversationLabelType,
): Prisma.MailboxConversationOrderByWithRelationInput[] {
  const primary = labelType === "SENT"
    ? { lastActivityAt: { sort: "desc" as const, nulls: "last" as const } }
    : { lastCustomerMessageAt: { sort: "desc" as const, nulls: "last" as const } };

  return [primary, { createdAt: "desc" }, { id: "desc" }];
}
