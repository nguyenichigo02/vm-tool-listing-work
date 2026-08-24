# Gmail Inbound Attachments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist customer-sent Gmail attachments and render authenticated image thumbnails/files on both new and existing mailbox conversations.

**Architecture:** Extend full-source Gmail MIME parsing with stable attachment descriptors, persist inbound files and metadata idempotently, and combine them with existing outbound composer attachments in the conversation DTO. Existing unscanned messages use the current deduplicated thread-repair worker; the cache-first API reports repair state and the client performs bounded polling.

**Tech Stack:** TypeScript, Next.js 16 route handlers, React 19, Prisma 7/PostgreSQL, ImapFlow 1.4, BullMQ 5/Redis, local `StorageProvider`, Vitest 4.

**Spec:** `docs/superpowers/specs/2026-08-24-gmail-inbound-attachments-design.md`

## Global Constraints

- Maximum 10 attachments per Gmail message.
- Maximum 15 MiB per attachment.
- Maximum 30 MiB total accepted bytes per Gmail message.
- Only `image/jpeg`, `image/png`, `image/webp`, and `image/gif` render inline; all other MIME types download as inert files.
- Inbound attachment URLs require tenant and mailbox authorization and must never use `/api/files`.
- Existing messages repair through the current deterministic Gmail thread repair queue without blocking the initial cache-first detail response.
- Gmail attachment reads must use the existing shared IMAP lease/read-only fetch path and must not mutate flags or labels.
- Outbound `MailboxComposerAttachment` behavior and existing inline CID rendering remain unchanged.
- Preserve unrelated dirty-worktree changes and stage only files belonging to the active task.
- Use top-level static imports; do not introduce function-local `import()` calls.

---

### Task 1: Add durable inbound attachment schema

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20260824120000_gmail_inbound_attachments/migration.sql`
- Create: `tests/mailbox-inbound-attachment-schema-source.test.ts`

**Interfaces:**
- Produces `GmailMessageLink.attachmentsScannedAt: Date | null`.
- Produces Prisma model `GmailMessageAttachment` with unique identity `(gmailMessageLinkId, partPath)`.
- Later tasks rely on string states `AVAILABLE`, `REJECTED`, and `FAILED` and nullable `storagePath`/`failureCode`.

- [ ] **Step 1: Write the failing schema contract test**

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("Gmail inbound attachment schema", () => {
  it("stores idempotent MIME parts and marks scanned Gmail links", () => {
    const schema = readFileSync("prisma/schema.prisma", "utf8");
    expect(schema).toContain("attachmentsScannedAt DateTime?");
    expect(schema).toContain("model GmailMessageAttachment");
    expect(schema).toContain("gmailMessageLinkId String");
    expect(schema).toContain("partPath          String");
    expect(schema).toContain("@@unique([gmailMessageLinkId, partPath])");
    expect(schema).toContain('@@map("gmail_message_attachments")');
  });
});
```

- [ ] **Step 2: Run the test and verify RED**

Run:

```bash
pnpm exec vitest run tests/mailbox-inbound-attachment-schema-source.test.ts
```

Expected: FAIL because the scan marker and model do not exist.

- [ ] **Step 3: Add Prisma relations and fields**

Add `gmailMessageAttachments GmailMessageAttachment[]` to `Mailbox`, `attachments GmailMessageAttachment[]` and `attachmentsScannedAt DateTime? @map("attachments_scanned_at")` to `GmailMessageLink`, and this model:

```prisma
model GmailMessageAttachment {
  id                 String           @id @default(cuid())
  mailboxId          String           @map("mailbox_id")
  gmailMessageLinkId String           @map("gmail_message_link_id")
  partPath           String           @map("part_path")
  filename           String
  contentType        String           @map("content_type")
  byteSize           Int              @map("byte_size")
  disposition        String?
  contentId          String?          @map("content_id")
  storagePath        String?          @map("storage_path")
  state              String           @default("AVAILABLE")
  failureCode        String?          @map("failure_code")
  createdAt          DateTime         @default(now()) @map("created_at")
  updatedAt          DateTime         @updatedAt @map("updated_at")
  mailbox            Mailbox          @relation(fields: [mailboxId], references: [id], onDelete: Cascade)
  gmailMessageLink   GmailMessageLink @relation(fields: [gmailMessageLinkId], references: [id], onDelete: Cascade)

  @@unique([gmailMessageLinkId, partPath])
  @@index([mailboxId, state])
  @@map("gmail_message_attachments")
}
```

- [ ] **Step 4: Add the exact PostgreSQL migration**

```sql
ALTER TABLE "gmail_message_links"
  ADD COLUMN "attachments_scanned_at" TIMESTAMP(3);

CREATE TABLE "gmail_message_attachments" (
  "id" TEXT NOT NULL,
  "mailbox_id" TEXT NOT NULL,
  "gmail_message_link_id" TEXT NOT NULL,
  "part_path" TEXT NOT NULL,
  "filename" TEXT NOT NULL,
  "content_type" TEXT NOT NULL,
  "byte_size" INTEGER NOT NULL,
  "disposition" TEXT,
  "content_id" TEXT,
  "storage_path" TEXT,
  "state" TEXT NOT NULL DEFAULT 'AVAILABLE',
  "failure_code" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "gmail_message_attachments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "gmail_message_attachments_gmail_message_link_id_part_path_key"
  ON "gmail_message_attachments"("gmail_message_link_id", "part_path");
CREATE INDEX "gmail_message_attachments_mailbox_id_state_idx"
  ON "gmail_message_attachments"("mailbox_id", "state");
ALTER TABLE "gmail_message_attachments"
  ADD CONSTRAINT "gmail_message_attachments_mailbox_id_fkey"
  FOREIGN KEY ("mailbox_id") REFERENCES "mailboxes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "gmail_message_attachments"
  ADD CONSTRAINT "gmail_message_attachments_gmail_message_link_id_fkey"
  FOREIGN KEY ("gmail_message_link_id") REFERENCES "gmail_message_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;
```

- [ ] **Step 5: Validate schema and run the contract test**

Run:

```bash
pnpm exec prisma validate
pnpm run db:generate
pnpm exec vitest run tests/mailbox-inbound-attachment-schema-source.test.ts
```

Expected: Prisma validation/generation succeed and the test passes.

- [ ] **Step 6: Commit the schema slice**

```bash
git add prisma/schema.prisma prisma/migrations/20260824120000_gmail_inbound_attachments/migration.sql tests/mailbox-inbound-attachment-schema-source.test.ts
git commit -m "feat(mailbox): add inbound attachment records"
```

### Task 2: Extract named MIME attachments without changing body rendering

**Files:**
- Modify: `src/lib/mailboxes/types.ts`
- Modify: `src/lib/mailboxes/gmail-client.ts`
- Modify: `tests/gmail-client.test.ts`

**Interfaces:**
- Produces `GmailParsedAttachment` and optional `GmailMessageMetadata.attachments`.
- `parseMimePart` internally returns `{ body, contentType, inlineImages, attachments }`.
- Attachment identity is the stable dot-separated `partPath`; persistence must not infer identity from filename.

- [ ] **Step 1: Add a Mary-shaped failing MIME test**

Create a `multipart/mixed` source with an HTML part followed by three base64 JPEG leaves. Give each image `Content-Disposition: attachment; filename="1000003386.jpg"` and a Content-ID, but put no `cid:` string in the HTML. Assert:

```ts
expect(result.messages[0]).toMatchObject({
  body: "<p>Here are the photos you asked for.</p>",
  contentType: "text/html",
  attachments: [
    expect.objectContaining({ partPath: "2", filename: "1000003386.jpg", contentType: "image/jpeg" }),
    expect.objectContaining({ partPath: "3", filename: "1000003384.jpg", contentType: "image/jpeg" }),
    expect.objectContaining({ partPath: "4", filename: "1000003388.jpg", contentType: "image/jpeg" }),
  ],
});
expect(result.messages[0].attachments?.map((item) => item.bytes.toString("utf8")))
  .toEqual(["jpeg-one", "jpeg-two", "jpeg-three"]);
expect(result.messages[0].body).not.toContain("data:image/jpeg");
```

Also add tests for nested part paths, folded/RFC-encoded filenames, quoted-printable bytes, a filename from `Content-Type; name=`, and a multipart message with no attachment.

- [ ] **Step 2: Run the MIME tests and verify RED**

Run:

```bash
pnpm exec vitest run tests/gmail-client.test.ts
```

Expected: the new assertions fail because `GmailMessageMetadata` has no attachment descriptors.

- [ ] **Step 3: Define the parsed attachment contract**

```ts
export interface GmailParsedAttachment {
  partPath: string;
  filename: string;
  contentType: string;
  disposition: "attachment" | "inline" | null;
  contentId: string | null;
  bytes: Buffer;
}

export interface GmailMessageMetadata {
  // existing fields
  attachments?: GmailParsedAttachment[];
}
```

- [ ] **Step 4: Extend recursive parsing with stable part paths**

Add focused helpers `contentDispositionFrom`, `filenameFromMimeHeaders`, `decodeMimeFilename`, and `attachmentFallbackFilename`. Change recursion to pass `partPath`, using `String(index + 1)` at the root and `${parent}.${index + 1}` below it. For an attachment leaf, return decoded bytes in `attachments` while retaining the current CID map behavior.

The full-source path uses:

```ts
const parsed = parseBody(message.source, {
  resolveInlineImages: true,
  extractAttachments: true,
});
```

Metadata-only paths keep `extractAttachments` false. Return `attachments: parsed.attachments` from `fetchThreadMessages`, `scanInbox`, `scanSent`, and full-source UID fetches through `toMetadata`.

- [ ] **Step 5: Run MIME regressions and verify GREEN**

Run:

```bash
pnpm exec vitest run tests/gmail-client.test.ts
```

Expected: the Mary-shaped test and all existing inline-CID/body tests pass.

- [ ] **Step 6: Commit the parser slice**

```bash
git add src/lib/mailboxes/types.ts src/lib/mailboxes/gmail-client.ts tests/gmail-client.test.ts
git commit -m "feat(mailbox): extract inbound Gmail attachments"
```

### Task 3: Persist inbound files idempotently with limits

**Files:**
- Create: `src/lib/mailboxes/gmail-inbound-attachments.ts`
- Create: `src/lib/mailboxes/gmail-inbound-attachments.test.ts`

**Interfaces:**
- Produces constants `GMAIL_ATTACHMENT_MAX_COUNT = 10`, `GMAIL_ATTACHMENT_MAX_FILE_BYTES = 15 * 1024 * 1024`, and `GMAIL_ATTACHMENT_MAX_MESSAGE_BYTES = 30 * 1024 * 1024`.
- Produces `persistInboundGmailAttachments(input, dependencies?) => Promise<GmailAttachmentPersistenceSummary>`.
- Produces `inboundAttachmentStoragePath(input)` and `safeInboundAttachmentFilename(value, partPath)`.

- [ ] **Step 1: Write failing persistence tests with injected storage and repository boundaries**

Cover these exact cases:

```ts
expect(await persistInboundGmailAttachments(maryInput, deps)).toEqual({
  available: 3,
  rejected: 0,
  failed: 0,
  scannedMessageIds: ["message-1"],
});
expect(deps.upsertAttachment).toHaveBeenCalledTimes(3);
expect(new Set(deps.putBuffer.mock.calls.map((call) => call[0])).size).toBe(3);
```

Run the same input twice and assert the same link/part identities and storage keys are reused. Add separate tests for file size, count, and total decoded bytes; a storage failure that records `FAILED` and leaves the link unscanned; a successful retry that changes it to `AVAILABLE`; a no-file inbound message that becomes scanned; and an outbound link that becomes scanned without writing duplicate files.

- [ ] **Step 2: Run the service test and verify RED**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/gmail-inbound-attachments.test.ts
```

Expected: FAIL because the service module does not exist.

- [ ] **Step 3: Implement deterministic safety helpers**

Use the fixed storage layout:

```ts
export function inboundAttachmentStoragePath(input: {
  tenantId: string;
  mailboxId: string;
  conversationId: string;
  gmailMessageId: string;
  partPath: string;
  attachmentId: string;
  filename: string;
}): string {
  return [
    "mailboxes",
    input.tenantId,
    input.mailboxId,
    input.conversationId,
    "inbound-attachments",
    input.gmailMessageId,
    `${input.partPath}-${input.attachmentId}-${safeInboundAttachmentFilename(input.filename, input.partPath)}`,
  ].join("/");
}
```

Sanitize every segment to ASCII-safe `[A-Za-z0-9._-]`, replace all other runs with `-`, prevent `.`/`..`, and cap the filename at 180 characters while preserving a short extension.

- [ ] **Step 4: Implement repository-backed persistence**

Resolve link IDs/directions/conversation IDs in one query. Upsert a stable metadata row as `FAILED` with `storage_write_pending` first to obtain `attachmentId`, calculate the deterministic key, write accepted bytes, and update the row to `AVAILABLE` with a null failure code. Upsert limit failures as `REJECTED`. Catch storage writes per part, update to `FAILED` with `storage_write_failed`, and continue processing sibling files.

Set `attachmentsScannedAt` only when every part on that message is `AVAILABLE` or `REJECTED`. Set it immediately for outbound and no-file messages. Return counts without throwing for per-file failures; throw only when the parent link lookup or database operation prevents a consistent result.

- [ ] **Step 5: Run persistence tests and verify GREEN**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/gmail-inbound-attachments.test.ts
```

Expected: all persistence, limit, idempotency, and retry tests pass.

- [ ] **Step 6: Commit the persistence slice**

```bash
git add src/lib/mailboxes/gmail-inbound-attachments.ts src/lib/mailboxes/gmail-inbound-attachments.test.ts
git commit -m "feat(mailbox): persist inbound Gmail files"
```

### Task 4: Wire new-mail sync, mailbox backfill, and old-thread repair

**Files:**
- Modify: `src/lib/mailboxes/sync.ts`
- Modify: `src/lib/mailboxes/gmail-thread-fetch.ts`
- Modify: `src/lib/mailboxes/gmail-thread-repair.ts`
- Modify: `src/lib/mailboxes/gmail-thread-repair.test.ts`
- Modify: `src/lib/mailboxes/gmail-thread-cache.ts`
- Modify: `tests/gmail-thread-cache.test.ts`
- Modify: `tests/mailbox-sync.test.ts`

**Interfaces:**
- Normal sync and mailbox backfill invoke `persistInboundGmailAttachments` after Gmail message-link transactions complete.
- Thread repair invokes body persistence, then attachment persistence, under the existing IMAP lease.
- `inspectGmailThreadCache` consumes links with `{ body, attachmentsScannedAt }` and returns `needsAttachmentRepair` in addition to existing fields.

- [ ] **Step 1: Add failing cache, sync, and repair tests**

Assert cache behavior:

```ts
expect(inspectGmailThreadCache(
  [{ body: "<p>cached</p>", attachmentsScannedAt: null }],
  1,
)).toEqual({ complete: true, needsRefresh: true, needsAttachmentRepair: true });
```

Assert a scanned no-file link is complete with no repair. In sync and backfill tests, inject `persistAttachments` and assert it runs after `persist` with the scanned messages. In repair tests, inject `persistAttachments`, assert it receives the fetched messages after `persistBodies`, and assert the shared lease is still owned before both persistence calls.

- [ ] **Step 2: Run focused tests and verify RED**

Run:

```bash
pnpm exec vitest run tests/gmail-thread-cache.test.ts tests/mailbox-sync.test.ts src/lib/mailboxes/gmail-thread-repair.test.ts
```

Expected: FAIL because attachment persistence and scan-aware cache inspection are not wired.

- [ ] **Step 3: Extend cache inspection and cached-link selection**

Change the cache link contract to:

```ts
export type GmailThreadCacheLink = {
  body?: string | null;
  attachmentsScannedAt?: Date | null;
};
```

Return `needsAttachmentRepair = complete && links.some(link => !link.attachmentsScannedAt)` and define `needsRefresh` as unresolved CID or attachment repair. Select `attachmentsScannedAt` in `cachedGmailThreadMessages`.

- [ ] **Step 4: Persist attachments after normal sync transactions**

Add `persistAttachments` to `MailboxSyncDeps`, defaulting to `persistInboundGmailAttachments`. Invoke it with `{ tenantId, mailboxId, messages }` after each successful `deps.persist` call in normal sync and after the successful `deps.persist` call in `backfillMailbox`. The service handles per-file failures without rolling back imported email data.

- [ ] **Step 5: Persist attachments in thread repair**

Add the dependency:

```ts
persistAttachments?: typeof persistInboundGmailAttachments;
```

After `persistFetchedGmailThreadBodies`, assert lease ownership again and call `persistInboundGmailAttachments({ tenantId, mailboxId, messages })`. Extend the repair mailbox lookup to select `tenantId`. Return attachment counts in the repair result for structured worker logs.

- [ ] **Step 6: Run focused tests and verify GREEN**

Run:

```bash
pnpm exec vitest run tests/gmail-thread-cache.test.ts tests/mailbox-sync.test.ts src/lib/mailboxes/gmail-thread-repair.test.ts tests/mailbox-queue.test.ts tests/mailbox-sync-worker.test.ts
```

Expected: sync and repair persist attachments, old null scan markers request repair, and existing deterministic queue/worker tests remain green.

- [ ] **Step 7: Commit the integration slice**

```bash
git add src/lib/mailboxes/sync.ts src/lib/mailboxes/gmail-thread-fetch.ts src/lib/mailboxes/gmail-thread-repair.ts src/lib/mailboxes/gmail-thread-repair.test.ts src/lib/mailboxes/gmail-thread-cache.ts tests/gmail-thread-cache.test.ts tests/mailbox-sync.test.ts
git commit -m "feat(mailbox): repair inbound attachments in sync"
```

### Task 5: Aggregate attachment DTOs and protect file delivery

**Files:**
- Modify: `src/lib/mailboxes/gmail-thread-attachments.ts`
- Modify: `src/lib/mailboxes/gmail-thread-attachments.test.ts`
- Create: `src/lib/mailboxes/gmail-inbound-attachment-download.ts`
- Create: `src/lib/mailboxes/gmail-inbound-attachment-download.test.ts`
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`
- Modify: `tests/mailbox-proxy-source.test.ts`

**Interfaces:**
- `GmailThreadAttachment` gains required `contentType`.
- Produces `groupGmailAttachmentsByMessageId({ composerAttachments, inboundAttachments, inboundUrl })`.
- Produces `loadInboundAttachmentForMailbox({ mailboxId, attachmentId }, dependencies?)`, which returns only an authorized `AVAILABLE` record and its bytes.
- Produces authenticated `GET /api/mailbox-proxy/message-attachments/:attachmentId`.
- Conversation detail produces `attachmentState: "READY" | "REPAIRING"`.

- [ ] **Step 1: Write failing grouping and route tests**

Assert one outbound composer row and three inbound rows are grouped under their respective Gmail message IDs, and inbound URLs match:

```text
/api/mailbox-proxy/message-attachments/inbound-1?storeId=store-1&mailboxId=mailbox-1
```

Download-service tests must prove: same-mailbox `AVAILABLE` file returns bytes; cross-mailbox, `FAILED`, `REJECTED`, missing-storage-path, missing-record, missing-storage-file, and byte-length-mismatch cases return the not-found result. Route source tests must prove the handler authenticates the session, validates tenant/store/mailbox through `requireProvisionedMailbox`, passes only the authorized mailbox ID into the service, returns 404 for its not-found result, uses inline disposition for JPEG and attachment disposition for PDF, and sets `private, no-store` plus `nosniff`.

- [ ] **Step 2: Run route/group tests and verify RED**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/gmail-thread-attachments.test.ts src/lib/mailboxes/gmail-inbound-attachment-download.test.ts tests/mailbox-proxy-source.test.ts
```

Expected: FAIL because inbound grouping and authenticated streaming do not exist.

- [ ] **Step 3: Merge inbound and outbound display records**

Keep the current outbound mapper but add `contentType` to its selected fields. Query inbound rows where `mailboxId` matches, parent `conversationId` matches, and `state = "AVAILABLE"`. Select parent `gmailMessageId`, merge both groups, and sort each message's items by filename then ID for deterministic rendering.

- [ ] **Step 4: Add the authenticated attachment GET handler**

Implement `loadInboundAttachmentForMailbox` as a small injected service. Its default repository queries by `id`, `mailboxId`, and `state: "AVAILABLE"`, selects the parent link's `mailboxId`, rejects a mismatched parent, reads the configured `storagePath`, and rejects a byte-length mismatch. It returns a discriminated union so the route never needs to distinguish unauthorized records from missing files.

Match before the unsupported-route audit:

```ts
const inboundAttachmentMatch = proxyPath.match(/^\/message-attachments\/([^/]+)$/);
if (method === "GET" && inboundAttachmentMatch) {
  return handleGetInboundAttachment(request, session.tenantId, inboundAttachmentMatch[1]);
}
```

The handler validates `storeId` and `mailboxId`, calls `requireProvisionedMailbox`, and passes the authorized mailbox ID into `loadInboundAttachmentForMailbox`. Return a `NextResponse` with the exact security/cache/disposition headers from the spec. Return 404 for every unavailable or unauthorized case.

- [ ] **Step 5: Return repair state without blocking cached detail**

Calculate:

```ts
const attachmentState = cachedThread.needsAttachmentRepair ? "REPAIRING" : "READY";
```

Keep the existing enqueue-only cache-first behavior. Query and build the attachment map after any synchronous incomplete-cache persistence, so the first live-fetch response can include newly saved files. Include `attachmentState` in Gmail-only and RT-backed conversation responses.

- [ ] **Step 6: Run focused API tests and verify GREEN**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/gmail-thread-attachments.test.ts src/lib/mailboxes/gmail-inbound-attachment-download.test.ts tests/mailbox-proxy-source.test.ts tests/mailbox-composer-features-source.test.ts
```

Expected: inbound files are private, both attachment sources map correctly, and outbound composer regressions pass.

- [ ] **Step 7: Commit the API slice**

```bash
git add src/lib/mailboxes/gmail-thread-attachments.ts src/lib/mailboxes/gmail-thread-attachments.test.ts src/lib/mailboxes/gmail-inbound-attachment-download.ts src/lib/mailboxes/gmail-inbound-attachment-download.test.ts src/app/api/mailbox-proxy/'[...path]'/route.ts tests/mailbox-proxy-source.test.ts
git commit -m "feat(mailbox): serve inbound files securely"
```

### Task 6: Render Gmail-style thumbnails and bounded repair polling

**Files:**
- Create: `src/components/mailboxes/ThreadAttachments.tsx`
- Create: `src/components/mailboxes/ThreadAttachments.test.tsx`
- Modify: `src/app/(authed)/mailboxes/MailboxesClient.tsx`
- Modify: `tests/mailbox-ui-source.test.ts`

**Interfaces:**
- Produces `ThreadAttachments({ attachments })` for image thumbnails and inert file links.
- `EmailAttachment` gains `contentType?: string` while remaining compatible with RT/outbound rows.
- Conversation detail consumes `attachmentState: "READY" | "REPAIRING"`.

- [ ] **Step 1: Write failing thumbnail and polling tests**

Component assertions must cover a JPEG `<img loading="lazy">` inside an authenticated link, PDF paperclip link without `<img>`, filename/size labels, and image fallback text. Source-contract assertions must cover a 2,000 ms repair timer, maximum ten attempts, selected-conversation identity check, timer cleanup on unmount, visible `Loading attachments...` status, and the exhausted message `Attachments are still processing`.

- [ ] **Step 2: Run UI tests and verify RED**

Run:

```bash
pnpm exec vitest run src/components/mailboxes/ThreadAttachments.test.tsx tests/mailbox-ui-source.test.ts
```

Expected: FAIL because the thumbnail component and repair polling do not exist.

- [ ] **Step 3: Implement the focused attachment component**

Use `contentType` rather than filename extension to decide image rendering. Render thumbnails only while their message is expanded. Format byte sizes as B/KB/MB. Use a normal same-origin `<img>` so session cookies authorize the request; set `loading="lazy"`, descriptive `alt`, and a visible filename link beneath the preview. Do not use `dangerouslySetInnerHTML` or blob/data URLs.

- [ ] **Step 4: Replace the inline attachment map in `ThreadCard`**

Import `ThreadAttachments` statically and replace the current `realAttachments.map(...)` block with:

```tsx
{expanded && realAttachments.length > 0 ? (
  <ThreadAttachments attachments={realAttachments} />
) : null}
```

Retain the existing `message.html`/`message.htm` filtering before passing the list.

- [ ] **Step 5: Add bounded old-thread repair polling**

Extract a detail-fetch callback that can refresh the currently selected conversation without clearing its body. When `attachmentState === "REPAIRING"`, schedule another detail fetch after 2,000 ms. Keep an attempt counter keyed by conversation ID, stop after ten attempts, and discard a response if `selectedConversationIdRef.current` changed. Clear the timer when the conversation changes or the component unmounts. Show `Loading attachments...` with `role="status"` while waiting, then `Attachments are still processing` after the final attempt.

- [ ] **Step 6: Run UI tests and verify GREEN**

Run:

```bash
pnpm exec vitest run src/components/mailboxes/ThreadAttachments.test.tsx tests/mailbox-ui-source.test.ts tests/mailbox-ui-contract.test.ts
```

Expected: image, file, accessibility, polling, and existing mailbox layout contracts pass.

- [ ] **Step 7: Commit the UI slice**

```bash
git add src/components/mailboxes/ThreadAttachments.tsx src/components/mailboxes/ThreadAttachments.test.tsx src/app/'(authed)'/mailboxes/MailboxesClient.tsx tests/mailbox-ui-source.test.ts
git commit -m "feat(mailbox): show customer attachment thumbnails"
```

### Task 7: Verify migration, focused behavior, build, and task-only diff

**Files:**
- Review all files changed by Tasks 1-6.
- Do not edit or stage unrelated Printify files.

**Interfaces:**
- Consumes the complete schema, parser, persistence, repair, API, and UI contracts.
- Produces release evidence; it adds no behavior.

- [ ] **Step 1: Run the full focused mailbox attachment suite**

```bash
pnpm exec vitest run \
  tests/gmail-client.test.ts \
  src/lib/mailboxes/gmail-inbound-attachments.test.ts \
  src/lib/mailboxes/gmail-thread-attachments.test.ts \
  src/lib/mailboxes/gmail-thread-repair.test.ts \
  tests/gmail-thread-cache.test.ts \
  tests/mailbox-sync.test.ts \
  tests/mailbox-queue.test.ts \
  tests/mailbox-sync-worker.test.ts \
  tests/mailbox-proxy-source.test.ts \
  src/lib/mailboxes/gmail-inbound-attachment-download.test.ts \
  tests/mailbox-composer-features-source.test.ts \
  src/components/mailboxes/ThreadAttachments.test.tsx \
  tests/mailbox-ui-source.test.ts \
  tests/mailbox-ui-contract.test.ts \
  tests/mailbox-inbound-attachment-schema-source.test.ts
```

Expected: all selected suites pass.

- [ ] **Step 2: Validate Prisma and build production output**

```bash
pnpm exec prisma validate
pnpm run db:generate
pnpm build
```

Expected: schema validation, client generation, and the production build succeed.

- [ ] **Step 3: Check formatting and whitespace for only changed task files**

```bash
pnpm exec biome check \
  prisma/schema.prisma \
  src/lib/mailboxes/types.ts \
  src/lib/mailboxes/gmail-client.ts \
  src/lib/mailboxes/gmail-inbound-attachments.ts \
  src/lib/mailboxes/gmail-thread-fetch.ts \
  src/lib/mailboxes/gmail-thread-repair.ts \
  src/lib/mailboxes/gmail-thread-cache.ts \
  src/lib/mailboxes/gmail-thread-attachments.ts \
  src/lib/mailboxes/sync.ts \
  src/app/api/mailbox-proxy/'[...path]'/route.ts \
  src/components/mailboxes/ThreadAttachments.tsx \
  src/app/'(authed)'/mailboxes/MailboxesClient.tsx
git diff --check
```

Expected: no changed-file Biome errors and no whitespace errors.

- [ ] **Step 4: Audit worktree and staged scope**

```bash
git status --short
git diff --name-only
git diff --cached --name-status
git diff --cached --name-status | awk '$1 == "D" && $2 ~ /^tests\// {print}'
```

Expected: unrelated Printify modifications remain untouched; no tracked test deletion is staged; mailbox commits contain only their task files.

- [ ] **Step 5: Record deployment order and read-only release checklist**

Release order is:

```bash
pnpm install --frozen-lockfile
pnpm run db:migrate:deploy
pnpm build
```

Then restart web and worker through the project's normal release workflow. Do not execute these production commands until deployment is explicitly authorized. After release, perform the seven read-only Mary Green checks in the spec, including flags before/after for UID `96755`.
