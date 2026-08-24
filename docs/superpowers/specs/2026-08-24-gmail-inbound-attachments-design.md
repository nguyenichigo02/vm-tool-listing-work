# Gmail Inbound Attachments Design

**Date:** 2026-08-24

## Goal

Show files and image thumbnails that customers attach to Gmail messages in the matching mailbox thread, including existing conversations such as Mary Green, without changing Gmail read/unread state or making private files publicly addressable.

## Current Problem

The Gmail detail fetch downloads the full MIME source, but `parseMimePart` returns only the readable body and inline CID images. A named image with `Content-Disposition: attachment` is decoded while parsing and then discarded when the HTML body does not reference its Content-ID.

The conversation API builds `attachmentsByGmailMessageId` only from `MailboxComposerAttachment` rows in `SENT` state. That model represents files uploaded by an administrator for outbound replies and requires `uploadedById`; it cannot represent inbound customer files. Consequently the UI receives `attachments: []` even though Gmail shows the files.

The verified Mary Green message demonstrates this exact failure: its root is `multipart/mixed`, its HTML has no `cid:` references, and three JPEG attachment parts are present with decoded sizes between 5.3 MB and 6.1 MB.

## Selected Approach

Persist inbound Gmail attachments as a first-class mailbox resource. Extend MIME parsing to return attachment descriptors and bytes alongside the readable body, store accepted files on the existing storage provider, persist attachment metadata in a dedicated Prisma model, and expose bytes through an authenticated mailbox endpoint. New mail is processed during normal sync. Existing links with no attachment scan marker are repaired by the existing deduplicated Gmail thread repair worker when their conversation is opened.

The conversation detail response reports whether attachment repair is still running. The client performs a short bounded poll so old attachments appear without a manual page refresh and without putting a live IMAP fetch back on the initial request path.

## Alternatives Considered

### Fetch attachment bytes live on every conversation open

This avoids a migration, but every view depends on Gmail latency and availability. It also increases IMAP traffic, repeats large downloads, complicates response timeouts, and gives no durable behavior if the Gmail connection is unavailable. This approach is rejected.

### Persist metadata and proxy bytes from Gmail only when clicked

This saves local storage, but thumbnail rendering still requires repeated Gmail access and an IMAP-aware streaming endpoint. It shifts latency and rate-limit failures to the user's click and is more complex than the selected solution. This remains a possible future storage optimization, not part of this change.

## Data Model

Add `attachmentsScannedAt DateTime?` to `GmailMessageLink`. A null value means the MIME source has not yet been evaluated by the new attachment pipeline. It does not mean that the message necessarily contains a file.

Add a dedicated `GmailMessageAttachment` model with these persisted fields:

- `id`: generated CUID.
- `mailboxId`: mailbox ownership and authorization boundary.
- `gmailMessageLinkId`: parent Gmail message link.
- `partPath`: stable MIME part path such as `2` or `2.1`.
- `filename`: sanitized display filename.
- `contentType`: normalized MIME type, defaulting to `application/octet-stream`.
- `byteSize`: decoded byte count.
- `disposition`: normalized MIME disposition when supplied.
- `contentId`: normalized Content-ID when supplied.
- `storagePath`: nullable path on the configured storage provider.
- `state`: one of the string values `AVAILABLE`, `REJECTED`, or `FAILED`.
- `failureCode`: nullable stable reason such as `file_too_large`, `message_total_too_large`, `too_many_attachments`, `storage_write_pending`, or `storage_write_failed`.
- `createdAt` and `updatedAt`.

The unique key is `(gmailMessageLinkId, partPath)`, making retries idempotent. The model cascades with its parent message and mailbox. `storagePath` is required only for `AVAILABLE` rows.

`MailboxComposerAttachment` remains unchanged and continues to represent outbound administrator uploads.

## MIME Parsing Contract

`GmailMessageMetadata` gains an `attachments` array. Each parsed item contains:

```ts
export interface GmailParsedAttachment {
  partPath: string;
  filename: string;
  contentType: string;
  disposition: "attachment" | "inline" | null;
  contentId: string | null;
  bytes: Buffer;
}
```

The recursive MIME parser carries a stable numeric part path. A leaf is an attachment when either of these conditions is true:

- `Content-Disposition` is `attachment`.
- A filename is present in `Content-Disposition` or the `name` parameter of `Content-Type`.

The parser decodes base64 and quoted-printable transfer encodings before reporting `byteSize`. Encoded and folded filename parameters use the existing header unfolding path and a focused RFC 2047/2231 decoder sufficient for Gmail-generated filenames. Missing filenames become `attachment-<partPath>`.

Readable `text/html` and `text/plain` selection remains unchanged. Existing referenced CID images remain rendered as self-contained data URLs. A named image can participate in CID rendering and also appear in the attachment list; this matches Gmail's visible attachment behavior and avoids losing the file.

Metadata-only Gmail operations continue to avoid attachment byte decoding. Full-source scans and thread detail/repair fetches opt into attachment extraction.

## Limits and File Safety

The persistence boundary enforces decoded limits, independent of MIME metadata:

- Maximum 10 attachments per Gmail message.
- Maximum 15 MiB per attachment.
- Maximum 30 MiB total accepted bytes per Gmail message.

Files beyond a limit receive a `REJECTED` metadata row and are not written to storage. The pipeline accepts any MIME type as an inert download, but only `image/jpeg`, `image/png`, `image/webp`, and `image/gif` render as inline thumbnails. Other types use a file link and are returned with download disposition.

Filenames are sanitized for display and storage keys. Storage keys are deterministic:

```text
mailboxes/<tenantId>/<mailboxId>/<conversationId>/inbound-attachments/<gmailMessageId>/<partPath>-<attachmentId>-<filename>
```

No attachment bytes, credentials, or full storage paths are written to application logs.

## Persistence and Retry Flow

`persistInboundGmailAttachments` resolves each parsed message to its `GmailMessageLink` and processes only links whose direction is `INBOUND`. Outbound links are marked scanned without duplicating `MailboxComposerAttachment` data.

For each accepted inbound part, the service first upserts its unique message-link/part row as `FAILED` with `storage_write_pending` to obtain a stable attachment ID. It then calculates the deterministic key, writes bytes, and updates the row to `AVAILABLE`. A process interruption leaves a retryable failed row and an unscanned parent. Replaying the same Gmail message overwrites the same storage key and updates the same database row. Rejected parts are upserted as `REJECTED` without a storage path.

A storage failure is recorded as `FAILED`, and the parent link keeps `attachmentsScannedAt = null`. Once every part is either `AVAILABLE` or `REJECTED`, the service sets `attachmentsScannedAt` for the parent link. One failed file therefore makes the existing Gmail thread repair job retry the thread; a successful retry changes the same row to `AVAILABLE`.

Normal mailbox sync persists Gmail links and bodies first, then invokes attachment persistence outside the message database transaction. Attachment failure must not roll back an imported message or advance Gmail flags. The existing Gmail thread repair worker persists bodies and attachments under the shared distributed IMAP lock.

## Existing Email Repair

The cache inspection marks a complete thread as needing repair when either:

- a cached body contains an unresolved CID reference; or
- any cached Gmail link has `attachmentsScannedAt = null`.

Opening an old conversation returns cached bodies immediately and enqueues the existing deterministic `gmail-thread-repair-{mailboxId}-{gmailThreadId}` job. The response includes `attachmentState: "REPAIRING"`. The client polls the same detail endpoint every 2 seconds, at most ten times while the same conversation remains selected. It stops on `READY`, conversation change, component unmount, or the tenth retry. A small “Loading attachments…” status is shown while polling; after the final attempt it changes to “Attachments are still processing” without clearing the email body.

This repair path reads Gmail with the existing mailbox IMAP lease and read-only mailbox lock. It must not add/remove Gmail flags or trigger mailbox synchronization.

## API Contract

Conversation threads retain their existing `attachments` array and add `contentType` to each item:

```ts
type EmailAttachment = {
  id: string;
  filename: string;
  size: string;
  contentType: string;
  url: string;
};
```

The API combines two sources by Gmail message ID:

- outbound `MailboxComposerAttachment` rows in `SENT` state;
- inbound `GmailMessageAttachment` rows in `AVAILABLE` state.

Inbound URLs use:

```text
GET /api/mailbox-proxy/message-attachments/<attachmentId>?storeId=<storeId>&mailboxId=<mailboxId>
```

The handler requires the normal authenticated session, validates tenant access through `requireProvisionedMailbox`, and verifies that the attachment belongs to that mailbox. It reads only `AVAILABLE` rows whose parent message still belongs to the mailbox. Missing, rejected, failed, cross-tenant, and cross-mailbox records return 404 so attachment existence is not disclosed.

Response headers are:

- Stored `Content-Type`, with `application/octet-stream` fallback.
- Exact `Content-Length`.
- `Content-Disposition: inline` for the four supported image types; `attachment` for everything else.
- Sanitized `filename` and RFC 5987 `filename*` values.
- `Cache-Control: private, no-store`.
- `X-Content-Type-Options: nosniff`.

Inbound files must never be exposed through unauthenticated `/api/files` URLs. Existing outbound attachment behavior remains unchanged in this change.

## UI Behavior

Expanded messages show attachments beneath the body:

- Supported images render in a compact Gmail-like thumbnail grid with filename and size.
- Clicking a thumbnail opens the authenticated full-size endpoint in a new tab.
- Non-image files retain the existing paperclip link presentation and show filename and formatted size.
- Collapsed messages do not download thumbnails.
- Broken thumbnails retain a visible filename link.

The UI does not interpret SVG, HTML, JavaScript, or other active content as inline media.

## Error Handling and Observability

Attachment persistence logs one structured summary per Gmail message: mailbox ID, Gmail message ID, counts by state, and stable failure codes. It never logs file bytes, credentials, customer body text, or storage paths.

An attachment failure does not hide the email body. Failed storage writes remain retryable through the existing thread repair queue. Rejected files remain visible only as unavailable metadata internally; they are not included in the public conversation DTO for this version.

The detail endpoint remains cache-first. A repair enqueue error is logged and the response remains usable with `attachmentState: "REPAIRING"`; the normal later open may enqueue again after BullMQ retention permits it.

## Testing

Focused automated coverage must include:

- A multipart/mixed fixture shaped like the Mary Green message: HTML with no `cid:` reference plus three named JPEG parts that have Content-ID and attachment disposition.
- Nested MIME part paths, folded filename headers, base64 and quoted-printable decoding, and messages with no files.
- Per-file, count, and total-byte rejection boundaries.
- Idempotent persistence, failed-write retry, outbound no-op scanning, and `attachmentsScannedAt` completion rules.
- Cache inspection that repairs old null scan markers without making complete-thread detail synchronous.
- API aggregation by Gmail message ID and authenticated streaming authorization.
- Image thumbnails, non-image links, loading state, bounded polling, and cancellation when conversation selection changes.
- Regression coverage for existing sent composer attachments and inline CID rendering.

Verification uses focused Vitest and `tsx --test` source-contract suites, Prisma validation/generation, `pnpm build`, `git diff --check`, and a final dirty-worktree audit. Repository-wide baseline failures are reported separately and do not replace focused failures.

## Deployment and Production Verification

Deployment requires `pnpm run db:migrate:deploy` before the new application bundle handles inbound attachment records. Worker and web processes must run the same released commit.

After release, verification remains read-only and checks each layer independently for the Mary Green message:

1. Deployed commit and worker/web bundle contain the new model and attachment pipeline.
2. The target `GmailMessageLink.attachmentsScannedAt` is set after repair.
3. Three `AVAILABLE` attachment rows exist with the expected filenames and byte sizes.
4. Three physical storage files exist and their sizes match the rows.
5. An authenticated conversation response maps all three files to Gmail message `1874160167595743196`.
6. Each authenticated attachment endpoint returns HTTP 200, the expected JPEG content type and byte length.
7. Gmail flags for UID `96755` are unchanged before and after the repair verification.

No production backfill, sync trigger, restart, database write, Gmail mutation, or deployment is part of read-only verification unless separately authorized.

## Non-Goals

- Do not redesign outbound composer uploads.
- Do not replace the current local storage provider or introduce S3/R2.
- Do not proxy every attachment directly from Gmail on demand.
- Do not bulk-backfill every historical mailbox during deployment.
- Do not change Gmail read/unread, labels, archive, spam, or reply behavior.
- Do not render active content types inline.

## Success Criteria

- The three Mary Green JPEGs appear under the correct inbound message after one background repair cycle without a manual page refresh.
- Newly synced inbound attachments appear without requiring a repair job.
- Opening a complete old thread remains cache-first and does not wait synchronously for IMAP.
- Reprocessing a Gmail message creates no duplicate database rows or storage keys.
- Customer attachment URLs require a valid tenant/mailbox session and are never `/api/files` URLs.
- Existing outbound sent attachments and inline CID images continue to render.
- Gmail flags remain unchanged throughout attachment extraction and repair.
