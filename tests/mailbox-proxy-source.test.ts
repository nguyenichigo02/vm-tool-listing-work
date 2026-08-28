import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function functionBody(source: string, name: string) {
  const start = source.indexOf(`async function ${name}`);
  expect(start).toBeGreaterThan(-1);
  const next = source.indexOf("\nasync function ", start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

describe("mailbox proxy source", () => {
  it("uses the stable customer-reply ordering policy for conversation lists", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const listBody = functionBody(source, "handleListConversations");

    expect(source).toContain(
      'import { conversationListOrderBy } from "@/lib/mailboxes/conversation-list-order";',
    );
    expect(listBody).toContain("orderBy: conversationListOrderBy(selectedLabel?.type)");
    expect(listBody).not.toContain('lastActivityAt: "desc"');
  });

  it("returns a normalized conversation object and verifies the RT ticket belongs to the mailbox queue", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");

    expect(source).toContain("parseConversationToken");
    expect(source).toContain('raw.startsWith("gmail:")');
    expect(source).toContain("conversationRows.map(normalizeMailboxConversationListRow)");
    expect(source).toContain("getTicket(ticketId)");
    expect(source).toContain("ticketQueueId !== mailbox.rtQueueId");
    expect(source).toContain("...normalizeRtTicket(");
    expect(source).toContain("threads: mergedThreads");
  });

  it("sends Gmail replies to the customer email, not to a Message-ID header", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const jobSource = readFileSync("src/lib/mailboxes/reply-job.ts", "utf8");

    expect(source).toContain("enqueueMailboxReply");
    expect(source).toContain('status: "QUEUED"');
    expect(jobSource).toContain("buildGmailReplyContext");
    expect(jobSource).toContain("to: replyContext.to");
    expect(jobSource).toContain("latestExternalMessageId: replyContext.latestExternalMessageId");
    expect(jobSource).not.toContain("to: latestMessage.rfcMessageId");
  });

  it("handles unread and report-spam actions without live unread list probing", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");

    expect(source).toContain("handleMarkConversationUnread");
    expect(source).toContain("handleReportConversationSpam");
    expect(source).toContain("isUnread: true");
    expect(source).not.toContain("loadLiveUnreadStates");
    expect(source).not.toContain("countInboxUnread()");
  });

  it("queues interactive Gmail thread actions instead of acquiring the IMAP lock in the request", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const handlers = [
      "handleMarkConversationRead",
      "handleMarkConversationUnread",
      "handleReportConversationSpam",
      "handleDeleteConversation",
      "handleSkipSender",
    ].map((name) => functionBody(source, name));

    expect(source).toContain("enqueueGmailThreadAction");
    expect(source).not.toContain('import { runGmailThreadAction } from "@/lib/mailboxes/gmail-thread-action";');
    for (const body of handlers) {
      expect(body).toContain("await enqueueGmailThreadAction({");
      expect(body).not.toContain("runGmailThreadAction({");
      expect(body).not.toContain("getDecryptedAppPassword(mailbox.id)");
      expect(body).toContain("queued: true");
      expect(body).toContain("}, 202)");
    }
  });

  it("refreshes cached Gmail threads when an inline CID image is still unresolved", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");

    const cacheSource = readFileSync("src/lib/mailboxes/gmail-thread-cache.ts", "utf8");

    expect(source).toContain("cachedThread.needsRefresh");
    expect(cacheSource).toContain("hasUnresolvedInlineImageReference");
    expect(cacheSource).toContain("needsRefresh:");
    expect(cacheSource).toContain("needsAttachmentRepair");
  });

  it("keeps the request timeout and connection fencing for incomplete Gmail caches", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const fetchSource = readFileSync("src/lib/mailboxes/gmail-thread-fetch.ts", "utf8");

    expect(source).toContain("inspectGmailThreadCache");
    expect(source).toContain("Gmail detail fetch failed for incomplete cached thread");
    expect(source).toContain('return errorJson("Gmail thread fetch timed out", 504)');
    expect(fetchSource).toContain("closeActiveConnection");
    expect(fetchSource).toContain("gmailMessageLink.update");
    expect(fetchSource).toContain("inFlightGmailThreadFetches");
  });

  it("returns complete cached threads immediately and queues CID repair", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "handleGetConversation");

    expect(source).toContain("enqueueGmailThreadRepair");
    expect(body).toContain("if (cachedLinks && cachedThread.needsRefresh)");
    expect(body).toContain("if (!cachedLinks)");
    expect(body).not.toContain("await enqueueGmailThreadRepairIfNeeded");
    expect(body).not.toContain("if (!cachedLinks || cachedThread.needsRefresh)");
  });

  it("does not create response cycles for automated inbound Gmail messages", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");

    expect(source).toContain("isAutomatedInboundMessage");
    expect(source).toContain("messageSubject: message.subject");
  });

  it("implements skip sender as an app-side rule plus current thread spam", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "handleSkipSender");

    expect(source).toContain("/skip-sender");
    expect(body).toContain("mailboxSkippedSender.upsert");
    expect(body).toContain('action: "REPORT_SPAM"');
    expect(body).toContain("mailbox.skip_sender");
    expect(body).toContain("senderEmail");
    expect(body).not.toContain("Skip sender requires Gmail");
    expect(body).not.toContain("gmail_filter_requires_oauth");
  });

  it("updates list snapshots when app-owned actions change a conversation", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const jobSource = readFileSync("src/lib/mailboxes/reply-job.ts", "utf8");
    const body = functionBody(source, "handleReply");

    expect(body).toContain("attachmentIds");
    expect(body).toContain("idempotencyKey");
    expect(body).toContain('status: "QUEUED"');
    expect(jobSource).toContain("articleCount");
    expect(jobSource).toContain("rtLastUpdatedAt");
    expect(body).toContain("prepareReplyContent");
    expect(jobSource).toContain("html: preparedReply.html");
    expect(jobSource).toContain("contentType: preparedReply.contentType");
    expect(jobSource).toContain("latestMessagePreview: summarizeMessagePreview(preparedReply.text");
    expect(functionBody(source, "handleStatusUpdate")).toContain("rtStatus");
    expect(functionBody(source, "handleMarkConversationRead")).toContain("isUnread: false");
    expect(functionBody(source, "handleMarkConversationUnread")).toContain("isUnread: true");
    expect(functionBody(source, "handleReportConversationSpam")).toContain("isUnread: false");
  });

  it("queues archive and returns the operation instead of blocking on Gmail IMAP", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "handleArchiveConversation");

    expect(source).toContain('proxyPath.match(/^\\/conversations\\/([^/]+)\\/archive$/)');
    expect(source).toContain("return handleArchiveConversation(request, session.tenantId, session.id, archiveMatch[1])");
    expect(source).toContain("createArchiveOperation");
    expect(body).toContain("lastActivityAt: conversation.lastActivityAt");
    expect(body).toContain("const operation = await createArchiveOperation");
    expect(body).toContain("gmailThreadId: conversation.gmailThreadId");
    expect(body).toContain('action: "archive"');
    expect(body).toContain("state: operation.state");
    expect(body).toContain("}, 202)");
    expect(body).not.toContain("archiveThread(conversation.gmailThreadId)");
    expect(body).not.toContain("getDecryptedAppPassword(mailbox.id)");
    expect(body).not.toContain("isUnread: false");
    expect(body).toContain('action: "mailbox.archive"');
    expect(body).toContain('action: "archive"');
  });

  it("allows Gmail-only conversations to reply without an RT ticket route", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const jobSource = readFileSync("src/lib/mailboxes/reply-job.ts", "utf8");
    const body = functionBody(source, "handleReply");

    expect(source).toContain('proxyPath.match(/^\\/conversations\\/([^/]+)\\/threads$/)');
    expect(source).toContain("return handleReply(request, session.tenantId, session.id, replyMatch[1])");
    expect(body).toContain("const token = parseConversationToken(conversationToken)");
    expect(body).toContain("where: conversationWhere(mailbox.id, token)");
    expect(jobSource).toContain("if (conversation.rtTicketId != null)");
    expect(jobSource).toContain("resolveGmailOnlyReplyContext");
    expect(jobSource).toContain("lookupKnownThread(conversation.gmailThreadId)");
    expect(jobSource).toContain("rtTicketId: conversation.rtTicketId");
    expect(jobSource).toContain("if (conversation.rtTicketId != null) {");
  });

  it("exposes a tenant- and mailbox-scoped status endpoint for queued replies", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "handleReplyJobStatus");

    expect(source).toContain('proxyPath.match(/^\\/conversations\\/([^/]+)\\/threads\\/([^/]+)$/)');
    expect(source).toContain("getMailboxReplyConfirmationQueue().getJob(confirmationJobId)");
    expect(body).toContain("payload.tenantId !== tenantId");
    expect(body).toContain('confirmationResult.status === "SENT" ? "SENT" : "UNKNOWN"');
    expect(body).toContain('state === "failed"');
  });

  it("accepts Gmail conversation tokens for composer attachment uploads", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "handleUploadComposerAttachment");

    expect(source).toContain('proxyPath.match(/^\\/conversations\\/([^/]+)\\/attachments$/)');
    expect(source).toContain(
      "return handleUploadComposerAttachment(request, session.tenantId, session.id, attachmentMatch[1]);",
    );
    expect(body).toContain("conversationToken: string");
    expect(body).toContain("const token = parseConversationToken(conversationToken)");
    expect(body).toContain('if (!token) return errorJson("Conversation not found", 404)');
    expect(body).toContain("where: conversationWhere(mailbox.id, token)");
    expect(body).not.toContain("rtTicketId: ticketId");
  });

  it("fetches Gmail-only conversation detail from All Mail and repairs articleCount", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "handleGetConversation");

    expect(body).toContain("fetchGmailThreadMessages({");
    expect(body).toContain("messageCount !== conversation.articleCount");
    expect(body).toContain("articleCount: messageCount");
    expect(source).toContain("function normalizeGmailThreadMessage");
    expect(source).toContain("displayType: fromEmail === mailboxEmail ? \"app_reply\" as const : \"email\" as const");
    expect(body).not.toContain("body: link.rfcMessageId ? `Message-ID: ${link.rfcMessageId}`");
  });

  it("uses live Gmail thread messages for RT-backed conversation detail counts", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "handleGetConversation");

    expect(body).toContain("fetchGmailThreadMessages({");
    expect(body).toContain("Gmail detail fetch timed out; falling back to RT history");
    expect(body).toContain("cachedGmailThreadMessages(mailbox.id, conversation.id, conversation.articleCount)");
    expect(body).toContain("normalizeCachedGmailThreadMessage");
    expect(body).toContain("const liveMessages = threadResult?.messages ?? []");
    expect(body).toContain("const displayThreads = gmailThreads.length > 0 ? gmailThreads : rtDisplayThreads");
    expect(body).toContain("articleCount: messageCount > 0 ? messageCount : conversation.articleCount");
  });

  it("maps sent composer attachments back onto the Gmail message that delivered them", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "conversationGmailAttachments");

    expect(source).toContain("groupComposerAttachmentsByMessageId");
    expect(source).toContain("groupInboundAttachmentsByMessageId");
    expect(source).toContain("mergeThreadAttachmentsByMessageId");
    expect(source).toContain("getStorage().getPublicUrl");
    expect(body).toContain("mailboxComposerAttachment.findMany");
    expect(body).toContain('state: "SENT"');
    expect(body).toContain("gmailMessageAttachment.findMany");
    expect(body).toContain('state: "AVAILABLE"');
    expect(body).toContain("/api/mailbox-proxy/message-attachments/");
    expect(body).not.toContain("inboundAttachments.map((attachment) => getStorage().getPublicUrl");
    expect(source).toContain("attachmentsByGmailMessageId");
    expect(source).toContain("attachmentsByGmailMessageId.get");
  });

  it("serves inbound attachments through a mailbox-scoped private endpoint", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const service = readFileSync("src/lib/mailboxes/gmail-inbound-attachment-download.ts", "utf8");
    const body = functionBody(source, "handleGetInboundAttachment");

    expect(source).toContain('proxyPath.match(/^\\/message-attachments\\/([^/]+)$/)');
    expect(body).toContain("requireProvisionedMailbox");
    expect(body).toContain("loadInboundAttachmentForMailbox");
    expect(body).toContain('"Cache-Control": "private, no-store"');
    expect(body).toContain('"X-Content-Type-Options": "nosniff"');
    expect(service).toContain('state: "AVAILABLE"');
    expect(service).toContain("gmailMessageLink");
    expect(service).toContain("bytes.byteLength !== row.byteSize");
  });

  it("exposes attachment repair state while cached Gmail links are being repaired", () => {
    const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
    const body = functionBody(source, "handleGetConversation");

    expect(body).toContain("attachmentState");
    expect(body).toContain('"REPAIRING"');
    expect(body).toContain("persistInboundGmailAttachments");
    expect(source).toContain("attachmentsScannedAt");
  });
});
