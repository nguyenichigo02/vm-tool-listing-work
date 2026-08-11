import { randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import type { GmailCredentials, GmailMessageMetadata } from "./types";

type TransportFactory = typeof nodemailer.createTransport;

export interface GmailReplyInput {
  credentials: GmailCredentials;
  to: string;
  fromName?: string;
  subject: string;
  text: string;
  html?: string;
  gmailThreadId: string;
  latestExternalMessageId: string;
  references: string[];
  attachments?: Array<{
    filename: string;
    content: Buffer;
    contentType: string;
  }>;
  lookupByMessageId?: (messageId: string) => Promise<GmailMessageMetadata | null>;
  createTransport?: TransportFactory;
  generateMessageId?: () => string;
  readbackAttempts?: number;
  readbackDelayMs?: number;
}

export interface GmailReplyResult {
  rfcMessageId: string;
}

export interface GmailReplyConfirmationInput {
  rfcMessageId: string;
  gmailThreadId: string;
  waitForMessageById: (
    messageId: string,
    options: { attempts: number; delayMs: number },
  ) => Promise<GmailMessageMetadata | null>;
  readbackAttempts?: number;
  readbackDelayMs?: number;
}

export interface GmailReplyConfirmationResult {
  rfcMessageId: string;
  gmailMessageId: string;
  gmailThreadId: string;
  uid: bigint;
  uidValidity: bigint;
  internalDate: Date;
}

function defaultMessageId(): string {
  return `<mockupai-reply-${Date.now()}-${randomUUID()}@mockupai.local>`;
}

function replySubject(subject: string): string {
  const trimmed = subject.trim();
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

function referenceHeader(references: string[], latestExternalMessageId: string): string {
  return [...references.filter(Boolean), latestExternalMessageId].join(" ");
}

export async function sendGmailThreadReply(input: GmailReplyInput): Promise<GmailReplyResult> {
  const messageId = input.generateMessageId?.() ?? defaultMessageId();
  const transport = (input.createTransport ?? nodemailer.createTransport)({
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: input.credentials.email, pass: input.credentials.appPassword },
  });

  try {
    await transport.sendMail({
      from: { name: input.fromName ?? input.credentials.email, address: input.credentials.email },
      to: input.to,
      subject: replySubject(input.subject),
      text: input.text,
      ...(input.html ? { html: input.html } : {}),
      messageId,
      inReplyTo: input.latestExternalMessageId,
      references: referenceHeader(input.references, input.latestExternalMessageId),
      attachments: input.attachments,
    });
  } finally {
    transport.close();
  }

  return { rfcMessageId: messageId };
}

export async function confirmGmailThreadReply(
  input: GmailReplyConfirmationInput,
): Promise<GmailReplyConfirmationResult> {
  const readback = await input.waitForMessageById(input.rfcMessageId, {
    attempts: Math.max(1, input.readbackAttempts ?? 6),
    delayMs: Math.max(0, input.readbackDelayMs ?? 2_000),
  });
  if (!readback) throw new Error("gmail_reply_not_found");
  if (!readback.labels.includes("\\Sent")) throw new Error("gmail_reply_not_in_sent");
  if (readback.gmailThreadId !== input.gmailThreadId) throw new Error("gmail_reply_thread_mismatch");

  return {
    rfcMessageId: input.rfcMessageId,
    gmailMessageId: readback.gmailMessageId,
    gmailThreadId: readback.gmailThreadId,
    uid: readback.uid,
    uidValidity: readback.uidValidity,
    internalDate: readback.internalDate,
  };
}
