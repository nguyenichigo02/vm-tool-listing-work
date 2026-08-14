# InkHub Actual Cost Backfill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a dry-run-first standalone CLI that enqueues historical InkHub cost refresh jobs without changing Triple Whale Sync All.

**Architecture:** Reuse the existing `InkhubOrderSyncJob` `backfill` kind, `enqueueInkhubBackfillSync`, and `inkhub-order-sync` worker. Keep argument parsing and target/job orchestration pure and testable; keep Prisma lookup and process lifecycle in the CLI entrypoint.

**Tech Stack:** TypeScript, `tsx`, Prisma 7, BullMQ, Vitest

## Global Constraints

- The command must require an explicit `--dry-run` or `--enqueue` mode.
- The default target is all active tenant stores with a non-null `inkhubShopId`; `--store-id` narrows it.
- Date bounds are normalized to ISO strings before entering the queue.
- The CLI must not import or call Triple Whale queue functions.
- Existing workers and order upsert semantics are reused; no schema changes or migrations.
- Production execution is documented but not run by implementation.

---

### Task 1: Implement and test CLI argument and target orchestration

**Files:**
- Create: `src/lib/inkhub/backfill-cli.ts`
- Test: `src/lib/inkhub/backfill-cli.test.ts`

- [x] Parse tenant, optional store, date range, and exactly one execution mode.
- [x] Normalize date-only and offset datetime values.
- [x] Resolve mapped stores through an injected dependency.
- [x] Print-only dry-run behavior and sequential per-store enqueue behavior are covered by tests.

### Task 2: Add the standalone CLI entrypoint

**Files:**
- Create: `scripts/backfill-inkhub-order-costs.ts`
- Create: `scripts/inkhub-backfill-source.test.ts`
- Modify: `package.json`

- [x] Query tenant-scoped active mapped stores.
- [x] Enqueue existing `backfill-inkhub-orders` jobs only in `--enqueue` mode.
- [x] Print JSON targets and job IDs for operator auditability.
- [x] Add `inkhub:backfill-costs` package command.

### Task 3: Document production runbook and verify

**Files:**
- Create: `docs/runbooks/inkhub-actual-cost-backfill.md`
- Create: `docs/superpowers/specs/2026-08-14-inkhub-actual-cost-backfill-design.md`

- [x] Document dry-run, enqueue, one-store, all-store, worker, and verification flows.
- [x] Run focused parser/source/queue/sync tests.
- [x] Run formatting, build, and scoped regression checks.
