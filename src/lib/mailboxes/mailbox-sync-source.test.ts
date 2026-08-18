import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

test("mailbox sync reconnects orphan Gmail links to RT conversations", () => {
  const source = readFileSync("src/lib/mailboxes/sync.ts", "utf8");
  const replyJobSource = readFileSync("src/lib/mailboxes/reply-job.ts", "utf8");

  assert.match(source, /findMailgateIdentity/);
  assert.match(source, /RECENT_ORPHAN_BACKFILL_LIMIT.*0/);
  assert.match(source, /ORPHAN_BACKFILL_FETCH_BATCH_SIZE.*100/);
  assert.match(source, /function backfillRecentOrphanLinks/);
  assert.match(source, /parseEmailIdentity/);
  assert.match(source, /fetchInboxByUids/);
  assert.match(source, /index \+= ORPHAN_BACKFILL_FETCH_BATCH_SIZE/);
  assert.match(source, /isUnread:\s*gmailUnread/);
  assert.match(source, /senderEmail:\s*senderEmail/);
  assert.match(source, /conversationId:\s*null/);
  assert.match(source, /type:\s*"INBOX"/);
  assert.match(source, /Number\(right\.uid - left\.uid\)/);
  assert.match(source, /committedUid && committedUid > lastCommittedUid/);
  assert.match(source, /function observedGmailLabelNames\(\n\s*message: GmailMessageMetadata,\n\s*options: \{ suppressInbox\?: boolean \} = \{\},/);
  assert.match(source, /const observedNames = observedGmailLabelNames\(message,/);
  assert.match(source, /suppressInboxThreadIds\?: ReadonlySet<string>/);
  assert.match(source, /observedGmailLabelNames\(message,\s*\{\s*suppressInbox:/);
  assert.match(source, /suppressInboxThreadIds\?\.has\(message\.gmailThreadId\)/);
  assert.match(source, /scanSent/);
  assert.match(source, /\.\.\.scan\.messages, \.\.\.sentScan\.messages/);
  assert.match(source, /function isOutboundGmailMessage/);
  assert.match(source, /return !message\.flags\.includes\("\\\\Seen"\) && !isOutboundGmailMessage\(message\)/);
  assert.match(source, /message\.labels\.map\(normalizeObservedLabel\)\.includes\("sent"\)/);
  assert.match(source, /const messageIsOutbound = isOutboundGmailMessage\(message\)/);
  assert.match(source, /const direction = messageIsOutbound \? "OUTBOUND" : "INBOUND"/);
  assert.match(source, /link\.direction !== direction && direction === "OUTBOUND"/);
  assert.match(source, /adminReplyMetricInputs\.push/);
  assert.match(source, /adminReplyMessageLinkId: link\.id/);
  assert.match(source, /customerMessageLinkId: link\.id/);
  assert.match(source, /await deps\.recordAdminReply\(event\.metric\)/);
  assert.match(source, /sourceId\.localeCompare/);
  assert.match(source, /articleCount: messageCount/);
  assert.doesNotMatch(source, /mailboxResponseMetric\.upsert/);
  assert.match(source, /lastCustomerMessageAt: useMessageCustomerIdentity \? message\.internalDate : null/);
  assert.match(source, /const latestInboundMessage = \[\.\.\.links\]\.reverse\(\)\.find\(\(link\) => link\.direction === "INBOUND"\)/);
  assert.match(source, /lastCustomerMessageAt: latestInboundMessage\.gmailInternalDate \?\? latestInboundMessage\.createdAt/);
  assert.match(source, /shouldRefreshConversationCustomer/);
  assert.doesNotMatch(replyJobSource, /lastCustomerMessageAt:/);
  assert.doesNotMatch(source, /const latestReply = responseStartedAt/);
  assert.doesNotMatch(source, /durationMsBetween\(responseStartedAt, latestAdminReplyAt\)/);
  assert.match(source, /gmailOnly \+= 1/);
  assert.match(source, /return message\.uid/);
  assert.match(source, /lastCommittedUid:\s*effectiveLastCommittedUid/);
  assert.match(source, /runtime scans are bounded batches, not full Inbox snapshots/);
  assert.doesNotMatch(source, /conversationId:\s*\{\s*notIn:\s*inboxIds\s*\}/);
  assert.match(source, /GMAIL_RATE_LIMIT_ERROR_CODE/);
  assert.match(source, /isGmailRateLimitError/);
  assert.match(source, /code === GMAIL_RATE_LIMIT_ERROR_CODE/);
  assert.match(source, /MAILBOX_BACKFILL_CHUNK_SIZE/);
  assert.match(source, /oldestFirst:\s*true/);
  assert.match(source, /folder === "SENT"/);
  assert.match(source, /backfillNext/);
  assert.match(source, /acquireImapLock/);
  assert.match(source, /assertOwned\(\)/);
  assert.match(source, /imapLease\?\.release\(\)/);
  assert.match(source, /acquireMailboxImapLock/);
  assert.doesNotMatch(source, /response_metric_skipped/);
  assert.doesNotMatch(source, /limit:\s*null/);
  assert.doesNotMatch(source, /lastCommittedUid:\s*BigInt\(0\),\n\s*\}\);\n\s*if \(/);
});

test("mailbox sync excludes automated inbound messages from response metrics", () => {
  const source = readFileSync("src/lib/mailboxes/sync.ts", "utf8");

  assert.match(source, /isAutomatedInboundMessage/);
  assert.match(source, /messageSubject:\s*message\.subject/);
});

test("mailbox sync wires Shopify order auto-archive through persisted conversations", () => {
  const source = readFileSync("src/lib/mailboxes/sync.ts", "utf8");

  assert.match(source, /shopifyOrderAutoArchiveEnabled/);
  assert.match(source, /shopifyOrderThreadIds/);
  assert.match(source, /enqueueShopifyOrderArchiveOperations/);
  assert.match(source, /shopifyStoreName: string \| null/);
  assert.match(source, /shopifyConnected\?: boolean/);
  assert.match(source, /shopifyShopId: true/);
  assert.match(source, /reason:\s*"shopify_store_name_missing"/);
  assert.match(source, /store:\s*\{\s*select:\s*\{\s*shopifyShopId:\s*true,\s*shopifyStoreName:\s*true\s*\}\s*\}/);
  assert.match(source, /return \{[\s\S]*shopifyConnected: Boolean\(store\.shopifyShopId\),[\s\S]*shopifyStoreName: store\.shopifyStoreName,[\s\S]*\}/);
  assert.match(source, /autoArchiveEnabled\?\(\): boolean/);
  assert.match(source, /enqueueShopifyOrderArchives\?\(input:/);
  assert.match(source, /trigger:\s*"SHOPIFY_ORDER_SUBJECT"/);
  assert.match(source, /SHOPIFY_ORDER_SUBJECT/);
  assert.match(source, /shopify_order_auto_archive_unavailable/);
  assert.match(source, /shopify_order_auto_archive mailboxId=/);
  assert.match(source, /folder === "INBOX"/);
  assert.doesNotMatch(source, /store:\s*\{\s*select:\s*\{[^}]*name:\s*true/);
});
