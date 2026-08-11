# Mailbox Stable Reply Order Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep support conversations in place after admin replies, move them by new customer activity, and show a durable `Replied` badge until the customer replies again.

**Architecture:** Persist the latest inbound customer timestamp directly on `MailboxConversation` so PostgreSQL can paginate and sort without aggregating message links on every request. Keep `lastActivityAt` for full-thread activity and Sent ordering, derive the reply badge from `latestAdminReplyAt >= lastCustomerMessageAt`, and expose the derived state through the existing conversation-list snapshot.

**Tech Stack:** Next.js App Router, React, TypeScript, Prisma/PostgreSQL, Vitest, existing Gmail mailbox sync and queued reply worker.

**Approved spec:** `docs/superpowers/specs/2026-08-11-mailbox-stable-reply-order-design.md`

## Global Constraints

- Preserve all unrelated dirty-worktree changes, including the current mailbox queue and attachment work.
- Use top-level static imports only.
- Do not send email, modify Gmail state, mark messages read/unread, deploy, restart services, stage, commit, or push while implementing locally unless separately authorized.
- A successful outbound reply must not change support-view ordering.
- A newer inbound customer email must move the conversation according to its inbound timestamp and clear the derived `Replied` state.
- Sent remains ordered by full activity.
- Failed, queued, sending, and unknown jobs must not produce the durable badge.
- Keep the existing response-time KPI semantics unchanged.

---

## File Map

- Modify: `prisma/schema.prisma` — add `MailboxConversation.lastCustomerMessageAt` and its queue index.
- Create: `prisma/migrations/20260811120000_mailbox_last_customer_message_at/migration.sql` — add and backfill the inbound timestamp safely.
- Create: `src/lib/mailboxes/conversation-list-order.ts` — own support-versus-Sent ordering.
- Create: `src/lib/mailboxes/conversation-reply-state.ts` — derive whether the latest customer message has been replied to.
- Modify: `src/lib/mailboxes/sync.ts` — maintain the latest inbound timestamp during Gmail persistence/reconciliation.
- Modify: `src/lib/mailboxes/conversation-list-snapshot.ts` — expose a derived reply state to the client.
- Modify: `tests/mailbox-list-snapshot-normalizer.test.ts` — verify normalized reply state.
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts` — select the ordering policy from the chosen label.
- Modify: `src/app/(authed)/mailboxes/MailboxesClient.tsx` — render `Replied` without overriding `New` or `Closed`.
- Create: `src/lib/mailboxes/conversation-list-order.test.ts` — unit-test ordering policy.
- Create: `src/lib/mailboxes/conversation-reply-state.test.ts` — unit-test reply-state transitions.
- Create: `src/lib/mailboxes/mailbox-stable-order-schema-source.test.ts` — test schema and migration contracts.
- Modify: `src/lib/mailboxes/mailbox-sync-source.test.ts` — test sync maintenance hooks.
- Modify: `tests/mailbox-proxy-source.test.ts` — test route integration.
- Modify: `tests/mailbox-ui-source.test.ts` — test badge integration and copy.

---

### Task 1: Add And Backfill The Latest Customer Timestamp

**Files:**
- Create: `src/lib/mailboxes/mailbox-stable-order-schema-source.test.ts`
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20260811120000_mailbox_last_customer_message_at/migration.sql`

**Interfaces:**
- Produces: `MailboxConversation.lastCustomerMessageAt: Date | null` for sync and list ordering.

- [ ] **Step 1: Write the failing schema and migration contract test**

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("mailbox stable reply order schema", () => {
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  const migration = readFileSync(
    "prisma/migrations/20260811120000_mailbox_last_customer_message_at/migration.sql",
    "utf8",
  );

  it("stores and indexes the latest customer message", () => {
    expect(schema).toMatch(
      /lastCustomerMessageAt\s+DateTime\?\s+@map\("last_customer_message_at"\)/,
    );
    expect(schema).toContain(
      "@@index([mailboxId, status, lastCustomerMessageAt])",
    );
    expect(migration).toContain(
      'ADD COLUMN "last_customer_message_at" TIMESTAMP(3)',
    );
  });

  it("backfills only inbound Gmail links", () => {
    expect(migration).toContain('WHERE "direction" = \'INBOUND\'');
    expect(migration).toContain(
      'MAX(COALESCE("gmail_internal_date", "created_at"))',
    );
  });
});
```

- [ ] **Step 2: Run the test and confirm the expected failure**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/mailbox-stable-order-schema-source.test.ts
```

Expected: FAIL because the migration file and Prisma field do not exist.

- [ ] **Step 3: Add the Prisma field and index**

Add to `MailboxConversation` next to `lastActivityAt`:

```prisma
lastCustomerMessageAt DateTime? @map("last_customer_message_at")
```

Add this index while retaining the existing activity indexes:

```prisma
@@index([mailboxId, status, lastCustomerMessageAt])
```

- [ ] **Step 4: Add the SQL migration with an inbound-only backfill**

```sql
ALTER TABLE "mailbox_conversations"
  ADD COLUMN "last_customer_message_at" TIMESTAMP(3);

UPDATE "mailbox_conversations" AS conversation
SET "last_customer_message_at" = inbound."message_at"
FROM (
  SELECT
    "conversation_id",
    MAX(COALESCE("gmail_internal_date", "created_at")) AS "message_at"
  FROM "gmail_message_links"
  WHERE "direction" = 'INBOUND'
    AND "conversation_id" IS NOT NULL
  GROUP BY "conversation_id"
) AS inbound
WHERE conversation."id" = inbound."conversation_id";

CREATE INDEX "mailbox_conversations_mailbox_id_status_last_customer_message_at_idx"
  ON "mailbox_conversations"("mailbox_id", "status", "last_customer_message_at");
```

- [ ] **Step 5: Verify the schema contract**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/mailbox-stable-order-schema-source.test.ts
pnpm exec prisma validate
```

Expected: both PASS. Do not apply the migration to a database in this task.

---

### Task 2: Define Stable Ordering And Reply-State Policies

**Files:**
- Create: `src/lib/mailboxes/conversation-list-order.ts`
- Create: `src/lib/mailboxes/conversation-list-order.test.ts`
- Create: `src/lib/mailboxes/conversation-reply-state.ts`
- Create: `src/lib/mailboxes/conversation-reply-state.test.ts`

**Interfaces:**
- Produces: `conversationListOrderBy(labelType)` returning Prisma conversation order clauses.
- Produces: `deriveConversationReplyState(input)` returning `{ kind: "REPLIED"; repliedAt: Date } | null`.

- [ ] **Step 1: Write failing ordering-policy tests**

```ts
import { describe, expect, it } from "vitest";
import { conversationListOrderBy } from "./conversation-list-order";

describe("conversationListOrderBy", () => {
  it.each([undefined, "INBOX", "USER", "IMPORTANT", "STARRED"] as const)(
    "uses inbound customer activity for %s",
    (labelType) => {
      expect(conversationListOrderBy(labelType)).toEqual([
        { lastCustomerMessageAt: { sort: "desc", nulls: "last" } },
        { createdAt: "desc" },
        { id: "desc" },
      ]);
    },
  );

  it("keeps Sent ordered by full activity", () => {
    expect(conversationListOrderBy("SENT")).toEqual([
      { lastActivityAt: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "desc" },
    ]);
  });
});
```

- [ ] **Step 2: Write failing reply-state tests**

```ts
import { describe, expect, it } from "vitest";
import { deriveConversationReplyState } from "./conversation-reply-state";

describe("deriveConversationReplyState", () => {
  const customerAt = new Date("2026-08-11T01:00:00.000Z");
  const repliedAt = new Date("2026-08-11T01:05:00.000Z");

  it("returns REPLIED when the latest admin reply covers the latest customer message", () => {
    expect(deriveConversationReplyState({ lastCustomerMessageAt: customerAt, latestAdminReplyAt: repliedAt }))
      .toEqual({ kind: "REPLIED", repliedAt });
  });

  it("clears REPLIED after a newer customer message", () => {
    expect(deriveConversationReplyState({ lastCustomerMessageAt: repliedAt, latestAdminReplyAt: customerAt }))
      .toBeNull();
  });

  it("accepts equal timestamps and rejects missing timestamps", () => {
    expect(deriveConversationReplyState({ lastCustomerMessageAt: customerAt, latestAdminReplyAt: customerAt }))
      .toEqual({ kind: "REPLIED", repliedAt: customerAt });
    expect(deriveConversationReplyState({ lastCustomerMessageAt: null, latestAdminReplyAt: repliedAt }))
      .toBeNull();
    expect(deriveConversationReplyState({ lastCustomerMessageAt: customerAt, latestAdminReplyAt: null }))
      .toBeNull();
  });
});
```

- [ ] **Step 3: Run both tests and confirm the expected failures**

```bash
pnpm exec vitest run \
  src/lib/mailboxes/conversation-list-order.test.ts \
  src/lib/mailboxes/conversation-reply-state.test.ts
```

Expected: FAIL because both modules are missing.

- [ ] **Step 4: Implement the ordering policy**

```ts
import type { Prisma } from "@prisma/client";

type ConversationLabelType = "USER" | "INBOX" | "SENT" | "IMPORTANT" | "STARRED";

export function conversationListOrderBy(
  labelType?: ConversationLabelType,
): Prisma.MailboxConversationOrderByWithRelationInput[] {
  const primary = labelType === "SENT"
    ? { lastActivityAt: { sort: "desc" as const, nulls: "last" as const } }
    : { lastCustomerMessageAt: { sort: "desc" as const, nulls: "last" as const } };

  return [primary, { createdAt: "desc" }, { id: "desc" }];
}
```

- [ ] **Step 5: Implement the reply-state policy**

```ts
export type ConversationReplyState = {
  kind: "REPLIED";
  repliedAt: Date;
};

export function deriveConversationReplyState(input: {
  lastCustomerMessageAt: Date | null;
  latestAdminReplyAt: Date | null;
}): ConversationReplyState | null {
  if (!input.lastCustomerMessageAt || !input.latestAdminReplyAt) return null;
  if (input.latestAdminReplyAt.getTime() < input.lastCustomerMessageAt.getTime()) return null;
  return { kind: "REPLIED", repliedAt: input.latestAdminReplyAt };
}
```

- [ ] **Step 6: Run the policy tests**

Run the command from Step 3.

Expected: PASS.

---

### Task 3: Maintain `lastCustomerMessageAt` During Gmail Sync

**Files:**
- Modify: `src/lib/mailboxes/mailbox-sync-source.test.ts`
- Modify: `src/lib/mailboxes/sync.ts`

**Interfaces:**
- Consumes: `MailboxConversation.lastCustomerMessageAt` from Task 1.
- Produces: every touched conversation has the maximum persisted inbound message timestamp.

- [ ] **Step 1: Add failing source assertions for inbound maintenance**

Add assertions that require:

```ts
expect(source).toContain("lastCustomerMessageAt: isOutboundGmailMessage(message) ? null : message.internalDate");
expect(source).toContain("const latestInboundMessage = [...links].reverse().find((link) => link.direction === \"INBOUND\")");
expect(source).toContain("lastCustomerMessageAt: latestInboundMessage.gmailInternalDate ?? latestInboundMessage.createdAt");
```

Also assert the reply worker does not assign `lastCustomerMessageAt`:

```ts
const replyJobSource = readFileSync("src/lib/mailboxes/reply-job.ts", "utf8");
expect(replyJobSource).not.toContain("lastCustomerMessageAt:");
```

- [ ] **Step 2: Run the sync test and confirm failure**

```bash
pnpm exec tsx --test src/lib/mailboxes/mailbox-sync-source.test.ts
```

Expected: FAIL because sync does not maintain the new field.

- [ ] **Step 3: Set the field when creating a conversation**

In the new-conversation data, add:

```ts
lastCustomerMessageAt: isOutboundGmailMessage(message) ? null : message.internalDate,
```

- [ ] **Step 4: Reconcile the field from all persisted links**

After `latestMessage` is derived, derive the latest inbound link:

```ts
const latestInboundMessage = [...links]
  .reverse()
  .find((link) => link.direction === "INBOUND");
```

Extend the conversation update data without touching the field when no inbound
link exists:

```ts
...(latestInboundMessage
  ? {
      lastCustomerMessageAt:
        latestInboundMessage.gmailInternalDate ?? latestInboundMessage.createdAt,
    }
  : {}),
```

This reconciliation is idempotent and corrects older rows whenever their
thread is touched.

- [ ] **Step 5: Run mailbox sync tests**

```bash
pnpm exec tsx --test src/lib/mailboxes/mailbox-sync-source.test.ts
pnpm exec vitest run --dir src/lib/mailboxes mailbox-sync-query-source.test.ts
```

Expected: PASS.

---

### Task 4: Apply Durable Ordering In The Conversation API

**Files:**
- Modify: `tests/mailbox-proxy-source.test.ts`
- Modify: `src/app/api/mailbox-proxy/[...path]/route.ts`

**Interfaces:**
- Consumes: `conversationListOrderBy(selectedLabel?.type)` from Task 2.
- Produces: all paginated list reads use the same server-side order policy.

- [ ] **Step 1: Add a failing route integration assertion**

```ts
expect(source).toContain(
  'import { conversationListOrderBy } from "@/lib/mailboxes/conversation-list-order";',
);
expect(source).toContain("orderBy: conversationListOrderBy(selectedLabel?.type)");
expect(source).not.toContain('{ lastActivityAt: "desc" },\n        { rtLastUpdatedAt: "desc" }');
```

- [ ] **Step 2: Run the proxy source test and confirm failure**

```bash
pnpm exec vitest run tests/mailbox-proxy-source.test.ts
```

Expected: FAIL because the route still hard-codes activity ordering.

- [ ] **Step 3: Add the static import and replace the list `orderBy`**

At the top of the route, add:

```ts
import { conversationListOrderBy } from "@/lib/mailboxes/conversation-list-order";
```

In `handleListConversations`, replace only the conversation `findMany`
ordering with:

```ts
orderBy: conversationListOrderBy(selectedLabel?.type),
```

Do not change ordering for internal notes, messages, metrics, jobs, or labels.

- [ ] **Step 4: Run the ordering and proxy tests together**

```bash
pnpm exec vitest run \
  src/lib/mailboxes/conversation-list-order.test.ts \
  tests/mailbox-proxy-source.test.ts
```

Expected: PASS.

---

### Task 5: Expose And Render The Derived `Replied` State

**Files:**
- Modify: `src/lib/mailboxes/conversation-list-snapshot.ts`
- Modify: `tests/mailbox-list-snapshot-normalizer.test.ts`
- Modify: `tests/mailbox-ui-source.test.ts`
- Modify: `src/app/(authed)/mailboxes/MailboxesClient.tsx`

**Interfaces:**
- Consumes: `deriveConversationReplyState` from Task 2.
- Produces API field:

```ts
replyState: { kind: "REPLIED"; repliedAt: string } | null
```

- [ ] **Step 1: Write a failing snapshot behavior test**

Extend `tests/mailbox-list-snapshot-normalizer.test.ts` with fixtures using the
full `MailboxConversationListRow` shape:

```ts
import { describe, expect, it } from "vitest";
import {
  normalizeMailboxConversationListRow,
  type MailboxConversationListRow,
} from "../src/lib/mailboxes/conversation-list-snapshot";

const baseRow: MailboxConversationListRow = {
  id: "conversation-1",
  mailboxId: "mailbox-1",
  rtTicketId: null,
  subject: "Order question",
  status: "active",
  isUnread: false,
  articleCount: 2,
  senderName: "Customer",
  senderEmail: "customer@example.com",
  latestMessagePreview: "Thanks",
  lastActivityAt: new Date("2026-08-11T01:05:00.000Z"),
  lastCustomerMessageAt: new Date("2026-08-11T01:00:00.000Z"),
  rtCreatedAt: null,
  rtLastUpdatedAt: null,
  createdAt: new Date("2026-08-11T01:00:00.000Z"),
  updatedAt: new Date("2026-08-11T01:05:00.000Z"),
  labels: [],
  internalNotes: [],
  responseMetric: {
    responseStartedAt: new Date("2026-08-11T01:00:00.000Z"),
    latestAdminReplyAt: new Date("2026-08-11T01:05:00.000Z"),
    responseDurationMs: 300_000n,
  },
};

describe("normalizeMailboxConversationListRow reply state", () => {
  it("marks a reply after the latest customer message", () => {
    expect(normalizeMailboxConversationListRow(baseRow).replyState).toEqual({
      kind: "REPLIED",
      repliedAt: "2026-08-11T01:05:00.000Z",
    });
  });

  it("clears the state after a customer follow-up", () => {
    const row = {
      ...baseRow,
      lastCustomerMessageAt: new Date("2026-08-11T01:10:00.000Z"),
      lastActivityAt: new Date("2026-08-11T01:10:00.000Z"),
    };
    expect(normalizeMailboxConversationListRow(row).replyState).toBeNull();
  });
});
```

- [ ] **Step 2: Run the snapshot test and confirm failure**

```bash
pnpm exec vitest run --dir tests mailbox-list-snapshot-normalizer.test.ts
```

Expected: FAIL because the row type and normalized response lack reply state.

- [ ] **Step 3: Extend the snapshot input and normalize the state**

Add the static import:

```ts
import { deriveConversationReplyState } from "./conversation-reply-state";
```

Add to `MailboxConversationListRow`:

```ts
lastCustomerMessageAt: Date | null;
```

Before the return, derive:

```ts
const replyState = deriveConversationReplyState({
  lastCustomerMessageAt: row.lastCustomerMessageAt,
  latestAdminReplyAt: row.responseMetric?.latestAdminReplyAt ?? null,
});
```

Return:

```ts
replyState: replyState
  ? { kind: replyState.kind, repliedAt: replyState.repliedAt.toISOString() }
  : null,
```

- [ ] **Step 4: Add failing UI assertions**

```ts
expect(source).toContain('kind: "REPLIED"');
expect(source).toContain("conversation.replyState && !unread");
expect(source).toContain("<span style={repliedBadge}");
expect(source).toContain(">Replied</span>");
expect(source).toContain("const repliedBadge: React.CSSProperties");
```

- [ ] **Step 5: Extend the client type and render the badge**

Add to `Conversation`:

```ts
replyState?: {
  kind: "REPLIED";
  repliedAt: string;
} | null;
```

In the row side area, keep the existing `New`/`Closed` status badge and add:

```tsx
{conversation.replyState && !unread
  ? <span style={repliedBadge} title={`Replied ${formatTime(conversation.replyState.repliedAt)}`}>Replied</span>
  : null}
```

The `!unread` guard makes `New` visually dominant during any brief stale-state
window. Define a compact green badge by extending `neutralBadge`:

```ts
const repliedBadge: React.CSSProperties = {
  ...neutralBadge,
  color: "#067647",
  background: "#ecfdf3",
  borderColor: "#abefc6",
};
```

- [ ] **Step 6: Run reply-state, snapshot, and UI tests**

```bash
pnpm exec vitest run \
  src/lib/mailboxes/conversation-reply-state.test.ts \
  tests/mailbox-list-snapshot-normalizer.test.ts \
  tests/mailbox-ui-source.test.ts
```

Expected: PASS.

---

### Task 6: Regression Verification And Manual Acceptance

**Files:**
- Verify only; do not modify unrelated files to silence failures.

**Interfaces:**
- Consumes the completed schema, sync, ordering, API, and UI changes.
- Produces evidence that the feature is ready for deployment review.

- [ ] **Step 1: Run the focused mailbox suite**

```bash
pnpm exec vitest run \
  src/lib/mailboxes/mailbox-stable-order-schema-source.test.ts \
  src/lib/mailboxes/conversation-list-order.test.ts \
  src/lib/mailboxes/conversation-reply-state.test.ts \
  tests/mailbox-list-snapshot-normalizer.test.ts \
  src/lib/mailboxes/mailbox-sync-query-source.test.ts \
  tests/mailbox-proxy-source.test.ts \
  tests/mailbox-ui-source.test.ts \
  tests/mailbox-queue.test.ts
```

Expected: PASS with no skipped new tests. Run the `node:test` sync source contract
separately with `pnpm exec tsx --test src/lib/mailboxes/mailbox-sync-source.test.ts`
because Vitest does not execute that file's `node:test` suite.

- [ ] **Step 2: Validate Prisma and build**

```bash
pnpm exec prisma validate
pnpm run build
```

Expected: both PASS. Record any unrelated pre-existing failure separately; do
not alter unrelated code as a workaround.

- [ ] **Step 3: Check patch hygiene**

```bash
git diff --check
git status --short
```

Expected: `git diff --check` exits 0. Status contains the pre-existing queue
work plus only the files named in this plan.

- [ ] **Step 4: Perform local manual acceptance without sending email**

Use seeded or mocked list data; do not contact Gmail:

1. An inbound-only conversation appears by customer-message time and has no
   `Replied` badge.
2. A conversation with a later successful admin reply keeps the same position
   and shows `Replied`.
3. A later inbound timestamp moves the conversation up and removes `Replied`;
   unread behavior shows `New`.
4. Sent remains ordered by `lastActivityAt`.
5. Search and pagination return the same stable order after refresh.

- [ ] **Step 5: Stop for deployment approval**

Report changed files, migration name, test/build results, and any open issue.
Do not apply the production migration, restart PM2, deploy, send mail, commit,
or push without an explicit follow-up instruction.
