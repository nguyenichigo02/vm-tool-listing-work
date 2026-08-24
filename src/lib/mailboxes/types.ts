export interface GmailCredentials {
  email: string;
  appPassword: string;
}

export interface GmailParsedAttachment {
  partPath: string;
  filename: string;
  contentType: string;
  disposition: "attachment" | "inline" | null;
  contentId: string | null;
  bytes: Buffer;
}

export interface GmailMessageMetadata {
  uid: bigint;
  uidValidity: bigint;
  gmailMessageId: string;
  gmailThreadId: string;
  rfcMessageId: string | null;
  internalDate: Date;
  subject?: string;
  fromEmail?: string;
  fromName?: string;
  toEmail?: string;
  toName?: string;
  flags: string[];
  labels: string[];
  sourceFolder?: "INBOX" | "SENT";
  body?: string;
  contentType?: string;
  attachments?: GmailParsedAttachment[];
}

export type ArchiveResult =
  | {
      outcome: "ARCHIVED";
      matched: number;
      mutationApplied: true;
    }
  | {
      outcome: "ALREADY_ARCHIVED";
      matched: 0;
      mutationApplied: false;
    }
  | {
      outcome: "THREAD_NOT_FOUND";
      matched: 0;
      mutationApplied: false;
    };

export interface GmailLabelDescriptor {
  name: string;
  normalizedName: string;
  type: "USER" | "INBOX" | "SENT" | "IMPORTANT" | "STARRED";
  mutable: boolean;
}

export interface GmailScanResult {
  uidValidity: bigint;
  messages: GmailMessageMetadata[];
}
