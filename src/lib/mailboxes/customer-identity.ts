export interface ConversationCustomerIdentityInput {
  mailboxEmail: string;
  messageFromEmail?: string | null;
  messageIsOutbound: boolean;
  messageAt: Date;
  lastCustomerMessageAt?: Date | null;
}

export function shouldRefreshConversationCustomer(
  input: ConversationCustomerIdentityInput,
): boolean {
  if (input.messageIsOutbound) return false;
  const senderEmail = input.messageFromEmail?.trim().toLowerCase();
  const mailboxEmail = input.mailboxEmail.trim().toLowerCase();
  if (!senderEmail || senderEmail === mailboxEmail) return false;
  return !input.lastCustomerMessageAt
    || input.messageAt.getTime() >= input.lastCustomerMessageAt.getTime();
}
