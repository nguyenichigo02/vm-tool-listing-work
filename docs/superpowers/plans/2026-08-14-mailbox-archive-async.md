# Mailbox Archive Async Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move Archive IMAP work to a durable background operation and prevent Archive from racing with mailbox sync.

**Architecture:** Generalize the existing Gmail label operation enum with an `ARCHIVE` action while keeping Archive-specific persistence and failure reconciliation isolated in `labels.ts`. Add an injectable Redis mailbox lease helper used by Archive and sync workers; the Gmail adapter remains responsible for IMAP and readback only.

**Tech Stack:** Next.js route handlers, TypeScript, Prisma/PostgreSQL, BullMQ, ioredis, ImapFlow 1.4.2, Vitest.

## Global Constraints

- Preserve the existing UI and Gmail adapter `ArchiveResult` behavior from Lượt 1.
- Do not perform live Gmail Archive/Delete/Spam actions during tests.
- Keep unrelated dirty-worktree changes untouched.
- Dead-letter handling must re-read Gmail before restoring or keeping the local Inbox join.
- Redis lock release and renewal must verify the random owner token.

---

### Task 1: Add the Archive operation contract and deterministic idempotency

**Files:**
- Modify: `prisma/schema.prisma:1251-1257`
- Create: `prisma/migrations/20260814090000_add_gmail_archive_operation/migration.sql`
- Modify: `src/lib/mailboxes/labels.ts:9-63`
- Test: `src/lib/mailboxes/labels.test.ts`

**Interfaces:**
- Produce `archiveOperationIdempotencyKey(input: { mailboxId: string; conversationId: string; lastActivityAt: Date | null }): string`.
- Produce `createArchiveOperation(input: { mailboxId: string; conversationId: string; actorUserId: string; gmailThreadId: string; lastActivityAt: Date | null }): Promise<{ id: string; state: string; idempotencyKey: string }>`.

- [x] **Step 1: Write failing tests** for stable keys across request IDs and reuse of one pending operation for repeated Archive requests.
- [x] **Step 2: Run `pnpm exec vitest run src/lib/mailboxes/labels.test.ts` and verify the new tests fail because the action does not exist.**
- [x] **Step 3: Add `ARCHIVE` to `GmailLabelOperationType` and write the migration with `ALTER TYPE "GmailLabelOperationType" ADD VALUE IF NOT EXISTS 'ARCHIVE'`.**
- [x] **Step 4: Implement the deterministic key and transactional operation creation/optimistic Inbox join deletion.**
- [x] **Step 5: Enqueue the operation after the transaction; if enqueue fails, restore the Inbox join and mark the operation failed before returning the error.**
- [x] **Step 6: Run the focused tests and verify they pass.**

### Task 2: Add the Redis mailbox lease with owner, fencing, heartbeat, and deadline

**Files:**
- Create: `src/lib/mailboxes/imap-lock.ts`
- Test: `src/lib/mailboxes/imap-lock.test.ts`
- Modify: `src/lib/mailboxes/sync.ts:40-120,341-520,528-620`
- Modify: `src/lib/jobs/workers/mailbox-sync-worker.ts:75-180`

**Interfaces:**
- Produce `acquireMailboxImapLock(mailboxId: string, options?: { redis?: RedisLike; ttlMs?: number; deadlineMs?: number; heartbeatMs?: number; onLost?: () => void }): Promise<{ fencingToken: number; assertOwned(): Promise<void>; release(): Promise<void> }>`.
- The lease uses key `gmail-imap:v1:{mailboxId}`, token-checked Lua release/renew, and an acquisition TTL longer than the hard operation deadline.

- [x] **Step 1: Write failing tests** for exclusive acquisition, owner-only release, renewal, and lost-lock rejection before persistence.
- [x] **Step 2: Run the focused lock tests and verify they fail.**
- [x] **Step 3: Implement the Lua scripts and heartbeat timer with injectable Redis methods.**
- [x] **Step 4: Wrap sync and backfill Gmail work with the lease and call `assertOwned()` immediately before persistence.**
- [x] **Step 5: Wrap Archive worker execution with the same lease.**
- [x] **Step 6: Run lock and mailbox tests and verify they pass.**

### Task 3: Process Archive in the background and reconcile dead letters

**Files:**
- Modify: `src/lib/mailboxes/labels.ts:65-225`
- Modify: `src/lib/mailboxes/gmail-client.ts:258-760`
- Modify: `src/lib/jobs/workers/mailbox-sync-worker.ts:161-170`
- Test: `src/lib/mailboxes/labels.test.ts`
- Test: `tests/gmail-client.test.ts`

**Interfaces:**
- `applyOperationToGmail()` handles `ARCHIVE` by calling `gmail.archiveThread(payload.gmailThreadId)`.
- `GmailImapAdapter` exposes a read-only `threadHasInbox(gmailThreadId: string): Promise<boolean>` for dead-letter reconciliation.

- [x] **Step 1: Write failing tests** for Archive worker success, retry, no RT label sync, and dead-letter readback outcomes.
- [x] **Step 2: Run the focused tests and verify they fail.**
- [x] **Step 3: Implement Archive handling and skip RT label synchronization for this operation type.**
- [x] **Step 4: Implement readback before dead-letter DB restore; never restore on unknown readback.**
- [x] **Step 5: Acquire the mailbox lease around the Gmail mutation and readback.**
- [x] **Step 6: Run focused worker/adapter tests and verify they pass.**

### Task 4: Change the API and UI to use the queued operation

**Files:**
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts:1580-1630,459-462`
- Modify: `src/app/(authed)/mailboxes/MailboxesClient.tsx:516-575`
- Test: `tests/mailbox-proxy-source.test.ts`
- Test: `tests/mailbox-ui-source.test.ts`

**Interfaces:**
- API returns HTTP `202` with `{ ok, action, conversationId, operationId, state: "PENDING" }`.
- The existing UI hides the conversation after the API commits and keeps the toast copy as `Archived`.

- [x] **Step 1: Write failing source tests** for 202 and operation ID response.
- [x] **Step 2: Run the focused source tests and verify they fail.**
- [x] **Step 3: Replace synchronous `archiveThread()` in the route with `createArchiveOperation()`.**
- [x] **Step 4: Keep the existing optimistic row removal/unread count behavior and change the toast loading copy to indicate queued work only while the API transaction is pending.**
- [x] **Step 5: Run focused route/UI tests and verify they pass.**

### Task 5: Verify the complete Lượt 2 boundary

**Files:**
- Modify only files already listed above if verification exposes a scoped issue.

- [x] **Step 1: Run focused Gmail, labels, lock, sync, route, and UI tests.**
- [x] **Step 2: Run `git diff --check`.**
- [x] **Step 3: Run the project TypeScript check and separate baseline errors from mailbox errors.**
- [x] **Step 4: Review `git diff` and confirm no live Gmail action or unrelated worktree file changed.**
