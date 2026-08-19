# Mailbox Gmail Thread Timeout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Gmail conversation detail resilient to stale inline-image cache rows and slow IMAP fetches without changing the API response shape.

**Architecture:** A pure cache-classification helper distinguishes complete displayable cache from cache that needs a live refresh. The mailbox proxy retains complete cached messages as a fallback, fences the active Gmail adapter on route timeout, deduplicates one live fetch per mailbox/thread, and persists successfully parsed bodies back into existing message-link rows.

**Tech Stack:** TypeScript, Next.js route handler, Prisma, ImapFlow, Vitest, Biome.

**Spec:** `docs/superpowers/specs/2026-08-19-mailbox-gmail-thread-timeout-design.md`

## Global Constraints

- Keep the existing 12-second route timeout in this slice; do not solve the issue by timeout inflation alone.
- Do not change the JSON response shape or Gmail unread/label behavior.
- Cache repair may update only existing links scoped to the requested mailbox and Gmail thread.
- No migration, production command, live Gmail mutation, or unrelated refactor.
- Every production-code change must have a failing test observed first.

---

### Task 1: Add the cache classification helper

**Files:**
- Create: `src/lib/mailboxes/gmail-thread-cache.ts`
- Test: `tests/gmail-thread-cache.test.ts`

**Interfaces:**
- Consumes: cached Gmail link rows containing `body` and `expectedCount`.
- Produces: `inspectGmailThreadCache(links, expectedCount)` returning `{ complete, needsRefresh }`.

- [x] **Step 1: Write failing helper tests**

Add tests for these exact cases:

```ts
expect(inspectGmailThreadCache([
  { body: '<img src="cid:image0.jpeg">' },
  { body: '<p>reply</p>' },
], 2)).toEqual({ complete: true, needsRefresh: true });

expect(inspectGmailThreadCache([
  { body: '<img src="data:image/png;base64,abc">' },
], 1)).toEqual({ complete: true, needsRefresh: false });

expect(inspectGmailThreadCache([{ body: '<p>only one</p>' }], 2)).toEqual({
  complete: false,
  needsRefresh: false,
});
```

- [x] **Step 2: Run the focused test and verify the expected missing-module failure**

Run: `./node_modules/.bin/vitest run tests/gmail-thread-cache.test.ts`

Expected: FAIL because `src/lib/mailboxes/gmail-thread-cache.ts` does not yet exist.

- [x] **Step 3: Implement the pure classifier**

Use the existing `hasUnresolvedInlineImageReference` helper and return
`complete: false` for empty/incomplete rows. Do not include Prisma or network
dependencies in this module.

- [x] **Step 4: Run the focused test and verify it passes**

Run: `./node_modules/.bin/vitest run tests/gmail-thread-cache.test.ts`

Expected: all helper tests pass.

### Task 2: Add route-level cache fallback, repair, timeout fencing, and deduplication

**Files:**
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts:67-210,920-1210`
- Test: `tests/mailbox-proxy-source.test.ts`

**Interfaces:**
- Consumes: `inspectGmailThreadCache`, `createGmailAdapter`, and existing
  `GmailMessageMetadata` rows.
- Produces: the existing conversation detail JSON, with complete cached
  messages used when live Gmail cannot finish within the route budget.

- [x] **Step 1: Add failing route contract tests**

Extend the source contract suite to require:

```ts
expect(body).toContain("closeActiveConnection");
expect(body).toContain("serving complete cached thread");
expect(body).toContain("gmailMessageLink.update");
expect(body).toContain("inFlightGmailThreadFetches");
```

Replace the old assertion that unresolved inline images make the cache
unconditionally unusable with assertions that the route both refreshes and
retains a complete cache fallback.

- [x] **Step 2: Run the route source tests and verify they fail**

Run: `./node_modules/.bin/vitest run tests/mailbox-proxy-source.test.ts`

Expected: FAIL because the timeout fencing, fallback, repair, and in-flight
fetch behavior are not present.

- [x] **Step 3: Wire cache classification into both Gmail-only and RT-backed detail paths**

Keep the cached links available when the cache is complete. Use
`needsRefresh` only to decide whether to attempt live Gmail. Preserve the
existing cache-only fast path for clean cache rows.

- [x] **Step 4: Fence the active adapter when the route timeout fires**

Instantiate the adapter before starting `fetchThreadMessages`, pass a timeout
callback to the existing `withTimeout` helper, and call:

```ts
void gmailAdapter.closeActiveConnection();
```

The callback must be best-effort and must not replace the original timeout
error. Keep the current 12-second constant.

- [x] **Step 5: Deduplicate live fetches per mailbox and Gmail thread**

Add a module-level map keyed by `${mailboxId}:${gmailThreadId}`. Reuse an
existing promise while it is active and remove the map entry in `finally` only
if it still points to that promise. A timed-out fetch must be fenced before its
entry is removed.

- [x] **Step 6: Return complete cache on live fetch failure**

For Gmail-only conversations, return the cached normalized threads with HTTP
200 when the cache is complete. Keep HTTP 504 only when there is no complete
cached body. For RT-backed conversations, prefer complete Gmail cache, then
live Gmail, then existing RT history.

- [x] **Step 7: Persist successful live bodies to existing links**

After a successful live fetch, query matching links by `mailboxId`,
`gmailThreadId`, and returned `gmailMessageId`. Update only `body` and
`contentType` for rows that already exist. Log repair failure and continue
serving the live response.

- [x] **Step 8: Run the route source tests and verify they pass**

Run: `./node_modules/.bin/vitest run tests/mailbox-proxy-source.test.ts`

Expected: all route source contracts pass.

### Task 3: Verify adapter close behavior and regression coverage

**Files:**
- Modify: `tests/gmail-client.test.ts`

- [x] **Step 1: Add a close-hook test**

Create an adapter with a mock active connection and assert that
`closeActiveConnection()` calls the client's `close` method and does not expose
credentials or alter Gmail flags.

- [x] **Step 2: Run the focused Gmail test and verify the existing close behavior**

Run: `./node_modules/.bin/vitest run tests/gmail-client.test.ts`

Expected: FAIL only for the new close-hook assertion if the mock does not yet
expose the required close behavior.

- [x] **Step 3: Run the focused Gmail test again**

Add `close: vi.fn()` to the fixture only where needed, then run:
`./node_modules/.bin/vitest run tests/gmail-client.test.ts`

Expected: all Gmail adapter tests pass.

### Task 4: Full focused verification and handoff

**Files:**
- Verify: all changed files and the two new test/spec files.

- [x] **Step 1: Run the combined focused suite**

Run: `./node_modules/.bin/vitest run tests/gmail-thread-cache.test.ts tests/mailbox-proxy-source.test.ts tests/gmail-client.test.ts tests/email-body-renderer.test.ts`

Expected: exit code 0 with zero failed tests.

- [x] **Step 2: Run formatting/lint on the new helper and tests**

Run: `./node_modules/.bin/biome check src/lib/mailboxes/gmail-thread-cache.ts src/app/api/mailbox-proxy/[...path]/route.ts tests/gmail-thread-cache.test.ts tests/mailbox-proxy-source.test.ts tests/gmail-client.test.ts`

Expected: no diagnostics for the new helper/test files. The pre-existing route file
still reports its existing import/complexity diagnostics when checked directly.

- [x] **Step 3: Run `git diff --check` and inspect the diff**

Run: `git diff --check && git status --short && git diff --stat`

Expected: no whitespace errors; unrelated dirty-worktree files remain untouched.

- [x] **Step 4: Report verification boundaries**

Report focused test/lint results separately from any unrelated baseline build or
type-check failures. Do not claim production is fixed until a separately
authorized deployment and browser verification are completed.
