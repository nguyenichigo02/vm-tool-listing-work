export interface ConversationCustomerIdentityInput {
  mailboxEmail: string;
  messageFromEmail?: string | null;
  messageSubject?: string | null;
  messageIsOutbound: boolean;
  messageAt: Date;
  lastCustomerMessageAt?: Date | null;
}

const AUTOMATED_SENDER_LOCAL_PART = /(?:^|[._+-])(?:no[._-]?reply|do[._-]?not[._-]?reply|mailer[._-]?daemon|postmaster|notification|notifications|alert|alerts|newsletter)(?:$|[._+-])/i;
const AUTOMATED_SUBJECT = /delivery status notification|mail delivery subsystem|undeliverable|failure notice|returned mail|\bnewsletter\b|\bdev news\b|\bproduct news\b/i;

export function isAutomatedInboundMessage(input: {
  messageFromEmail?: string | null;
  messageSubject?: string | null;
}): boolean {
  const sender = input.messageFromEmail?.trim().toLowerCase() ?? "";
  const localPart = sender.split("@", 1)[0] ?? "";
  const subject = input.messageSubject?.trim() ?? "";
  return AUTOMATED_SENDER_LOCAL_PART.test(localPart) || AUTOMATED_SUBJECT.test(subject);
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
