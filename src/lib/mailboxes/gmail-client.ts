import { ImapFlow } from "imapflow";
import type { FetchMessageObject, FetchQueryObject, ImapFlowOptions, ListResponse, SearchObject } from "imapflow";
import type {
  ArchiveResult,
  GmailCredentials,
  GmailLabelDescriptor,
  GmailMessageMetadata,
  GmailParsedAttachment,
  GmailScanResult,
} from "./types";

type GmailImapClient = Pick<
  ImapFlow,
  | "capabilities"
  | "mailbox"
  | "connect"
  | "logout"
  | "on"
  | "status"
  | "getMailboxLock"
  | "search"
  | "fetchAll"
  | "fetchOne"
  | "list"
  | "mailboxCreate"
  | "mailboxRename"
  | "mailboxDelete"
  | "messageFlagsAdd"
  | "messageFlagsRemove"
  | "messageMove"
  | "messageCopy"
> & {
  authenticated: ImapFlow["authenticated"];
  usable: ImapFlow["usable"];
  close?: ImapFlow["close"];
};

export type GmailImapFactory = (options: ImapFlowOptions) => GmailImapClient;

export interface GmailMessageWaitOptions {
  attempts?: number;
  delayMs?: number;
}

const DEFAULT_ALL_MAIL = "[Gmail]/All Mail";
const PROTECTED_NAMES = new Set(["inbox", "important", "starred"]);
const HIDDEN_SPECIAL_USES = new Set(["\\All", "\\Junk", "\\Trash", "\\Drafts", "\\Archive"]);
const FETCH_METADATA: FetchQueryObject = {
  uid: true,
  flags: true,
  labels: true,
  threadId: true,
  envelope: true,
  headers: ["message-id"],
  internalDate: true,
};
const FETCH_THREAD_MESSAGE: FetchQueryObject = {
  ...FETCH_METADATA,
  source: true,
};
const GMAIL_CONNECTION_TIMEOUT_MS = 30_000;
const GMAIL_SOCKET_TIMEOUT_MS = 120_000;
export const GMAIL_OPERATION_TIMEOUT_MS = Number(process.env.GMAIL_OPERATION_TIMEOUT_MS ?? 180_000);
const GMAIL_FETCH_BATCH_SIZE = Number(process.env.GMAIL_FETCH_BATCH_SIZE ?? 20);
const GMAIL_SCAN_MESSAGE_LIMIT = Number(process.env.GMAIL_SCAN_MESSAGE_LIMIT ?? 20);
const MAILBOX_LOCK_ACQUIRE_TIMEOUT_MS = 10_000;

type GmailOperationTiming = {
  connectMs?: number;
  lockMs?: number;
  searchMs?: number;
  storeMs?: number;
  operationMs?: number;
  logoutMs?: number;
};

function headerSearch(field: string, value: string): SearchObject {
  return { header: [field, value] } as unknown as SearchObject;
}

function gmailRawSearch(value: string): SearchObject {
  return { gmailRaw: value } as unknown as SearchObject;
}

function normalizeLabelName(name: string): string {
  return name.normalize("NFKC").trim().toLocaleLowerCase("en-US");
}

function isInboxLabel(name: string): boolean {
  const normalized = normalizeLabelName(name);
  return normalized === "inbox" || normalized === "\\inbox";
}

function isSpamLabel(name: string): boolean {
  const normalized = normalizeLabelName(name);
  return normalized === "spam" || normalized === "\\spam" || normalized === "[gmail]/spam";
}

function assertMutableLabel(name: string): void {
  if (!name.trim() || name.startsWith("\\") || PROTECTED_NAMES.has(normalizeLabelName(name))) {
    throw new Error("gmail_system_label_read_only");
  }
}

function parseMessageId(headers?: Buffer): string | null {
  if (!headers) return null;
  return headers.toString("utf8").match(/^message-id:\s*(.+?)\s*$/im)?.[1] ?? null;
}

function parseSourceMessageId(source?: Buffer): string | null {
  if (!source) return null;
  return headerValue(splitMessage(source.toString("utf8")).headerText, "message-id");
}

function splitMessage(raw: string): { headerText: string; body: string } {
  const separator = raw.match(/\r?\n\r?\n/);
  if (!separator) return { headerText: "", body: raw };
  return {
    headerText: raw.slice(0, separator.index),
    body: raw.slice((separator.index ?? 0) + separator[0].length),
  };
}

function unfoldHeaderText(headerText: string): string {
  return headerText.replace(/\r?\n[ \t]+/g, " ");
}

function headerValue(headerText: string, name: string): string | null {
  return unfoldHeaderText(headerText).match(new RegExp(`^${name}:\\s*(.+?)\\s*$`, "im"))?.[1] ?? null;
}

function contentTypeFrom(headerText: string): string {
  return headerValue(headerText, "content-type")?.split(";")[0]?.trim().toLowerCase() || "text/plain";
}

function charsetFrom(headerText: string): BufferEncoding {
  const charset = headerValue(headerText, "content-type")?.match(/charset="?([^";]+)"?/i)?.[1]?.toLowerCase();
  if (charset === "iso-8859-1" || charset === "latin1" || charset === "windows-1252") return "latin1";
  return "utf8";
}

function contentTransferEncodingFrom(headerText: string): string {
  return headerValue(headerText, "content-transfer-encoding")?.trim().toLowerCase() || "7bit";
}

function boundaryFrom(headerText: string): string | null {
  return headerValue(headerText, "content-type")?.match(/boundary="?([^";]+)"?/i)?.[1] ?? null;
}

function decodeQuotedPrintableBytes(input: string): Buffer {
  const chunks: Buffer[] = [];
  const normalized = input.replace(/=\r?\n/g, "");
  let text = "";
  const flushText = () => {
    if (!text) return;
    chunks.push(Buffer.from(text, "utf8"));
    text = "";
  };
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized[index] === "=" && /^[0-9a-f]{2}$/i.test(normalized.slice(index + 1, index + 3))) {
      flushText();
      chunks.push(Buffer.from([parseInt(normalized.slice(index + 1, index + 3), 16)]));
      index += 2;
    } else {
      text += normalized[index];
    }
  }
  flushText();
  return Buffer.concat(chunks);
}

function decodeMimeBodyBytes(body: string, encoding: string): Buffer {
  if (encoding === "base64") {
    return Buffer.from(body.replace(/\s/g, ""), "base64");
  }
  if (encoding === "quoted-printable") return decodeQuotedPrintableBytes(body);
  return Buffer.from(body, "utf8");
}

type ParsedMimePart = {
  body: string;
  contentType: string;
  inlineImages: Map<string, { contentType: string; bytes: Buffer }>;
  attachments: GmailParsedAttachment[];
};

type ParseMimeOptions = {
  // Metadata scans do not need image bytes; detail fetches opt in for rendering.
  resolveInlineImages?: boolean;
  extractAttachments?: boolean;
};

function mimeParameter(value: string | null, name: string): string | null {
  if (!value) return null;
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const extended = value.match(new RegExp(`(?:^|;)\\s*${escapedName}\\*\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i"));
  const regular = value.match(new RegExp(`(?:^|;)\\s*${escapedName}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i"));
  const raw = extended?.[1] ?? extended?.[2] ?? regular?.[1] ?? regular?.[2];
  if (!raw) return null;
  const extendedValue = extended ? raw.replace(/^[^']*''/, "") : raw;
  try {
    return decodeURIComponent(extendedValue);
  } catch {
    return extendedValue;
  }
}

function decodeMimeFilename(value: string | null): string | null {
  if (!value) return null;
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]+)\?=/gi, (_match, charset: string, encoding: string, encoded: string) => {
    try {
      if (encoding.toLowerCase() === "b") {
        return Buffer.from(encoded, "base64").toString(charset.toLowerCase() === "iso-8859-1" ? "latin1" : "utf8");
      }
      const bytes = encoded.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_hex, pair: string) =>
        String.fromCharCode(parseInt(pair, 16)),
      );
      return Buffer.from(bytes, "latin1").toString(charset.toLowerCase() === "iso-8859-1" ? "latin1" : "utf8");
    } catch {
      return encoded;
    }
  }).trim() || null;
}

function contentDispositionFrom(headerText: string): "attachment" | "inline" | null {
  const value = headerValue(headerText, "content-disposition")?.trim().toLowerCase();
  if (value?.startsWith("attachment")) return "attachment";
  if (value?.startsWith("inline")) return "inline";
  return null;
}

function filenameFromMimeHeaders(headerText: string): string | null {
  const disposition = headerValue(headerText, "content-disposition");
  const contentType = headerValue(headerText, "content-type");
  return decodeMimeFilename(
    mimeParameter(disposition, "filename") ?? mimeParameter(contentType, "name"),
  );
}

function fallbackAttachmentFilename(partPath: string): string {
  return `attachment-${partPath || "1"}`;
}

function normalizeContentId(value: string | null): string | null {
  if (!value) return null;
  const withoutBrackets = value.trim().replace(/^<|>$/g, "").replace(/^cid:/i, "").trim();
  if (!withoutBrackets) return null;
  try {
    return decodeURIComponent(withoutBrackets).toLowerCase();
  } catch {
    return withoutBrackets.toLowerCase();
  }
}

function rewriteInlineCidImages(
  body: string,
  inlineImages: Map<string, { contentType: string; bytes: Buffer }>,
): string {
  if (inlineImages.size === 0) return body;
  return body.replace(/cid:([^\s"'<>]+)/gi, (reference, rawContentId: string) => {
    const image = inlineImages.get(normalizeContentId(rawContentId) ?? "");
    return image
      // Data URLs keep the rendered body self-contained; no unauthenticated CID endpoint is needed.
      ? `data:${image.contentType};base64,${image.bytes.toString("base64")}`
      : reference;
  });
}

function parseMimePart(
  headerText: string,
  body: string,
  depth = 0,
  options: ParseMimeOptions = {},
  partPath = "",
): ParsedMimePart {
  const contentType = contentTypeFrom(headerText);
  if (!contentType.startsWith("multipart/") || depth > 8) {
    const transferEncoding = contentTransferEncodingFrom(headerText);
    const isImagePart = contentType.startsWith("image/");
    const contentId = normalizeContentId(headerValue(headerText, "content-id"));
    const disposition = contentDispositionFrom(headerText);
    const filename = filenameFromMimeHeaders(headerText);
    const isAttachment = options.extractAttachments && (disposition === "attachment" || Boolean(filename));
    const shouldDecodeBytes = !isImagePart
      || (options.resolveInlineImages && Boolean(contentId))
      || Boolean(isAttachment);
    const decodedBytes = shouldDecodeBytes
      ? decodeMimeBodyBytes(body, transferEncoding)
      : Buffer.alloc(0);
    const inlineImages = new Map<string, { contentType: string; bytes: Buffer }>();
    if (options.resolveInlineImages && isImagePart && contentId) {
      inlineImages.set(contentId, { contentType, bytes: decodedBytes });
    }
    const attachments = isAttachment
      ? [{
          partPath: partPath || "1",
          filename: filename || fallbackAttachmentFilename(partPath),
          contentType,
          disposition,
          contentId,
          bytes: decodedBytes,
        }]
      : [];
    return {
      body: isImagePart || isAttachment
        ? ""
        : (transferEncoding === "base64" || transferEncoding === "quoted-printable"
          ? decodedBytes.toString(charsetFrom(headerText))
          : body).trim(),
      contentType,
      inlineImages,
      attachments,
    };
  }

  const boundary = boundaryFrom(headerText);
  if (!boundary) {
    return { body: body.trim(), contentType: "text/plain", inlineImages: new Map(), attachments: [] };
  }

  const parts = body
    .split(`--${boundary}`)
    .map((part) => part.replace(/^--\s*/, "").trim())
    .filter(Boolean)
    .map((part, index) => {
      const parsed = splitMessage(part);
      const childPath = partPath ? `${partPath}.${index + 1}` : String(index + 1);
      return parseMimePart(parsed.headerText, parsed.body, depth + 1, options, childPath);
    });
  const inlineImages = new Map<string, { contentType: string; bytes: Buffer }>();
  const attachments: GmailParsedAttachment[] = [];
  for (const part of parts) {
    for (const [contentId, image] of part.inlineImages) inlineImages.set(contentId, image);
    attachments.push(...part.attachments);
  }
  const readable = parts.find((part) => part.contentType === "text/html")
    ?? parts.find((part) => part.contentType === "text/plain");
  const readableBody = readable?.body.trim() ?? parts[0]?.body.trim() ?? body.trim();
  return {
    body: options.resolveInlineImages && readable?.contentType === "text/html"
      ? rewriteInlineCidImages(readableBody, inlineImages)
      : readableBody,
    contentType: readable?.contentType ?? parts[0]?.contentType ?? "text/plain",
    inlineImages,
    attachments,
  };
}

function parseBody(source?: Buffer, options?: ParseMimeOptions): {
  body: string;
  contentType: string;
  attachments: GmailParsedAttachment[];
} {
  if (!source) return { body: "", contentType: "text/plain", attachments: [] };
  const raw = source.toString("utf8");
  const { headerText, body } = splitMessage(raw);
  return parseMimePart(headerText, body, 0, options);
}

function toMetadata(message: FetchMessageObject, uidValidity: bigint): GmailMessageMetadata {
  if (!message.emailId || !message.threadId) throw new Error("gmail_metadata_incomplete");
  const sender = message.envelope?.from?.[0];
  const recipient = message.envelope?.to?.[0];
  const parsed = message.source ? parseBody(message.source, { extractAttachments: true }) : null;
  return {
    uid: BigInt(message.uid),
    uidValidity,
    gmailMessageId: message.emailId,
    gmailThreadId: message.threadId,
    rfcMessageId: parseMessageId(message.headers),
    internalDate: new Date(message.internalDate ?? 0),
    subject: message.envelope?.subject || undefined,
    fromEmail: sender?.address || undefined,
    fromName: sender?.name || undefined,
    toEmail: recipient?.address || undefined,
    toName: recipient?.name || undefined,
    flags: [...(message.flags ?? [])],
    labels: [...(message.labels ?? [])],
    ...(parsed ? { body: parsed.body, contentType: parsed.contentType, attachments: parsed.attachments } : {}),
  };
}

function compactMetadata(messages: FetchMessageObject[], uidValidity: bigint): GmailMessageMetadata[] {
  const result: GmailMessageMetadata[] = [];
  for (const message of messages) {
    try {
      result.push(toMetadata(message, uidValidity));
    } catch (error) {
      if (error instanceof Error && error.message === "gmail_metadata_incomplete") {
        console.warn(`[Gmail] Skipping message with incomplete metadata uid=${message.uid ?? "unknown"}`);
        continue;
      }
      throw error;
    }
  }
  return result;
}

async function fetchAllInBatches(
  connection: GmailImapClient,
  uids: number[],
  query: FetchQueryObject,
): Promise<FetchMessageObject[]> {
  const result: FetchMessageObject[] = [];
  for (let index = 0; index < uids.length; index += GMAIL_FETCH_BATCH_SIZE) {
    result.push(...await connection.fetchAll(uids.slice(index, index + GMAIL_FETCH_BATCH_SIZE), query, { uid: true }));
  }
  return result;
}

function newestUids(uids: number[], limit = GMAIL_SCAN_MESSAGE_LIMIT): number[] {
  const sorted = [...uids].sort((left, right) => left - right);
  return limit > 0 ? sorted.slice(-limit) : sorted;
}

function scanUids(uids: number[], limit = GMAIL_SCAN_MESSAGE_LIMIT, oldestFirst = false): number[] {
  if (!oldestFirst) return newestUids(uids, limit);
  const sorted = [...uids].sort((left, right) => left - right);
  return limit > 0 ? sorted.slice(0, limit) : sorted;
}

function systemDescriptor(mailbox: Pick<ListResponse, "path" | "specialUse">): GmailLabelDescriptor | null {
  const lowerPath = mailbox.path.toLocaleLowerCase("en-US");
  if (mailbox.specialUse === "\\Inbox" || lowerPath === "inbox") return { name: "INBOX", normalizedName: "inbox", type: "INBOX", mutable: false };
  if (mailbox.specialUse === "\\Sent" || lowerPath.endsWith("/sent") || lowerPath === "sent") return { name: "SENT", normalizedName: "sent", type: "SENT", mutable: false };
  if (mailbox.specialUse === "\\Important" || lowerPath.endsWith("/important")) return { name: "IMPORTANT", normalizedName: "important", type: "IMPORTANT", mutable: false };
  if (mailbox.specialUse === "\\Flagged" || lowerPath.endsWith("/starred")) return { name: "STARRED", normalizedName: "starred", type: "STARRED", mutable: false };
  return null;
}

export function createGmailAdapter(
  credentials: GmailCredentials,
  createClient: GmailImapFactory = (options) => new ImapFlow(options),
  adapterOptions: { onConnectionClose?: () => void } = {},
) {
  let activeConnection: GmailImapClient | null = null;

  function client(): GmailImapClient {
    return createClient({
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      auth: { user: credentials.email, pass: credentials.appPassword },
      logger: false,
      connectionTimeout: GMAIL_CONNECTION_TIMEOUT_MS,
      greetingTimeout: GMAIL_CONNECTION_TIMEOUT_MS,
      socketTimeout: GMAIL_SOCKET_TIMEOUT_MS,
    });
  }

  async function withClient<T>(
    operation: (connection: GmailImapClient) => Promise<T>,
    options: { operationName?: string; timing?: GmailOperationTiming } = {},
  ): Promise<T> {
    const connection = client();
    activeConnection = connection;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    connection.on("error", () => undefined);
    const connectStartedAt = Date.now();
    try {
      await connection.connect();
      if (options.timing) options.timing.connectMs = Date.now() - connectStartedAt;
      if (!connection.capabilities.has("X-GM-EXT-1")) throw new Error("gmail_extension_missing");
      const operationStartedAt = Date.now();
      const result = await Promise.race([
        operation(connection),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("gmail_operation_timeout")), GMAIL_OPERATION_TIMEOUT_MS);
        }),
      ]);
      if (options.timing) options.timing.operationMs = Date.now() - operationStartedAt;
      return result;
    } finally {
      if (activeConnection === connection) activeConnection = null;
      if (timeout) clearTimeout(timeout);
      const logoutStartedAt = Date.now();
      if (connection.usable || connection.authenticated) {
        try { await connection.logout(); } catch { /* connection may already be closed */ }
      }
      if (options.timing) {
        options.timing.logoutMs = Date.now() - logoutStartedAt;
        if (options.operationName) {
          console.log(
            `[Gmail] ${options.operationName}_timing connectMs=${options.timing.connectMs ?? 0} lockMs=${options.timing.lockMs ?? 0} searchMs=${options.timing.searchMs ?? 0} storeMs=${options.timing.storeMs ?? 0} operationMs=${options.timing.operationMs ?? 0} logoutMs=${options.timing.logoutMs}`,
          );
        }
      }
    }
  }

  async function closeActiveConnection(): Promise<void> {
    const connection = activeConnection;
    activeConnection = null;
    if (!connection) return;
    try {
      if (connection.close) await connection.close();
      else if (connection.usable || connection.authenticated) await connection.logout();
    } catch {
      // The operation is already fenced; the normal withClient cleanup will finish if needed.
    } finally {
      adapterOptions.onConnectionClose?.();
    }
  }

  function normalizedRfcMessageId(rfcMessageId: string): string {
    const messageId = rfcMessageId.trim().replace(/^<|>$/g, "");
    if (!messageId || /[\r\n]/.test(messageId)) throw new Error("gmail_message_id_required");
    return messageId;
  }

  async function lookupMessageById(
    connection: GmailImapClient,
    messageId: string,
  ): Promise<GmailMessageMetadata | null> {
    const uids = await connection.search(gmailRawSearch(`rfc822msgid:${messageId}`), { uid: true });
    const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
    if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
    if (!uids || uids.length === 0) return null;
    if (uids.length > 1) throw new Error("gmail_message_id_not_unique");
    const fetched = await connection.fetchAll(uids, FETCH_METADATA, { uid: true });
    if (fetched.length !== 1) return null;
    return compactMetadata(fetched, uidValidity)[0] ?? null;
  }

  async function withAllMail<T>(operation: (connection: GmailImapClient) => Promise<T>): Promise<T> {
    return withClient(async (connection) => {
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path
        ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail, { readOnly: true });
      try {
        return await operation(connection);
      } finally {
        lock.release();
      }
    });
  }

  async function fetchLocked(
    connection: GmailImapClient,
    mailboxName: string,
    range: string | number[],
  ): Promise<GmailScanResult> {
    const lock = await connection.getMailboxLock(mailboxName);
    try {
      const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
      if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
      const fetched = Array.isArray(range)
        ? await fetchAllInBatches(connection, range, FETCH_THREAD_MESSAGE)
        : await connection.fetchAll(range, FETCH_THREAD_MESSAGE, { uid: true });
      return {
        uidValidity,
        messages: compactMetadata(fetched, uidValidity).sort((a, b) => Number(a.uid - b.uid)),
      };
    } finally {
      lock.release();
    }
  }

  async function mutateLabel(uids: number[], label: string, add: boolean): Promise<void> {
    assertMutableLabel(label);
    await withClient(async (connection) => {
      const lock = await connection.getMailboxLock("INBOX");
      try {
        const method = add ? connection.messageFlagsAdd.bind(connection) : connection.messageFlagsRemove.bind(connection);
        await method(uids, [label], { uid: true, useLabels: true });
        for (const uid of uids) {
          const readback = await connection.fetchOne(String(uid), { flags: true, labels: true }, { uid: true });
          if (!readback || Boolean(readback.labels?.has(label)) !== add) {
            throw new Error("gmail_readback_mismatch");
          }
        }
      } finally {
        lock.release();
      }
    });
  }

  async function mutateThreadLabel(gmailThreadId: string, label: string, add: boolean): Promise<void> {
    assertMutableLabel(label);
    if (!gmailThreadId) throw new Error("gmail_thread_id_required");
    await withClient(async (connection) => {
      const allMail =
        (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path
        ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        if (!uids || uids.length === 0) return;
        const numericUids = uids.map(Number);
        const method = add ? connection.messageFlagsAdd.bind(connection) : connection.messageFlagsRemove.bind(connection);
        await method(numericUids, [label], { uid: true, useLabels: true });
      } finally {
        lock.release();
      }
    });
  }

  async function updateSeenState(
    connection: GmailImapClient,
    mailboxName: string,
    uids: number[],
    seen: boolean,
  ): Promise<void> {
    if (uids.length === 0) return;
    const lock = await connection.getMailboxLock(mailboxName);
    try {
      if (seen) {
        await connection.messageFlagsAdd(uids, ["\\Seen"], { uid: true });
      } else {
        await connection.messageFlagsRemove(uids, ["\\Seen"], { uid: true });
      }
      for (const uid of uids) {
        const readback = await connection.fetchOne(String(uid), { flags: true }, { uid: true });
        const isSeen = readback !== false && Boolean(readback.flags?.has("\\Seen"));
        if (!readback || isSeen !== seen) {
          throw new Error("gmail_seen_readback_mismatch");
        }
      }
    } finally {
      lock.release();
    }
  }

  return {
    closeActiveConnection,
    probe: () => withClient(async () => ({ ok: true as const })),

    fetchInboxByUids: (uids: bigint[]) => withClient(async (connection) => {
      if (uids.length === 0) {
        const lock = await connection.getMailboxLock("INBOX");
        try {
          const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
          if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
          return { uidValidity, messages: [] };
        } finally {
          lock.release();
        }
      }
      const result = await fetchLocked(connection, "INBOX", uids.map((uid) => Number(uid)));
      return { ...result, messages: result.messages.map((message) => ({ ...message, sourceFolder: "INBOX" as const })) };
    }),

    scanInbox: (input: { initialSyncAfter: Date; lastCommittedUid: bigint; limit?: number | null; oldestFirst?: boolean }) => withClient(async (connection) => {
      const lock = await connection.getMailboxLock("INBOX");
      try {
        const uids = await connection.search({ since: input.initialSyncAfter }, { uid: true });
        const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
        if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
        if (!uids || uids.length === 0) return { uidValidity, messages: [], recentInboxUids: [] as bigint[] };
        const sortedUids = [...uids].sort((left, right) => left - right);
        const recentInboxUids = sortedUids.slice(-50).map((uid) => BigInt(uid));
        const oldestFirst = input.oldestFirst ?? input.lastCommittedUid > BigInt(0);
        const currentUids = scanUids(
          sortedUids.filter((uid) => BigInt(uid) > input.lastCommittedUid),
          input.limit === null ? 0 : input.limit ?? GMAIL_SCAN_MESSAGE_LIMIT,
          oldestFirst,
        );
        if (currentUids.length === 0) return { uidValidity, messages: [], recentInboxUids };
        const messages = await fetchAllInBatches(connection, currentUids, FETCH_THREAD_MESSAGE);
        return {
          uidValidity,
          recentInboxUids,
          messages: compactMetadata(messages, uidValidity)
            .map((message) => ({ ...message, sourceFolder: "INBOX" as const }))
            .sort((a, b) => Number(a.uid - b.uid)),
        };
      } finally {
        lock.release();
      }
    }),

    scanSent: (input: { initialSyncAfter: Date; lastCommittedUid?: bigint; limit?: number | null; oldestFirst?: boolean }) => withClient(async (connection) => {
      const sentPath = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\Sent")?.path ?? "[Gmail]/Sent Mail";
      const lock = await connection.getMailboxLock(sentPath);
      try {
        const uids = await connection.search({ since: input.initialSyncAfter }, { uid: true });
        const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
        if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
        if (!uids || uids.length === 0) return { uidValidity, messages: [] };
        const messages = await fetchAllInBatches(
          connection,
          scanUids(
            uids.filter((uid) => BigInt(uid) > (input.lastCommittedUid ?? BigInt(0))),
            input.limit === null ? 0 : input.limit ?? GMAIL_SCAN_MESSAGE_LIMIT,
            input.oldestFirst,
          ),
          FETCH_THREAD_MESSAGE,
        );
        return {
          uidValidity,
          messages: compactMetadata(messages, uidValidity)
            .map((message) => ({
              ...message,
              sourceFolder: "SENT" as const,
              labels: [...new Set([...message.labels, "sent"])],
            }))
            .sort((a, b) => Number(a.uid - b.uid)),
        };
      } finally {
        lock.release();
      }
    }),

    listVisibleLabels: () => withClient(async (connection) => {
      const mailboxes = await connection.list();
      const system = new Map<string, GmailLabelDescriptor>();
      const user: GmailLabelDescriptor[] = [];
      for (const mailbox of mailboxes) {
        const descriptor = systemDescriptor(mailbox);
        if (descriptor) {
          system.set(descriptor.type, descriptor);
        } else if (
          !mailbox.specialUse
          && mailbox.path !== "[Gmail]"
          && !mailbox.path.startsWith("[Gmail]/")
        ) {
          user.push({ name: mailbox.path, normalizedName: normalizeLabelName(mailbox.path), type: "USER", mutable: true });
        } else if (!HIDDEN_SPECIAL_USES.has(mailbox.specialUse ?? "")) {
          continue;
        }
      }
      return (["INBOX", "SENT", "IMPORTANT", "STARRED"] as const)
        .map((type) => system.get(type))
        .filter((label): label is GmailLabelDescriptor => Boolean(label))
        .concat(user.sort((a, b) => a.name.localeCompare(b.name)));
    }),

    createLabel: (name: string) => { assertMutableLabel(name); return withClient(async (connection) => connection.mailboxCreate(name)); },
    renameLabel: (oldName: string, newName: string) => { assertMutableLabel(oldName); assertMutableLabel(newName); return withClient(async (connection) => connection.mailboxRename(oldName, newName)); },
    deleteLabel: (name: string) => { assertMutableLabel(name); return withClient(async (connection) => connection.mailboxDelete(name)); },
    assignLabel: (uids: number[], label: string) => mutateLabel(uids, label, true),
    unassignLabel: (uids: number[], label: string) => mutateLabel(uids, label, false),
    assignLabelToThread: (gmailThreadId: string, label: string) => mutateThreadLabel(gmailThreadId, label, true),
    unassignLabelFromThread: (gmailThreadId: string, label: string) => mutateThreadLabel(gmailThreadId, label, false),
    markThreadRead: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      let unreadThreadUids: number[] = [];
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
        if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
        if (!uids || uids.length === 0) return;
        const fetched = await connection.fetchAll(uids, FETCH_METADATA, { uid: true });
        unreadThreadUids = fetched
          .filter((message) => ![...(message.flags ?? [])].includes("\\Seen"))
          .map((message) => Number(message.uid));
      } finally {
        lock.release();
      }
      await updateSeenState(connection, allMail, unreadThreadUids, true);
    }),

    markThreadUnread: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      let seenThreadUids: number[] = [];
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
        if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
        if (!uids || uids.length === 0) return;
        const fetched = await connection.fetchAll(uids, FETCH_METADATA, { uid: true });
        seenThreadUids = fetched
          .filter((message) => [...(message.flags ?? [])].includes("\\Seen"))
          .map((message) => Number(message.uid));
      } finally {
        lock.release();
      }
      await updateSeenState(connection, allMail, seenThreadUids, false);
    }),

    reportThreadSpam: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        if (!uids || uids.length === 0) return;
        const fetched = await connection.fetchAll(uids, FETCH_METADATA, { uid: true });
        const threadUids = fetched.map((message) => Number(message.uid));
        const inboxUids = fetched
          .filter((message) => [...(message.labels ?? [])].some((label) => isInboxLabel(label)))
          .map((message) => Number(message.uid));

        if (threadUids.length > 0) {
          await connection.messageFlagsAdd(threadUids, ["\\Spam"], { uid: true, useLabels: true });
        }
        if (inboxUids.length > 0) {
          await connection.messageFlagsRemove(inboxUids, ["\\Inbox"], { uid: true, useLabels: true });
        }
      } finally {
        lock.release();
      }
    }),

    archiveThread: (gmailThreadId: string): Promise<ArchiveResult> => {
      const timing: GmailOperationTiming = {};
      return withClient(async (connection) => {
        if (!gmailThreadId) throw new Error("gmail_thread_id_required");
        const allMail =
          (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path
          ?? DEFAULT_ALL_MAIL;
        const lockStartedAt = Date.now();
        const lock = await connection.getMailboxLock("INBOX", { acquireTimeout: MAILBOX_LOCK_ACQUIRE_TIMEOUT_MS });
        timing.lockMs = (timing.lockMs ?? 0) + Date.now() - lockStartedAt;
        try {
          const searchStartedAt = Date.now();
          const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
          timing.searchMs = (timing.searchMs ?? 0) + Date.now() - searchStartedAt;
          if (uids && uids.length > 0) {
            const storeStartedAt = Date.now();
            // Gmail IMAP ignores `STORE -X-GM-LABELS (\Inbox)` while INBOX is selected;
            // moving the thread from INBOX to [Gmail]/All Mail reliably archives it in Gmail
            // while keeping all custom labels and never moving it to Trash.
            const moved = await connection.messageMove(uids, allMail, { uid: true });
            timing.storeMs = (timing.storeMs ?? 0) + Date.now() - storeStartedAt;
            if (!moved) throw new Error("gmail_archive_mutation_not_applied");
            return { outcome: "ARCHIVED", matched: uids.length, mutationApplied: true };
          }
        } finally {
          lock.release();
        }
        const fallbackLockStartedAt = Date.now();
        const fallbackLock = await connection.getMailboxLock(allMail, {
          acquireTimeout: MAILBOX_LOCK_ACQUIRE_TIMEOUT_MS,
          readOnly: true,
        });
        timing.lockMs = (timing.lockMs ?? 0) + Date.now() - fallbackLockStartedAt;
        try {
          const fallbackSearchStartedAt = Date.now();
          const allMailUids = await connection.search({ threadId: gmailThreadId }, { uid: true });
          timing.searchMs = (timing.searchMs ?? 0) + Date.now() - fallbackSearchStartedAt;
          return allMailUids && allMailUids.length > 0
            ? { outcome: "ALREADY_ARCHIVED", matched: 0, mutationApplied: false }
            : { outcome: "THREAD_NOT_FOUND", matched: 0, mutationApplied: false };
        } finally {
          fallbackLock.release();
        }
      }, { operationName: "archive", timing });
    },

    threadHasInbox: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const lock = await connection.getMailboxLock("INBOX", { readOnly: true });
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        return Boolean(uids && uids.length > 0);
      } finally {
        lock.release();
      }
    }),

    moveInboxMessagesToSpam: (uids: number[]) => withClient(async (connection) => {
      const deduped = [...new Set(uids.filter((uid) => Number.isInteger(uid) && uid > 0))];
      if (deduped.length === 0) return;
      const lock = await connection.getMailboxLock("INBOX");
      try {
        await connection.messageFlagsAdd(deduped, ["\\Spam"], { uid: true, useLabels: true });
        await connection.messageFlagsRemove(deduped, ["\\Inbox"], { uid: true, useLabels: true });
      } finally {
        lock.release();
      }
    }),

    moveThreadToTrash: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        if (!uids || uids.length === 0) return;
        const fetched = await connection.fetchAll(uids, FETCH_METADATA, { uid: true });
        const threadUids = fetched.map((message) => Number(message.uid));
        const inboxUids = fetched
          .filter((message) => [...(message.labels ?? [])].some((label) => isInboxLabel(label)))
          .map((message) => Number(message.uid));
        const spamUids = fetched
          .filter((message) => [...(message.labels ?? [])].some((label) => isSpamLabel(label)))
          .map((message) => Number(message.uid));

        if (threadUids.length > 0) {
          await connection.messageFlagsAdd(threadUids, ["\\Trash"], { uid: true, useLabels: true });
        }
        if (inboxUids.length > 0) {
          await connection.messageFlagsRemove(inboxUids, ["\\Inbox"], { uid: true, useLabels: true });
        }
        if (spamUids.length > 0) {
          await connection.messageFlagsRemove(spamUids, ["\\Spam"], { uid: true, useLabels: true });
        }
      } finally {
        lock.release();
      }
    }),

    starThread: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        if (!uids || uids.length === 0) return;
        const latestUid = Math.max(...uids.map(Number));
        await connection.messageFlagsAdd([latestUid], ["\\Flagged"], { uid: true });
      } finally {
        lock.release();
      }
    }),

    unstarThread: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        if (!uids || uids.length === 0) return;
        await connection.messageFlagsRemove(uids.map(Number), ["\\Flagged"], { uid: true });
      } finally {
        lock.release();
      }
    }),

    unarchiveThread: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        if (!uids || uids.length === 0) return;
        await connection.messageCopy(uids.map(Number), "INBOX", { uid: true });
      } finally {
        lock.release();
      }
    }),

    lookupKnownThread: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
        if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
        if (!uids || uids.length === 0) return { uidValidity, messages: [] };
        const fetched = await connection.fetchAll(uids, FETCH_METADATA, { uid: true });
        const messages = compactMetadata(fetched, uidValidity);
        if (messages.some((message) => message.gmailThreadId !== gmailThreadId)) throw new Error("gmail_thread_mismatch");
        return { uidValidity, messages };
      } finally {
        lock.release();
      }
    }),

    lookupKnownThreads: (gmailThreadIds: string[]) => withClient(async (connection) => {
      const dedupedThreadIds = [...new Set(gmailThreadIds.filter(Boolean))];
      if (dedupedThreadIds.length === 0) return new Map<string, GmailScanResult>();
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
        if (!uidValidity) throw new Error("gmail_uidvalidity_missing");

        const results = new Map<string, GmailScanResult>();
        for (const gmailThreadId of dedupedThreadIds) {
          const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
          if (!uids || uids.length === 0) {
            results.set(gmailThreadId, { uidValidity, messages: [] });
            continue;
          }
          const fetched = await connection.fetchAll(uids, FETCH_METADATA, { uid: true });
          const messages = compactMetadata(fetched, uidValidity);
          if (messages.some((message) => message.gmailThreadId !== gmailThreadId)) {
            throw new Error("gmail_thread_mismatch");
          }
          results.set(gmailThreadId, { uidValidity, messages });
        }
        return results;
      } finally {
        lock.release();
      }
    }),

    fetchThreadMessages: (gmailThreadId: string) => withClient(async (connection) => {
      if (!gmailThreadId) throw new Error("gmail_thread_id_required");
      const allMail = (await connection.list()).find((mailbox) => mailbox.specialUse === "\\All")?.path ?? DEFAULT_ALL_MAIL;
      const lock = await connection.getMailboxLock(allMail);
      try {
        const uids = await connection.search({ threadId: gmailThreadId }, { uid: true });
        const uidValidity = connection.mailbox && connection.mailbox.uidValidity;
        if (!uidValidity) throw new Error("gmail_uidvalidity_missing");
        if (!uids || uids.length === 0) return { uidValidity, messages: [] };
        const fetched = await fetchAllInBatches(connection, uids, FETCH_THREAD_MESSAGE);
        const messages = fetched.map((message) => {
          if (!message.emailId || !message.threadId) throw new Error("gmail_metadata_incomplete");
          if (message.threadId !== gmailThreadId) throw new Error("gmail_thread_mismatch");
          const sender = message.envelope?.from?.[0];
          const recipient = message.envelope?.to?.[0];
          const parsed = parseBody(message.source, { resolveInlineImages: true, extractAttachments: true });
          return {
            uid: BigInt(message.uid),
            uidValidity,
            gmailMessageId: message.emailId,
            gmailThreadId: message.threadId,
            rfcMessageId: parseMessageId(message.headers) ?? parseSourceMessageId(message.source),
            internalDate: new Date(message.internalDate ?? 0),
            subject: message.envelope?.subject || undefined,
            fromEmail: sender?.address || undefined,
            fromName: sender?.name || undefined,
            toEmail: recipient?.address || undefined,
            toName: recipient?.name || undefined,
            flags: [...(message.flags ?? [])],
            labels: [...(message.labels ?? [])],
            body: parsed.body,
            contentType: parsed.contentType,
            attachments: parsed.attachments,
          };
        });
        return { uidValidity, messages: messages.sort((a, b) => Number(a.uid - b.uid)) };
      } finally {
        lock.release();
      }
    }),

    lookupByMessageId: (rfcMessageId: string) => {
      const messageId = normalizedRfcMessageId(rfcMessageId);
      return withAllMail((connection) => lookupMessageById(connection, messageId));
    },

    waitForMessageById: (rfcMessageId: string, options: GmailMessageWaitOptions = {}) => {
      const messageId = normalizedRfcMessageId(rfcMessageId);
      const attempts = Math.max(1, options.attempts ?? 6);
      const delayMs = Math.max(0, options.delayMs ?? 2_000);
      return withAllMail(async (connection) => {
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          const found = await lookupMessageById(connection, messageId);
          if (found) return found;
          if (attempt < attempts && delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }
        return null;
      });
    },
  };
}
