# PostgreSQL Query Performance Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the confirmed mailbox/order correctness bugs and reduce production query volume and data transfer for mailbox, sync, Inkhub, analytics, and AI usage paths.

**Architecture:** Keep the existing Prisma adapter and route boundaries. Use Prisma `groupBy` for count fan-in, tagged `Prisma.sql` for date/join aggregates that Prisma cannot express without loading rows, and schema indexes for confirmed filter/join/order shapes. Preserve response fields used by the current UI and remove only the unused `statusCounts` field.

**Tech Stack:** Next.js App Router route handlers, TypeScript, Prisma 7 with `@prisma/adapter-pg`, PostgreSQL, Vitest/Node tests.

## Global Constraints

- Preserve unrelated dirty-worktree changes; do not reset, stage, commit, push, deploy, or run production mutations.
- Use top-level static imports only.
- Keep production database access through `src/lib/db.ts` and tagged SQL parameters.
- Keep database changes in migration files; for very large production tables, allow the operator to pre-create the same named indexes with `CONCURRENTLY` before `prisma migrate deploy`.
- Existing UI contracts must continue to provide `conversationCount`, `unreadCount`, `totalElements`, and `totalPages`.

---

### Task 1: Regression coverage for correctness and API contract

**Files:**
- Modify: `src/lib/analytics/listing-orders.ts`
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`
- Test: add focused source/behavior tests beside the affected modules using the repository's existing test conventions.

- [x] Write a failing regression test proving listing order stats groups by the effective `COALESCE` listing ID and no longer produces PostgreSQL `42803`.
- [x] Add coverage for the approved mailbox search contract: a non-empty `q` searches the whole mailbox and replaces view/label/status filters.
- [x] Write a failing contract test proving `/labels` no longer emits `statusCounts` while still emitting user-label `conversationCount`.
- [x] Run only the new tests and confirm each fails for the intended pre-fix behavior.

### Task 2: Correctness and dead-query removal

**Files:**
- Modify: `src/lib/analytics/listing-orders.ts`
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`

- [x] Change the listing stats `GROUP BY` to match the selected effective listing expression.
- [x] Preserve the approved mailbox search behavior where `q` intentionally replaces status and label filters.
- [x] Remove the unused three-query `statusCounts` branch and response field.
- [x] Keep `conversationCount`, `unreadCount`, and pagination metadata unchanged.
- [x] Run the focused regression tests and confirm they pass.

### Task 3: Fan-in active mailbox counts

**Files:**
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`
- Test: focused mailbox route/source tests.

- [x] Replace per-user-label conversation counts with one `conversationLabel.groupBy` query.
- [x] Replace per-mailbox unread counts with one `mailboxConversation.groupBy` query.
- [x] Replace delete-label relation loading with Prisma `_count` while preserving `affectedConversationCount`.
- [x] Keep exact conversation `totalElements` count for the current UI pagination contract.
- [x] Run mailbox UI/source and route tests.

### Task 4: Production-shaped indexes and sync lookup reduction

**Files:**
- Modify: `prisma/schema.prisma`
- Modify: `src/lib/inkhub/sync.ts`
- Modify: `src/lib/mailboxes/sync.ts`
- Test: Inkhub/mailbox sync regression tests.

- [x] Add indexes for variant ID/SKU, listing tenant/store/product lookup, order tenant/listing aggregation, message-link conversation/date lookup, and label-operation mailbox/state/type lookup.
- [x] Add the unread conversation index required by the grouped mailbox count and trigram indexes for large mailbox substring search.
- [x] Preload Inkhub listing variants/products for each bounded order batch and retain deterministic fallback matching.
- [x] Preload Gmail links/conversations/labels where safe without changing label inheritance or metric semantics.
- [x] Run focused sync tests and validate Prisma schema validation.

### Task 5: Database-side analytics aggregation

**Files:**
- Modify: `src/lib/analytics/queries.ts`
- Modify: `src/lib/ai/usage.ts`
- Test: analytics and AI usage tests.

- [x] Replace order-by-day row loading with a parameterized PostgreSQL date aggregate while preserving zero-filled date buckets.
- [x] Replace top-design all-orders loading with a tenant-scoped join/group/order/limit query while preserving current listing-based semantics.
- [x] Replace AI usage event loading with database aggregates for day/provider/model buckets.
- [x] Preserve numeric/date serialization expected by existing API consumers.
- [x] Run focused analytics tests.

### Task 6: Verification

**Files:**
- No additional source files.

- [x] Run focused tests for every changed module.
- [x] Run the available build and Prisma validation/generate commands; full repository typecheck is blocked by pre-existing dirty-worktree test/type errors.
- [x] Run `git diff --check` for tracked changes and whitespace checks for new artifacts.
- [x] Review the final diff to ensure no unrelated dirty changes were modified.
- [x] Report production-only migration/index and `EXPLAIN (ANALYZE, BUFFERS)` validation requirements.
