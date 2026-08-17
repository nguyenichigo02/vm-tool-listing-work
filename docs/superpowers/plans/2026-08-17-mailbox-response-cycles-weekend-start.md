# Mailbox Response Cycles and Weekend Start Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every new customer email start or reset an auditable mailbox response cycle, with Friday-evening/weekend arrivals starting at Monday 08:00 Vietnam time while preserving completed response history.

**Architecture:** Keep `MailboxResponseMetric` as the one-row current-cycle snapshot used by the conversation list and overdue queries. Add `MailboxResponseCycle` history and one transactional response-cycle service that updates history plus snapshot for inbound sync, Gmail thread repair, and confirmed app replies. Centralize the weekend-start rule in a pure timezone-aware policy module; expose the current snapshot to the UI and cycle history to reports/backfill.

**Tech Stack:** Next.js 16 App Router, React 19, TypeScript, Prisma 7/PostgreSQL, Vitest, `date-fns-tz`, RT + getmail6 Gmail mailbox stack, Gmail Sent read-back, existing `/api/mailbox-proxy/[...path]` route.

## Global Constraints

- Use `Asia/Ho_Chi_Minh` for every weekday/clock decision; store UTC instants in PostgreSQL.
- Monday–Thursday arrivals start immediately at their message timestamp, even after 18:00.
- Friday arrivals at or before 18:00:00 start immediately; Friday after 18:00:00, Saturday, and Sunday arrivals start the following Monday at 08:00.
- The weekend rule changes only the start of a new/reset cycle; a cycle already running does not pause.
- Every newer inbound customer message resets the active cycle; only the first confirmed admin reply after that inbound closes it.
- Failed, queued, or unconfirmed replies do not stop a timer; proactive outbound mail without a pending cycle is a no-op.
- Preserve unrelated dirty-worktree changes and stage only files belonging to the implementation task being executed.
- Use top-level static imports; do not add dynamic imports inside functions.
- Do not mutate Gmail, read/unread flags, or production state during unit tests or rebuild dry-runs.
- Do not print Gmail passwords, RT tokens, email bodies, or SMTP credentials.
- Run focused mailbox tests before broad checks; report unrelated repository baseline failures separately.

**Approved spec:** `docs/superpowers/specs/2026-08-17-mailbox-response-cycles-weekend-start-design.md`

**Execution gate:** This plan is documentation only. Creating it does not authorize code, schema migration, backfill, deploy, restart, or production mutation. Implementation starts only after an explicit implementation request.

---

## File Map

- Create: `src/lib/mailboxes/response-time-policy.ts` — pure Vietnam-time effective-start and elapsed-duration rules.
- Create: `src/lib/mailboxes/response-time-policy.test.ts` — boundary tests for Monday–Thursday, Friday 18:00, Friday evening, and weekend arrivals.
- Modify: `prisma/schema.prisma` — add response-cycle state/history model and relations while retaining the current snapshot.
- Create: `prisma/migrations/20260817120000_mailbox_response_cycles/migration.sql` — additive cycle table, indexes, and snapshot metadata required by the service.
- Modify: `tests/mailbox-response-schema-source.test.ts` — schema/migration source contracts for cycle history and constraints.
- Modify: `src/lib/mailboxes/response-metrics.ts` — transactional state machine, cycle repository, current-snapshot projection, summary, overdue, and rebuild interfaces.
- Modify: `tests/mailbox-response-metrics.test.ts` — state transitions, reset behavior, duration clamping, duplicate events, and cycle summaries.
- Create: `src/lib/mailboxes/response-cycle-repository.test.ts` — repository contract tests using an injected fake repository.
- Modify: `src/lib/mailboxes/sync.ts` — send stable Gmail link IDs and chronological inbound/outbound events to the service; remove direct first-inbound/latest-outbound overwrites.
- Modify: `tests/mailbox-sync.test.ts` — verify inbound reset events, outbound completion events, ordering, and idempotent event inputs.
- Modify: `scripts/verified-rt-mailgate.ts` — replay resolved Gmail/RT messages through the cycle service instead of creating one lifetime metric.
- Modify: `tests/verified-rt-mailgate-response-metrics.test.ts` — verify mailgate sends cycle inputs and does not mutate Gmail state.
- Modify: `src/lib/mailboxes/reply-job.ts` — pass confirmed outbound link identity to the shared completion method and enrich actor data on duplicate confirmation.
- Modify: `tests/gmail-reply.test.ts` — verify only confirmed replies complete the current pending cycle.
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts` — update Gmail thread repair, list/detail serialization, cycle summary, and overdue route projections.
- Modify: `tests/mailbox-response-proxy-source.test.ts` — route contracts for cycle fields, report ranges, and repair replay.
- Modify: `src/lib/mailboxes/conversation-list-snapshot.ts` — normalize current pending/deferred/completed cycle state and retain reply-state correctness.
- Modify: `tests/mailbox-list-snapshot-normalizer.test.ts` — snapshot normalization for each cycle state.
- Modify: `src/app/(authed)/mailboxes/MailboxesClient.tsx` — render live pending/deferred/frozen badges and cycle-based dashboard labels.
- Modify: `src/app/(authed)/mailboxes/mailbox-response-ui-source.test.ts` and `tests/mailbox-ui-source.test.ts` — UI source contracts for current-cycle display and dashboard wording.
- Modify: `scripts/rebuild-mailbox-response-metrics.ts` — deterministic dry-run/write replay from stored Gmail links.
- Modify: `tests/mailbox-response-rebuild-source.test.ts` — dry-run, batching, idempotency, and no-Gmail-mutation source contracts.

---

## Task 1: Add the Centralized Vietnam-Time Policy

**Files:**
- Create: `src/lib/mailboxes/response-time-policy.ts`
- Create: `src/lib/mailboxes/response-time-policy.test.ts`

**Interfaces:**
- Produces `MAILBOX_RESPONSE_TIME_ZONE: "Asia/Ho_Chi_Minh"`.
- Produces `effectiveResponseStartAt(messageAt: Date): Date`.
- Produces `elapsedResponseMs(startAt: Date, endAt: Date): bigint`.
- Produces `isResponseStartDeferred(messageAt: Date): boolean` for UI/API metadata.

- [ ] **Step 1: Write failing boundary tests**

```ts
import { describe, expect, it } from "vitest";
import {
  effectiveResponseStartAt,
  elapsedResponseMs,
  isResponseStartDeferred,
} from "./response-time-policy";

describe("mailbox response start policy", () => {
  it.each([
    ["2026-08-17T15:00:00.000Z", "2026-08-17T15:00:00.000Z"], // Mon 22:00 ICT
    ["2026-08-21T11:00:00.000Z", "2026-08-21T11:00:00.000Z"], // Fri 18:00 ICT
    ["2026-08-21T11:00:01.000Z", "2026-08-24T01:00:00.000Z"], // Fri 18:00:01 ICT
    ["2026-08-22T03:00:00.000Z", "2026-08-24T01:00:00.000Z"], // Sat 10:00 ICT
    ["2026-08-23T08:00:00.000Z", "2026-08-24T01:00:00.000Z"], // Sun 15:00 ICT
  ])("maps %s to %s", (messageAt, expectedStart) => {
    expect(effectiveResponseStartAt(new Date(messageAt)).toISOString()).toBe(expectedStart);
  });

  it("does not defer Monday through Thursday late-night messages", () => {
    expect(isResponseStartDeferred(new Date("2026-08-17T15:00:00.000Z"))).toBe(false);
  });

  it("clamps a reply before a deferred start to zero", () => {
    expect(elapsedResponseMs(new Date("2026-08-24T01:00:00.000Z"), new Date("2026-08-23T12:00:00.000Z"))).toBe(0n);
  });
});
```

- [ ] **Step 2: Run the focused test and verify it fails for the missing policy exports**

Run: `npx vitest run src/lib/mailboxes/response-time-policy.test.ts`

Expected: FAIL because `response-time-policy.ts` and its exports do not yet exist.

- [ ] **Step 3: Implement the policy with named timezone conversion**

Use the installed `date-fns-tz` package in a top-level import. Convert the input instant to `Asia/Ho_Chi_Minh`, inspect local weekday and local clock, then construct the next Monday 08:00 local instant and convert it back to an absolute `Date`. Treat Friday `18:00:00.000` as immediate and any later Friday instant as deferred. Never use `getDay()` or a hard-coded UTC+7 offset for the business decision.

Implement elapsed duration as:

```ts
export function elapsedResponseMs(startAt: Date, endAt: Date): bigint {
  return BigInt(Math.max(0, endAt.getTime() - startAt.getTime()));
}
```

- [ ] **Step 4: Run the boundary suite and verify it passes**

Run: `npx vitest run src/lib/mailboxes/response-time-policy.test.ts`

Expected: PASS for all weekday, cutoff, weekend, and clamping cases.

- [ ] **Step 5: Run formatting on only the new policy files**

Run: `pnpm exec biome check src/lib/mailboxes/response-time-policy.ts src/lib/mailboxes/response-time-policy.test.ts`

Expected: PASS with no edits required.

---

## Task 2: Add Cycle History and Migration Contracts

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20260817120000_mailbox_response_cycles/migration.sql`
- Modify: `tests/mailbox-response-schema-source.test.ts`

**Interfaces:**
- Produces `MailboxResponseCycleState` with `PENDING` and `COMPLETED`.
- Produces `MailboxResponseCycle` rows linked to a conversation and optional customer/reply message links.
- Keeps `MailboxResponseMetric` one-to-one by conversation for the current snapshot.

- [ ] **Step 1: Extend the schema source test with concrete cycle contracts**

Assert that the schema contains the enum, `MailboxResponseCycle`, `customerMessageAt`, `responseStartedAt`, `adminReplyAt`, `responseDurationMs`, optional link IDs, cycle indexes, and inverse relations on Tenant, Store, Mailbox, User, MailboxConversation, and GmailMessageLink. Assert that the migration creates the table, the two state values, the conversation/customer-time and mailbox/customer-time indexes, and unique indexes for non-null source link IDs.

- [ ] **Step 2: Run the schema source test to capture the missing cycle contract**

Run: `npx vitest run tests/mailbox-response-schema-source.test.ts`

Expected: FAIL on the absent cycle model and migration strings.

- [ ] **Step 3: Add the Prisma enum, model, and inverse relations**

Add:

```prisma
enum MailboxResponseCycleState {
  PENDING
  COMPLETED
}

model MailboxResponseCycle {
  id                    String                    @id @default(cuid())
  tenantId              String                    @map("tenant_id")
  storeId               String                    @map("store_id")
  mailboxId             String                    @map("mailbox_id")
  conversationId        String                    @map("conversation_id")
  state                 MailboxResponseCycleState @default(PENDING)
  customerMessageLinkId String?                   @map("customer_message_link_id")
  customerMessageAt     DateTime                  @map("customer_message_at")
  responseStartedAt     DateTime                  @map("response_started_at")
  adminReplyMessageLinkId String?                 @map("admin_reply_message_link_id")
  adminReplyAt          DateTime?                 @map("admin_reply_at")
  adminReplyActorUserId String?                   @map("admin_reply_actor_user_id")
  responseDurationMs    BigInt?                   @map("response_duration_ms")
  createdAt             DateTime                  @default(now()) @map("created_at")
  updatedAt             DateTime                  @updatedAt @map("updated_at")

  tenant              Tenant             @relation(fields: [tenantId], references: [id])
  store               Store              @relation(fields: [storeId], references: [id], onDelete: Cascade)
  mailbox             Mailbox            @relation(fields: [mailboxId], references: [id], onDelete: Cascade)
  conversation        MailboxConversation @relation(fields: [conversationId], references: [id], onDelete: Cascade)
  customerMessageLink GmailMessageLink? @relation("MailboxResponseCycleCustomerMessage", fields: [customerMessageLinkId], references: [id], onDelete: SetNull)
  adminReplyMessageLink GmailMessageLink? @relation("MailboxResponseCycleAdminReply", fields: [adminReplyMessageLinkId], references: [id], onDelete: SetNull)
  adminReplyActor     User?              @relation("MailboxResponseCycleReplyActor", fields: [adminReplyActorUserId], references: [id], onDelete: SetNull)

  @@index([conversationId, customerMessageAt])
  @@index([mailboxId, customerMessageAt])
  @@index([tenantId, state, responseStartedAt])
  @@unique([conversationId, customerMessageLinkId])
  @@unique([adminReplyMessageLinkId])
  @@map("mailbox_response_cycles")
}
```

Add `responseCycles MailboxResponseCycle[]` to Tenant, User, Store, Mailbox, and MailboxConversation. Add named inverse relations to GmailMessageLink for customer and admin links. Add this nullable trace field and named relation to `MailboxResponseMetric` so the current snapshot always points to the cycle it represents:

```prisma
  currentCycleId String?               @unique @map("current_cycle_id")
  currentCycle   MailboxResponseCycle? @relation("MailboxResponseCurrentSnapshot", fields: [currentCycleId], references: [id], onDelete: SetNull)
```

Add the inverse `currentSnapshot MailboxResponseMetric? @relation("MailboxResponseCurrentSnapshot")` to `MailboxResponseCycle`.

- [ ] **Step 4: Write the additive SQL migration**

Create a timestamped migration that creates the enum and table, adds foreign keys with the specified delete behavior, creates the conversation/mailbox/reporting indexes, and creates unique indexes that allow multiple null link IDs but reject duplicate non-null source links. Do not rewrite or delete existing `mailbox_response_metrics` rows in this migration; the rebuild task owns data population.

- [ ] **Step 5: Validate Prisma and the schema source contract**

Run:

```bash
pnpm prisma validate
npx vitest run tests/mailbox-response-schema-source.test.ts
```

Expected: Prisma validation and the source contract both PASS. Do not run `prisma migrate deploy` against production from this task.

---

## Task 3: Implement the Transactional Response-Cycle Service

**Files:**
- Modify: `src/lib/mailboxes/response-metrics.ts`
- Modify: `tests/mailbox-response-metrics.test.ts`
- Create: `src/lib/mailboxes/response-cycle-repository.test.ts`

**Interfaces:**
- `recordCustomerMessage(input: { tenantId: string; storeId: string; mailboxId: string; conversationId: string; customerMessageLinkId?: string | null; messageAt: Date }): Promise<{ action: "CREATED" | "RESET" | "IGNORED" }>`.
- `recordAdminReply(input: { conversationId: string; adminReplyMessageLinkId?: string | null; actorUserId: string | null; repliedAt: Date }): Promise<{ action: "COMPLETED" | "ENRICHED" | "IGNORED" }>`.
- `listForSummary(input): Promise<ResponseCycleSummaryRow[]>` and `listOverdue(input): Promise<ResponseCycleSummaryRow[]>`.
- Existing `mailboxResponseMetrics` export remains available to minimize call-site churn, but its methods delegate to cycle-aware implementations.

- [ ] **Step 1: Replace old immutable-start tests with failing cycle tests**

Cover these exact transitions:

```ts
it("creates a pending cycle using the effective start", async () => {
  const result = await service.recordCustomerMessage({
    tenantId: "tenant-1", storeId: "store-1", mailboxId: "mailbox-1", conversationId: "conversation-1",
    customerMessageLinkId: "inbound-1", messageAt: new Date("2026-08-21T15:00:00.000Z"),
  });
  expect(result.action).toBe("CREATED");
  expect(repository.cycles[0]).toMatchObject({ state: "PENDING", responseStartedAt: new Date("2026-08-21T15:00:00.000Z") });
});

it("resets a pending cycle to the newest customer message", async () => {
  await recordInbound("inbound-1", "2026-08-17T09:00:00.000Z");
  const result = await recordInbound("inbound-2", "2026-08-17T10:00:00.000Z");
  expect(result.action).toBe("RESET");
  expect(repository.cycles[0]).toMatchObject({ customerMessageLinkId: "inbound-2", responseStartedAt: new Date("2026-08-17T10:00:00.000Z") });
});

it("creates a new cycle after a completed cycle", async () => {
  await recordInbound("inbound-1", "2026-08-17T09:00:00.000Z");
  await recordReply("outbound-1", "2026-08-17T10:00:00.000Z");
  const result = await recordInbound("inbound-2", "2026-08-17T11:00:00.000Z");
  expect(result.action).toBe("CREATED");
  expect(repository.cycles.filter((cycle) => cycle.state === "PENDING")).toHaveLength(1);
});

it("does not extend a completed cycle with another admin message", async () => {
  await recordInbound("inbound-1", "2026-08-17T09:00:00.000Z");
  await recordReply("outbound-1", "2026-08-17T10:00:00.000Z");
  const result = await recordReply("outbound-2", "2026-08-17T12:00:00.000Z");
  expect(result.action).toBe("IGNORED");
});
```

Also assert duplicate source IDs are no-ops, older inbound timestamps cannot roll state backward, reply-before-effective-start duration is `0n`, and actor-only confirmation can enrich a sync-created completion without changing its duration.

- [ ] **Step 2: Run the focused tests and verify the old service fails the new semantics**

Run: `npx vitest run tests/mailbox-response-metrics.test.ts src/lib/mailboxes/response-cycle-repository.test.ts`

Expected: FAIL on the new cycle transitions or on missing repository contracts.

- [ ] **Step 3: Add cycle-aware domain types and injected repository methods**

Keep pure functions (`durationMsBetween` compatibility wrapper, classification, and summary helpers) separate from Prisma. Define repository methods for `findCurrentCycle`, `createCycle`, `resetPendingCycle`, `completePendingCycle`, `findBySourceMessage`, `updateCurrentSnapshot`, and cycle listing. The repository must expose actual customer time separately from effective start so report bucketing never uses the delayed Monday timestamp.

- [ ] **Step 4: Implement `recordCustomerMessage` as one transaction**

Within the transaction, locate the latest cycle for the conversation and any cycle/source-link match. Return `IGNORED` for duplicate or older events. Update a pending cycle in place for a newer inbound; otherwise create a new pending cycle. Compute `responseStartedAt` only through `effectiveResponseStartAt`. Update the one-row `MailboxResponseMetric` snapshot to the new pending start and clear its reply/duration fields.

- [ ] **Step 5: Implement `recordAdminReply` as one transaction**

Find the current pending cycle. Return `IGNORED` if none exists or the outbound source link was already recorded. Compute `elapsedResponseMs`, set the cycle completed fields, and project the same reply/duration/actor onto `MailboxResponseMetric`. If the cycle is already completed and the existing actor is null while the incoming actor is known, update only the actor and return `ENRICHED`.

- [ ] **Step 6: Implement cycle-based classification and summary helpers**

Pending duration uses `elapsedResponseMs(responseStartedAt, now)`. Completed duration uses the stored `responseDurationMs`. `overdue` remains strictly greater than 24 hours. Summary rows are grouped by `customerMessageAt` month/range, average only completed durations, count pending conversations from the latest current cycle, and attribute completed duration to `adminReplyActorUserId` or `unassigned`.

- [ ] **Step 7: Run service tests and source checks**

Run:

```bash
npx vitest run tests/mailbox-response-metrics.test.ts src/lib/mailboxes/response-cycle-repository.test.ts tests/conversation-reply-state.test.ts
pnpm exec biome check src/lib/mailboxes/response-metrics.ts src/lib/mailboxes/response-cycle-repository.test.ts tests/mailbox-response-metrics.test.ts
```

Expected: PASS with no change to unrelated files.

---

## Task 4: Route All Inbound, Repair, and Confirmed-Reply Paths Through the Service

**Files:**
- Modify: `src/lib/mailboxes/sync.ts`
- Modify: `tests/mailbox-sync.test.ts`
- Modify: `scripts/verified-rt-mailgate.ts`
- Modify: `tests/verified-rt-mailgate-response-metrics.test.ts`
- Modify: `src/lib/mailboxes/reply-job.ts`
- Modify: `tests/gmail-reply.test.ts`
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`
- Modify: `tests/mailbox-response-proxy-source.test.ts`

**Interfaces:** Consume Task 1 policy and Task 3 `recordCustomerMessage`/`recordAdminReply`; produce a single event contract for every source of mailbox truth.

- [ ] **Step 1: Add failing source/behavior assertions for stable link IDs**

Assert sync passes `customerMessageLinkId` for inbound and `adminReplyMessageLinkId` for outbound; reply confirmation passes the persisted outbound link ID; mailgate and Gmail thread repair call the same service; and no path writes `responseStartedAt`/`responseDurationMs` directly from first-inbound/latest-outbound aggregation.

- [ ] **Step 2: Run the focused integration tests and capture failures**

Run:

```bash
npx vitest run tests/mailbox-sync.test.ts tests/verified-rt-mailgate-response-metrics.test.ts tests/gmail-reply.test.ts tests/mailbox-response-proxy-source.test.ts
```

Expected: FAIL on the new input fields and on direct obsolete reconstruction assertions.

- [ ] **Step 3: Update sync event collection and persistence**

When a message link is persisted, include its link ID, direction, and Gmail internal date in the response event arrays. Process touched conversation events in chronological order before calling the service. Remove the direct `responseStartedAt = first inbound` and `latestReply = last outbound` upsert block; the service owns all metric writes. Preserve existing conversation article counts, preview, unread reconciliation, and last-customer-message updates.

- [ ] **Step 4: Update the verified RT mailgate path**

For each inbound message resolved into a conversation, pass the durable Gmail link ID and internal date to `recordCustomerMessage`. Do not mark Gmail read, move labels, send mail, or infer an actor in this path. Keep the existing RT verification behavior unchanged.

- [ ] **Step 5: Update reply confirmation and duplicate handling**

After the outbound Gmail link is persisted and Sent read-back succeeds, pass its link ID and actor to `recordAdminReply`. If sync already created the completion, call the service anyway so it can return `ENRICHED` when the actor was previously unknown. If Gmail confirmation fails, leave the current cycle pending.

- [ ] **Step 6: Make Gmail thread repair replay chronological events**

Replace the earliest-inbound/latest-outbound shortcut in `repairResponseMetricFromGmailThread` with sorted message replay. Classify direction using the mailbox address, pass stable cached link IDs when available, and call the same service for each event. Return the current snapshot shape for the existing detail response.

- [ ] **Step 7: Run integration tests and verify no direct writes remain**

Run:

```bash
npx vitest run tests/mailbox-sync.test.ts tests/verified-rt-mailgate-response-metrics.test.ts tests/gmail-reply.test.ts tests/mailbox-response-proxy-source.test.ts tests/mailbox-sync-linkage-source.test.ts
rg -n "responseStartedAt:|responseDurationMs:|latestAdminReplyAt:" src/lib/mailboxes/sync.ts scripts/verified-rt-mailgate.ts src/lib/mailboxes/reply-job.ts 'src/app/api/mailbox-proxy/[...path]/route.ts'
```

Expected: tests PASS; any remaining field writes are inside the centralized response-cycle service or explicit serialization, not ingestion-side first/latest aggregation.

---

## Task 5: Expose Current Cycle State and Cycle-Based Reports

**Files:**
- Modify: `src/lib/mailboxes/conversation-list-snapshot.ts`
- Modify: `tests/mailbox-list-snapshot-normalizer.test.ts`
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`
- Modify: `tests/mailbox-response-proxy-source.test.ts`

**Interfaces:** Produce a stable list/detail response with `customerMessageAt`, `responseStartedAt`, `state`, `latestAdminReplyAt`, `responseDurationMs`, and `startDeferred` for the current cycle. Produce summary fields that distinguish cycle counts from pending conversation counts.

- [ ] **Step 1: Add failing normalizer and route contract tests**

Add fixtures for pending-started, pending-deferred, completed, and null metrics. Assert that reply state compares the latest customer message against the current snapshot reply, not an older cycle. Assert summary output includes `totalCycles`, `completedCycles`, `pendingConversations`, `overdueCycles`, `averageResponseDurationMs`, `maxResponseDurationMs`, and `oldestPendingAgeMs`.

- [ ] **Step 2: Run focused API/list tests and verify missing fields**

Run: `npx vitest run tests/mailbox-list-snapshot-normalizer.test.ts tests/mailbox-response-proxy-source.test.ts tests/mailbox-list-db-source.test.ts`

Expected: FAIL because current serialization omits state, actual customer time, deferred status, and cycle-based summary names.

- [ ] **Step 3: Update the list/detail Prisma selects and normalizer**

Select current snapshot fields plus `lastCustomerMessageAt`. Serialize actual/effective times and state. For a pending cycle, include `startDeferred` when `responseStartedAt` is after the current server time. Preserve existing `replyState` and all label/note/list pagination fields.

- [ ] **Step 4: Update summary and overdue handlers**

Use cycle history for date filtering by `customerMessageAt`. Include only the latest current pending cycle when calculating pending conversation counts. Keep overdue active-Inbox scoping. Return the explicit cycle-based fields and retain old keys only as a same-deployment compatibility alias with documented meanings.

- [ ] **Step 5: Update Gmail repair response projection**

After chronological replay, serialize the current cycle snapshot exactly as list/detail does. Do not expose internal source-link IDs unless the UI needs them for diagnostics.

- [ ] **Step 6: Run focused API/list checks**

Run:

```bash
npx vitest run tests/mailbox-list-snapshot-normalizer.test.ts tests/mailbox-response-proxy-source.test.ts tests/mailbox-list-db-source.test.ts tests/conversation-reply-state.test.ts
pnpm exec biome check src/lib/mailboxes/conversation-list-snapshot.ts 'src/app/api/mailbox-proxy/[...path]/route.ts'
```

Expected: PASS.

---

## Task 6: Update Mailbox Badges and Dashboard Copy

**Files:**
- Modify: `src/app/(authed)/mailboxes/MailboxesClient.tsx`
- Modify: `src/app/(authed)/mailboxes/mailbox-response-ui-source.test.ts`
- Modify: `tests/mailbox-ui-source.test.ts`

**Interfaces:** Consume current-cycle API fields from Task 5 and expose one-minute live pending display without reproducing server calendar logic.

- [ ] **Step 1: Add failing UI source assertions**

Assert the component has branches for `PENDING` started, `PENDING` deferred, and `COMPLETED`; uses `responseStartedAt` plus `relativeTimeNow` for live display; clamps pending values; renders `Starts Mon 08:00`; and labels average/count metrics as cycles versus conversations.

- [ ] **Step 2: Run the UI source tests and verify the old completed-only behavior fails**

Run: `npx vitest run src/app/'(authed)'/mailboxes/mailbox-response-ui-source.test.ts tests/mailbox-ui-source.test.ts`

Expected: FAIL because the current row only renders a badge when `responseDurationMs` is non-null.

- [ ] **Step 3: Add the current-cycle display derivation**

Implement a pure local display helper in the component or a small adjacent module:

```ts
type ResponseCycleDisplay =
  | { kind: "PENDING"; label: string; durationMs: number; deferred: boolean }
  | { kind: "COMPLETED"; label: string; durationMs: number };
```

For pending cycles, use `Math.max(0, relativeTimeNow - Date.parse(responseStartedAt))`. If the server marks the start as deferred and the duration is zero, render `Starts Mon 08:00`; otherwise render `formatDuration`. For completed cycles, render the stored duration without recomputing it. Apply the existing danger style only when the displayed duration exceeds 24 hours.

- [ ] **Step 4: Reset stale replied UI from current-cycle state**

Ensure `replyState` is derived from latest customer timestamp/current reply. A new customer message must remove the reply icon and show the pending badge after the next list refresh. Do not use the previous cycle's `latestAdminReplyAt` for this branch.

- [ ] **Step 5: Update dashboard labels and captions**

Change labels/captions so `Avg response time` clearly says completed cycles, total/replied counts say cycles, and pending count says conversations. Keep the existing 24-hour danger styling and bounded mailbox layout.

- [ ] **Step 6: Run UI source checks and formatting**

Run:

```bash
npx vitest run src/app/'(authed)'/mailboxes/mailbox-response-ui-source.test.ts tests/mailbox-ui-source.test.ts
pnpm exec biome check 'src/app/(authed)/mailboxes/MailboxesClient.tsx' src/app/'(authed)'/mailboxes/mailbox-response-ui-source.test.ts tests/mailbox-ui-source.test.ts
```

Expected: PASS.

---

## Task 7: Rebuild Existing Data Through the State Machine

**Files:**
- Modify: `scripts/rebuild-mailbox-response-metrics.ts`
- Modify: `tests/mailbox-response-rebuild-source.test.ts`

**Interfaces:** Consume stored `GmailMessageLink` rows and Task 3 service; produce deterministic cycle history/current snapshots with `--dry-run`, `--mailbox-id`, batching, cursor, and progress totals.

- [ ] **Step 1: Add failing rebuild safety contracts**

Assert the script accepts `--dry-run`, `--mailbox-id`, `--batch-size`, and `--cursor`; orders links chronologically; calls the shared cycle service; reports examined/created/completed/pending/skipped/failure totals; and contains no Gmail client, IMAP mutation, label mutation, or read/unread operation.

- [ ] **Step 2: Run rebuild source tests and verify the old first/latest algorithm fails**

Run: `npx vitest run tests/mailbox-response-rebuild-source.test.ts`

Expected: FAIL on the required flags and chronological cycle replay assertions.

- [ ] **Step 3: Implement deterministic batching and event replay**

Load active conversations with their linked Gmail messages in ascending `(conversationId, gmailInternalDate, createdAt, id)` order. For each inbound/outbound link, call the shared service with the stable link ID. Persist only when `dryRun` is false. Use the existing cursor style and return the next conversation ID for restartable batches.

- [ ] **Step 4: Make reruns idempotent and preserve unknown actors**

Rerunning the same batch must return zero new cycles/completions after the first write. Do not infer historical actor IDs. If a current snapshot has an actor that matches the same outbound completion, preserve it; otherwise leave the cycle actor null/`unassigned`.

- [ ] **Step 5: Run the rebuild source test and a dry-run help check**

Run:

```bash
npx vitest run tests/mailbox-response-rebuild-source.test.ts
npx tsx scripts/rebuild-mailbox-response-metrics.ts --help
```

Expected: PASS and a help output that documents dry-run as the default-safe mode. Do not pass live database credentials or a production mailbox in this task.

---

## Task 8: Full Focused Verification and Handoff Checkpoint

**Files:** No new files; verify the files changed by Tasks 1–7.

- [ ] **Step 1: Run all focused response-cycle tests**

Run:

```bash
npx vitest run \
  src/lib/mailboxes/response-time-policy.test.ts \
  tests/mailbox-response-metrics.test.ts \
  src/lib/mailboxes/response-cycle-repository.test.ts \
  tests/mailbox-response-schema-source.test.ts \
  tests/mailbox-sync.test.ts \
  tests/verified-rt-mailgate-response-metrics.test.ts \
  tests/gmail-reply.test.ts \
  tests/mailbox-response-proxy-source.test.ts \
  tests/mailbox-list-snapshot-normalizer.test.ts \
  src/app/'(authed)'/mailboxes/mailbox-response-ui-source.test.ts \
  tests/mailbox-ui-source.test.ts \
  tests/mailbox-response-rebuild-source.test.ts
```

Expected: all focused response-cycle tests PASS.

- [ ] **Step 2: Validate Prisma and run the production build**

Run:

```bash
pnpm prisma validate
pnpm prisma generate
pnpm build
```

Expected: Prisma validation/generation and the build pass. If a stale `.next` artifact produces `ENOTEMPTY`, clear only the stale `.next` build artifact and rerun; do not reset or discard source changes.

- [ ] **Step 3: Run diff and worktree safety checks**

Run:

```bash
git diff --check
git status --short
git diff --cached --name-status | awk '$1 == "D" && $2 ~ /^tests\// {print}'
```

Expected: no whitespace errors, no deleted tracked tests, and unrelated pre-existing worktree changes remain identifiable and unstaged.

- [ ] **Step 4: Report the execution boundary**

Report focused test/build results separately from any known repository-wide baseline failures. Do not claim production schema, mailbox, Gmail, PM2, or backfill state changed unless a separate explicit production authorization is provided.

---

## Execution Handoff

When implementation is explicitly authorized, execute Tasks 1–8 in order. Each task should be reviewed and committed atomically by its executor, with no unrelated dirty-worktree files staged. Use `superpowers:subagent-driven-development` or `superpowers:executing-plans` for execution as required by the plan header.
