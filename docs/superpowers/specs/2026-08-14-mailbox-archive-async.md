# Mailbox Archive Async Operation Specification

## Goal

Make Archive return quickly after durable local intent is recorded, while a worker applies the Gmail IMAP mutation and serializes it against mailbox sync.

## Contract

The Archive API returns HTTP `202` after the operation row and optimistic Inbox removal commit:

```json
{
  "ok": true,
  "action": "archive",
  "conversationId": "conversation-id",
  "operationId": "operation-id",
  "state": "PENDING"
}
```

The Gmail adapter keeps the synchronous `ArchiveResult` contract from Lượt 1. The worker treats `ARCHIVED` and `ALREADY_ARCHIVED` as success. `THREAD_NOT_FOUND` is a terminal no-op because Gmail has no target left to archive.

## Idempotency

Archive operation identity is deterministic for one conversation version:

```text
archive:{mailboxId}:{conversationId}:{lastActivityAt-or-none}
```

`lastActivityAt` is serialized as ISO-8601 UTC, or `none` when null. Repeated clicks for the same version reuse the same operation row and BullMQ job ID. A later message changes `lastActivityAt`, allowing a new Inbox operation version.

## Operation state

`PENDING → RUNNING → SUCCEEDED`

Transient IMAP errors move the row to `FAILED` and BullMQ retries it. The fifth failed attempt moves it to `DEAD_LETTER`.

For a dead-letter Archive, the worker opens a fresh read-only IMAP connection and checks whether the thread still has a message in `INBOX`:

- still in Inbox: restore the local Inbox join and keep `DEAD_LETTER`;
- absent from Inbox: keep the local Inbox join removed and mark the operation `SUCCEEDED`;
- readback unknown: keep `DEAD_LETTER` and do not mutate the local Inbox join.

## IMAP serialization

Every sync, backfill, and Archive worker operation acquires `gmail-imap:v1:{mailboxId}` in Redis.

- owner token is random and required for release/renew;
- acquisition returns a monotonically increasing fencing token;
- heartbeat renews before TTL expiry;
- hard operation deadline is shorter than lock TTL;
- losing the lock closes the active Gmail connection through the adapter boundary;
- sync checks ownership/fencing before persisting its snapshot.

This lock is process-independent. ImapFlow mailbox locks remain local to one connection and are not used as the cross-process lock.

## Out of scope for this slice

- Redis priority scheduling for Spam/Delete.
- Sharing one ImapFlow connection across all sync sub-operations.
- UI polling/history for dead-letter operations; the API and database expose operation state for the next UI status slice.
