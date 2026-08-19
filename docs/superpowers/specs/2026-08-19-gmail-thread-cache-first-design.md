# Gmail Thread Cache-First Design

**Date:** 2026-08-19

## Goal

Remove live Gmail IMAP refresh from the critical path when a conversation already has a complete cached thread, while preserving live fetch for incomplete caches and repairing unresolved inline-image bodies in a durable worker.

## Current problem

`handleGetConversation` treats `complete && needsRefresh` as a synchronous live-fetch case. The route waits for the 12-second Gmail detail timeout before returning the complete cached links. The existing fallback, connection close, and in-flight request deduplication prevent a 504 for complete caches but do not remove the wait.

## Design

1. A complete cached Gmail thread is always rendered from `gmailMessageLink` immediately.
2. If the cache inspection reports `needsRefresh`, the route enqueues one deterministic `gmail-thread-repair` job and still returns the cached response.
3. An incomplete cache remains synchronous: the route may fetch Gmail live; Gmail-only detail returns 504 when that fetch fails, while RT-backed detail keeps its RT-history fallback.
4. The repair worker decrypts the mailbox credential, acquires `gmail-imap:v1:{mailboxId}` through `acquireMailboxImapLock`, fetches the thread, and persists only the existing link bodies/content types. A lost lock closes the active Gmail connection.
5. The route and worker share the same Gmail fetch/cache-persistence module. The route retains its 12-second timeout; the worker relies on the adapter operation timeout and lock-loss fencing.
6. Repair jobs use `gmail-thread-repair-{mailboxId}-{gmailThreadId}` as the job ID and bounded completed/failed-job retention so concurrent opens deduplicate without retaining jobs forever.

## Non-goals

- Do not change Gmail MIME parsing or inline-CID resolution.
- Do not move response-metric repair to the worker in this change; benchmark that separate database work after IMAP is removed from the request path.
- Do not change incomplete-cache fallback semantics.

## Success criteria

- Complete cache with unresolved CID never calls `fetchGmailThreadMessages` from the detail request.
- Repeated enqueue attempts use one deterministic job ID.
- Repair worker uses the distributed mailbox IMAP lock and releases it on success or failure.
- Existing incomplete-cache and RT fallback behavior remains covered by tests.
