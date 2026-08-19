# Gmail Thread Cache-First Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Return complete cached Gmail threads without waiting for IMAP and repair unresolved bodies through the existing standalone BullMQ worker.

**Architecture:** Extract the existing Gmail thread fetch and link-body persistence helpers into a shared mailbox module. The detail route uses the cache classifier to return complete links immediately and enqueues a deterministic repair job; the mailbox worker processes that job under the existing distributed IMAP lock.

**Tech Stack:** Next.js 16 route handlers, Prisma, BullMQ 5, Redis, ImapFlow, Vitest, TypeScript.

**Spec:** `docs/superpowers/specs/2026-08-19-gmail-thread-cache-first-design.md`

## Global Constraints

- Complete cache must not await Gmail from the detail request.
- Incomplete cache keeps the existing synchronous live-fetch behavior.
- Repair work must use `acquireMailboxImapLock` and close the active connection when the lease is lost.
- Keep response-metric repair synchronous for this change; benchmark it separately.
- Preserve existing dirty-worktree changes and do not run production mutations.

---

### Task 1: Add queue contract and cache-first regression tests

**Files:**
- Modify: `tests/mailbox-queue.test.ts`
- Modify: `tests/mailbox-proxy-source.test.ts`
- Modify: `tests/mailbox-sync-worker.test.ts`

**Interfaces:**
- Queue test consumes `enqueueGmailThreadRepair` and its payload/job-id contract.
- Route source test verifies complete cache bypasses live fetch and enqueues only refresh work.
- Worker source test verifies the repair worker is exposed and uses the shared lock path.

- [ ] **Step 1: Write the failing tests**

Add assertions for a `gmail-thread-repair` job with payload `{ mailboxId, conversationId, gmailThreadId }`, deterministic job ID, bounded retention, and retry/backoff. Add route assertions that the live-fetch condition is `if (!cachedLinks)` and that `enqueueGmailThreadRepair` is used for `cachedThread.needsRefresh`. Add worker assertions for `startGmailThreadRepairWorker` and `acquireMailboxImapLock`.

- [ ] **Step 2: Run the focused tests and verify the expected RED failures**

Run:

```bash
./node_modules/.bin/vitest run tests/mailbox-queue.test.ts tests/mailbox-proxy-source.test.ts tests/mailbox-sync-worker.test.ts
```

Expected: FAIL because the repair queue contract and cache-first route/worker symbols do not exist yet.

### Task 2: Extract shared Gmail fetch and persistence helpers

**Files:**
- Create: `src/lib/mailboxes/gmail-thread-fetch.ts`
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`
- Test: `tests/gmail-thread-cache.test.ts`

**Interfaces:**
- Produces `fetchGmailThreadMessages(input, options)` with optional request timeout and adapter-ready callback.
- Produces `persistFetchedGmailThreadBodies(input)` for both route and worker.

- [ ] **Step 1: Add the shared module with the current timeout/dedupe behavior**
- [ ] **Step 2: Replace route-local helper implementations with static imports**
- [ ] **Step 3: Run the focused Gmail/cache tests and verify GREEN**

### Task 3: Add the repair queue and worker

**Files:**
- Modify: `src/lib/queue/queue.ts`
- Modify: `src/lib/mailboxes/queue.ts`
- Create: `src/lib/mailboxes/gmail-thread-repair.ts`
- Modify: `src/lib/jobs/workers/mailbox-sync-worker.ts`
- Modify: `start-mailbox-worker.ts`

**Interfaces:**
- `GmailThreadRepairJobPayload = { mailboxId: string; conversationId: string; gmailThreadId: string }`.
- `enqueueGmailThreadRepair(input, queue?)` returns the BullMQ `add` result and uses `gmail-thread-repair-{mailboxId}-{gmailThreadId}`.
- `repairGmailThread(input)` loads the mailbox, acquires the distributed lock, fetches Gmail, persists existing link bodies, and releases the lease.

- [ ] **Step 1: Implement queue name, singleton, payload, job-id helper, and enqueue function**
- [ ] **Step 2: Implement the lock-scoped repair service with injected boundaries for tests**
- [ ] **Step 3: Register `startGmailThreadRepairWorker` in the mailbox worker and entrypoint**
- [ ] **Step 4: Run queue and worker tests and verify GREEN**

### Task 4: Make detail cache-first

**Files:**
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`
- Modify: `tests/mailbox-proxy-source.test.ts`

- [ ] **Step 1: Change Gmail-only complete-cache branch to return cached links regardless of `needsRefresh`**
- [ ] **Step 2: Enqueue repair when a complete cache needs refresh and continue building the cached response**
- [ ] **Step 3: Change RT-backed live-fetch condition to only fetch when the cache is incomplete**
- [ ] **Step 4: Run focused route tests and verify GREEN**

### Task 5: Verify the implementation

**Files:**
- Review all changed files and tests; no additional behavior is added.

- [ ] **Step 1: Run focused mailbox tests**
- [ ] **Step 2: Run the project build and source/lint checks appropriate to the changed files**
- [ ] **Step 3: Inspect `git diff`, verify no production or unrelated files changed, and report evidence**
