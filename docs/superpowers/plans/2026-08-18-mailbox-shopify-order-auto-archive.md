# Shopify Order Email Auto-Archive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically archive Gmail threads whose inbound subject starts with the exact canonical Shopify `shop.name` followed by `Order #`, while preserving the messages in Gmail All Mail and the application database.

**Architecture:** Cache Shopify's canonical name in a dedicated Store column that user edits cannot change. Mailbox sync and mailbox backfill apply one strict pure matcher, suppress the local Inbox join, and reuse the existing durable `ARCHIVE` operation and per-mailbox IMAP lease. A dry-run-first rollout command refreshes canonical names and queues operations for existing application Inbox conversations without directly mutating Gmail.

**Tech Stack:** Next.js App Router, TypeScript, Prisma/PostgreSQL, Vitest, BullMQ, Redis, ImapFlow/Gmail IMAP, Shopify Admin GraphQL.

**Spec:** `docs/superpowers/specs/2026-08-18-mailbox-shopify-order-auto-archive-design.md`

## Global Constraints

- Do not run live Gmail Archive, Shopify writes, production database writes, queue writes, deploys, restarts, or the rollout command in apply mode without separate user authorization.
- Do not inspect unrelated email content; tests use synthetic metadata only.
- Keep Gmail authentication on email plus App Password/IMAP. Do not add Gmail OAuth or Gmail Filter API integration.
- Preserve the existing queued Archive worker, idempotency key, dead-letter readback, and per-mailbox Redis lease.
- Use Shopify Admin GraphQL `shop.name` as the only canonical matching source. Never fall back to user-editable `Store.name`.
- Matching is case-sensitive, anchored at the start, requires the full canonical name and a non-empty order token, permits trailing subject text, and does not match `Re:` or `Fwd:`.
- Archive the whole Gmail thread. Keep Gmail All Mail, application message records, and non-Inbox labels.
- Automatic archiving is enabled by default. The emergency switch `MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED` disables new runtime automatic operations only when its exact value is `true`.
- Keep imports top-level and static. Do not add dynamic `import()` calls.
- Before editing a Next.js Route Handler, read `node_modules/next/dist/docs/01-app/01-getting-started/15-route-handlers.md` from the installed Next.js version.
- Preserve unrelated dirty-worktree changes. Do not stage, commit, or revert unrelated files.

---

### Task 1: Persist the canonical Shopify store name separately

**Files:**
- Modify: `prisma/schema.prisma:238-253`
- Create: `prisma/migrations/20260818100000_add_shopify_store_name/migration.sql`
- Create: `src/lib/shopify/store-name.ts`
- Create: `src/lib/shopify/store-name.test.ts`
- Modify: `src/app/api/shopify/callback/route.ts:87-103`
- Create: `src/app/api/shopify/callback/shopify-store-name-source.test.ts`
- Modify: `src/lib/stores/store-service.ts:205-237`
- Create: `src/lib/stores/shopify-store-name-refresh-source.test.ts`

**Interfaces:**
- Consumes: Shopify `ShopInfo.name` returned by `ShopifyClient.getShop()` or `ShopifyClient.testConnection()`.
- Produces: `Store.shopifyStoreName: string | null` and `normalizeShopifyStoreName(value: string): string`.

- [ ] **Step 1: Write schema and normalization tests that fail before implementation**

Create `src/lib/shopify/store-name.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { normalizeShopifyStoreName } from "./store-name";

describe("normalizeShopifyStoreName", () => {
  it("normalizes Shopify names without changing case", () => {
    expect(normalizeShopifyStoreName("  ThreadsMuse  ")).toBe("ThreadsMuse");
    expect(normalizeShopifyStoreName("ＴｈｒｅａｄｓＭｕｓｅ")).toBe("ThreadsMuse");
  });

  it("rejects an empty Shopify name", () => {
    expect(() => normalizeShopifyStoreName("   ")).toThrow("shopify_store_name_missing");
  });
});
```

Create `src/app/api/shopify/callback/shopify-store-name-source.test.ts` and assert that the callback imports `normalizeShopifyStoreName` and writes:

```ts
shopifyStoreName: normalizeShopifyStoreName(shopInfo.name),
```

Create `src/lib/stores/shopify-store-name-refresh-source.test.ts` and assert that a successful Shopify connection result writes `shopifyStoreName`, a successful result without a valid Shopify name fails the connection/update path, and a failed result does not clear the previous value.

- [ ] **Step 2: Run the focused tests and verify the new contract fails**

Run:

```bash
pnpm exec vitest run src/lib/shopify/store-name.test.ts src/app/api/shopify/callback/shopify-store-name-source.test.ts src/lib/stores/shopify-store-name-refresh-source.test.ts
```

Expected: FAIL because the helper, Prisma field, and writes do not exist.

- [ ] **Step 3: Add the nullable Prisma field and migration**

Add to `Store`:

```prisma
shopifyStoreName String? @map("shopify_store_name")
```

Create the migration with exactly:

```sql
ALTER TABLE "stores"
ADD COLUMN IF NOT EXISTS "shopify_store_name" TEXT;
```

Do not copy `Store.name` into this column in SQL because historical `Store.name` may have been edited by a user.

- [ ] **Step 4: Implement canonical normalization**

Create `src/lib/shopify/store-name.ts`:

```ts
export function normalizeShopifyStoreName(value: string): string {
  const normalized = value.normalize("NFKC").trim();
  if (!normalized) throw new Error("shopify_store_name_missing");
  return normalized;
}
```

- [ ] **Step 5: Persist the canonical name during Shopify OAuth**

Add a top-level static import in the callback and extend the existing Store update:

```ts
import { normalizeShopifyStoreName } from "@/lib/shopify/store-name";

await prisma.store.update({
  where: { id: storeId },
  data: {
    shopifyDomain: cleanShop,
    shopifyShopId: shopInfo.id,
    shopifyCurrencyCode: shopInfo.currencyCode,
    shopifyStoreName: normalizeShopifyStoreName(shopInfo.name),
    name: shopInfo.name || undefined,
    status: "ACTIVE",
  },
});
```

Keep the existing `name` assignment for current UI compatibility; the automatic rule will not read it.

- [ ] **Step 6: Refresh the canonical name during a successful connection check**

After `shopifyResult` is available, derive the update without clearing a valid cached value on failure:

```ts
const shopifyStoreName = shopifyResult.ok
  ? normalizeShopifyStoreName(shopifyResult.shopName ?? "")
  : null;

await prisma.store.update({
  where: { id: storeId },
  data: {
    status: newStatus,
    lastHealthCheck: new Date(),
    ...(shopifyStoreName ? { shopifyStoreName } : {}),
  },
});
```

Add `normalizeShopifyStoreName` as a top-level static import.

- [ ] **Step 7: Generate Prisma Client and run the focused tests**

Run:

```bash
pnpm db:generate
pnpm exec vitest run src/lib/shopify/store-name.test.ts src/app/api/shopify/callback/shopify-store-name-source.test.ts src/lib/stores/shopify-store-name-refresh-source.test.ts
```

Expected: Prisma generation succeeds and all focused tests PASS.

- [ ] **Step 8: Commit the canonical-name boundary**

```bash
git add prisma/schema.prisma prisma/migrations/20260818100000_add_shopify_store_name src/lib/shopify/store-name.ts src/lib/shopify/store-name.test.ts src/app/api/shopify/callback/route.ts src/app/api/shopify/callback/shopify-store-name-source.test.ts src/lib/stores/store-service.ts src/lib/stores/shopify-store-name-refresh-source.test.ts
git commit -m "feat: persist canonical Shopify store name"
```

---

### Task 2: Add the strict Shopify order subject matcher and emergency disable switch

**Files:**
- Create: `src/lib/mailboxes/shopify-order-auto-archive.ts`
- Create: `src/lib/mailboxes/shopify-order-auto-archive.test.ts`
- Modify: `.env.example:69-85`

**Interfaces:**
- Consumes: `subject`, canonical `shopifyStoreName`, and Gmail thread IDs from scanned metadata.
- Produces: `matchShopifyOrderSubject()`, `shopifyOrderThreadIds()`, and `shopifyOrderAutoArchiveEnabled()`.

- [ ] **Step 1: Write matcher tests for the approved exact behavior**

Create `src/lib/mailboxes/shopify-order-auto-archive.test.ts` with these cases:

```ts
import { describe, expect, it } from "vitest";
import {
  matchShopifyOrderSubject,
  shopifyOrderAutoArchiveEnabled,
  shopifyOrderThreadIds,
} from "./shopify-order-auto-archive";

describe("Shopify order auto-archive matching", () => {
  it("matches the observed ThreadsMuse subject and keeps the order reference", () => {
    expect(matchShopifyOrderSubject(
      "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
      "ThreadsMuse",
    )).toEqual({ orderReference: "TM30583" });
  });

  it.each([
    "[ThreadsMuse US] Order #TM30583",
    "[Thread] Order #TM30583",
    "[threadsmuse] Order #TM30583",
    "Re: [ThreadsMuse] Order #TM30583",
    "[ThreadsMuse] Order #",
  ])("rejects non-strict subject %s", (subject) => {
    expect(matchShopifyOrderSubject(subject, "ThreadsMuse")).toBeNull();
  });

  it("deduplicates matching Gmail thread IDs", () => {
    expect(shopifyOrderThreadIds([
      { gmailThreadId: "thread-1", subject: "[ThreadsMuse] Order #TM30583" },
      { gmailThreadId: "thread-1", subject: "[ThreadsMuse] Order #TM30583 placed by Amanda" },
      { gmailThreadId: "thread-2", subject: "Customer support request" },
    ], "ThreadsMuse")).toEqual(new Set(["thread-1"]));
  });

  it("keeps runtime matching enabled unless the emergency switch is exactly true", () => {
    expect(shopifyOrderAutoArchiveEnabled({})).toBe(true);
    expect(shopifyOrderAutoArchiveEnabled({ MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED: "false" })).toBe(true);
    expect(shopifyOrderAutoArchiveEnabled({ MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED: "true" })).toBe(false);
  });
});
```

- [ ] **Step 2: Run the matcher test and verify it fails**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/shopify-order-auto-archive.test.ts
```

Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the strict literal-prefix matcher**

Create the module with these exports:

```ts
export type ShopifyOrderSubjectMatch = {
  orderReference: string;
};

export function matchShopifyOrderSubject(
  subject: string | null | undefined,
  shopifyStoreName: string | null | undefined,
): ShopifyOrderSubjectMatch | null {
  const canonicalName = shopifyStoreName?.normalize("NFKC").trim();
  const normalizedSubject = subject?.normalize("NFKC").trimStart();
  if (!canonicalName || !normalizedSubject) return null;

  const prefix = `[${canonicalName}] Order #`;
  if (!normalizedSubject.startsWith(prefix)) return null;

  const remainder = normalizedSubject.slice(prefix.length);
  const orderReference = /^([^\s]+)(?:\s|$)/.exec(remainder)?.[1];
  return orderReference ? { orderReference } : null;
}

export function shopifyOrderThreadIds(
  messages: ReadonlyArray<{ gmailThreadId: string; subject?: string | null }>,
  shopifyStoreName: string | null | undefined,
): Set<string> {
  return new Set(
    messages
      .filter((message) => matchShopifyOrderSubject(message.subject, shopifyStoreName))
      .map((message) => message.gmailThreadId)
      .filter(Boolean),
  );
}

export function shopifyOrderAutoArchiveEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED !== "true";
}
```

- [ ] **Step 4: Document the runtime switch**

Add to the mailbox section of `.env.example`:

```dotenv
# Exact Shopify order subject auto-archive is enabled by default.
# Set this to "true" only as an emergency stop for new automatic operations.
MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED="false"
```

- [ ] **Step 5: Run the matcher tests**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/shopify-order-auto-archive.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit the pure matching contract**

```bash
git add .env.example src/lib/mailboxes/shopify-order-auto-archive.ts src/lib/mailboxes/shopify-order-auto-archive.test.ts
git commit -m "feat: match Shopify order email subjects"
```

---

### Task 3: Support system-triggered Archive operations and batch creation

**Files:**
- Modify: `src/lib/mailboxes/labels.ts:10-160`
- Modify: `src/lib/mailboxes/labels.test.ts:58-138`
- Modify: `src/lib/mailboxes/shopify-order-auto-archive.ts`
- Modify: `src/lib/mailboxes/shopify-order-auto-archive.test.ts`

**Interfaces:**
- Consumes: matching mailbox/thread IDs from Task 2 and existing `createArchiveOperation()`.
- Produces: `ArchiveTrigger`, nullable Archive actor support, and `enqueueShopifyOrderArchiveOperations()`.

- [ ] **Step 1: Add failing tests for automatic Archive provenance**

Extend `labels.test.ts` so automatic creation accepts:

```ts
await createArchiveOperation({
  mailboxId: "mailbox-1",
  conversationId: "conversation-1",
  actorUserId: null,
  gmailThreadId: "thread-1",
  lastActivityAt: new Date("2026-08-18T08:00:00.000Z"),
  trigger: "SHOPIFY_ORDER_SUBJECT",
});
```

Assert the operation create input contains:

```ts
actorUserId: null,
desiredPayload: {
  gmailThreadId: "thread-1",
  archiveVersion: "2026-08-18T08:00:00.000Z",
  trigger: "SHOPIFY_ORDER_SUBJECT",
},
```

Retain the existing assertion that enqueue failure restores the local Inbox join.

- [ ] **Step 2: Add failing batch-orchestration tests**

Extend `shopify-order-auto-archive.test.ts` with injected dependencies. Assert that duplicate input thread IDs create one Archive operation per found conversation, missing conversation rows are counted, actor is null, and the supplied trigger is preserved.

Expected result shape:

```ts
{
  requested: 2,
  queued: 1,
  missing: 1,
}
```

- [ ] **Step 3: Run focused tests and verify failure**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/labels.test.ts src/lib/mailboxes/shopify-order-auto-archive.test.ts
```

Expected: FAIL because Archive actor/trigger and batch orchestration are not implemented.

- [ ] **Step 4: Extend the existing Archive input without changing idempotency**

Add:

```ts
export type ArchiveTrigger =
  | "MANUAL"
  | "SHOPIFY_ORDER_SUBJECT"
  | "SHOPIFY_ORDER_BACKFILL";
```

Change the input to:

```ts
export async function createArchiveOperation(input: {
  mailboxId: string;
  conversationId: string;
  actorUserId?: string | null;
  gmailThreadId: string;
  lastActivityAt: Date | null;
  trigger?: ArchiveTrigger;
})
```

Persist:

```ts
actorUserId: input.actorUserId ?? null,
desiredPayload: {
  gmailThreadId: input.gmailThreadId,
  archiveVersion: input.lastActivityAt?.toISOString() ?? "none",
  trigger: input.trigger ?? "MANUAL",
},
```

Do not include actor or trigger in `archiveOperationIdempotencyKey()`. A manual and automatic request for the same conversation version must reuse the same durable operation.

- [ ] **Step 5: Implement batch operation creation with injected dependencies**

Add these interfaces and function to `shopify-order-auto-archive.ts` using top-level static imports of Prisma and `createArchiveOperation`:

```ts
export type ShopifyOrderArchiveTrigger =
  | "SHOPIFY_ORDER_SUBJECT"
  | "SHOPIFY_ORDER_BACKFILL";

export interface ShopifyOrderArchiveDeps {
  findConversations(input: {
    mailboxId: string;
    gmailThreadIds: string[];
  }): Promise<Array<{
    id: string;
    gmailThreadId: string;
    lastActivityAt: Date | null;
  }>>;
  createArchive(input: {
    mailboxId: string;
    conversationId: string;
    actorUserId: null;
    gmailThreadId: string;
    lastActivityAt: Date | null;
    trigger: ShopifyOrderArchiveTrigger;
  }): Promise<unknown>;
}

const prismaShopifyOrderArchiveDeps: ShopifyOrderArchiveDeps = {
  findConversations: ({ mailboxId, gmailThreadIds }) =>
    prisma.mailboxConversation.findMany({
      where: {
        mailboxId,
        gmailThreadId: { in: gmailThreadIds },
      },
      select: {
        id: true,
        gmailThreadId: true,
        lastActivityAt: true,
      },
    }),
  createArchive: createArchiveOperation,
};

export async function enqueueShopifyOrderArchiveOperations(
  input: {
    mailboxId: string;
    gmailThreadIds: Iterable<string>;
    trigger: ShopifyOrderArchiveTrigger;
  },
  deps: ShopifyOrderArchiveDeps = prismaShopifyOrderArchiveDeps,
): Promise<{ requested: number; queued: number; missing: number }> {
  const gmailThreadIds = [...new Set(input.gmailThreadIds)].filter(Boolean);
  if (gmailThreadIds.length === 0) return { requested: 0, queued: 0, missing: 0 };

  const conversations = await deps.findConversations({
    mailboxId: input.mailboxId,
    gmailThreadIds,
  });
  for (const conversation of conversations) {
    await deps.createArchive({
      mailboxId: input.mailboxId,
      conversationId: conversation.id,
      actorUserId: null,
      gmailThreadId: conversation.gmailThreadId,
      lastActivityAt: conversation.lastActivityAt,
      trigger: input.trigger,
    });
  }
  return {
    requested: gmailThreadIds.length,
    queued: conversations.length,
    missing: gmailThreadIds.length - conversations.length,
  };
}
```

The production dependency must query `MailboxConversation` by both `mailboxId` and `gmailThreadId in [...]`, then delegate to `createArchiveOperation()`.

- [ ] **Step 6: Run the focused tests**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/labels.test.ts src/lib/mailboxes/shopify-order-auto-archive.test.ts
```

Expected: PASS, including all existing Archive failure/readback tests.

- [ ] **Step 7: Commit automatic Archive operation support**

```bash
git add src/lib/mailboxes/labels.ts src/lib/mailboxes/labels.test.ts src/lib/mailboxes/shopify-order-auto-archive.ts src/lib/mailboxes/shopify-order-auto-archive.test.ts
git commit -m "feat: queue system Shopify order archives"
```

---

### Task 4: Integrate exact matching into mailbox sync and backfill

**Files:**
- Modify: `src/lib/mailboxes/sync.ts:38-153,377-704,745-953,1010-1265`
- Modify: `tests/mailbox-sync.test.ts`
- Modify: `src/lib/mailboxes/mailbox-sync-source.test.ts`
- Modify: `src/lib/mailboxes/mailbox-sync-query-source.test.ts`

**Interfaces:**
- Consumes: Task 1 `shopifyStoreName`; Task 2 matcher/kill switch; Task 3 batch Archive function.
- Produces: `SyncMailboxRecord.shopifyStoreName`, Inbox suppression through persistence/reconciliation, and automatic operation creation in normal sync and Inbox backfill.

- [ ] **Step 1: Add failing unit tests for the complete sync ordering**

Add `shopifyStoreName: "ThreadsMuse"` to mailbox fixtures and inject:

```ts
autoArchiveEnabled: vi.fn().mockReturnValue(true),
enqueueShopifyOrderArchives: vi.fn().mockResolvedValue({
  requested: 1,
  queued: 1,
  missing: 0,
}),
```

Use a scanned message with:

```ts
subject: "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
gmailThreadId: "thread-order-1",
sourceFolder: "INBOX",
labels: ["\\Inbox"],
```

Assert:

- both `persist()` calls receive `suppressInboxThreadIds: new Set(["thread-order-1"])`;
- both `reconcileInboxState()` calls receive the same suppression set;
- `enqueueShopifyOrderArchives()` runs once with trigger `SHOPIFY_ORDER_SUBJECT`;
- first persistence happens before queue creation;
- queue creation happens before `runGetmail()`;
- nonmatching subjects, disabled switch, and null canonical name create no automatic operation.

Add a failure test where `enqueueShopifyOrderArchives()` rejects. Assert `runGetmail()` is not called and the safe error propagates through `markError()`.

- [ ] **Step 2: Add failing tests for Inbox label suppression**

Extend the pure label tests:

```ts
expect(observedGmailLabelNames(
  gmailMessage({ labels: ["\\Inbox"], sourceFolder: "INBOX" }),
  { suppressInbox: true },
)).toEqual([]);
```

Add a reconciliation test proving a suppressed thread does not call `conversationLabel.upsert`, while a nonmatching thread still does.

- [ ] **Step 3: Add failing backfill tests**

Call `backfillMailbox()` with folder `INBOX`, canonical name `ThreadsMuse`, and one matching message. Assert the message advances `backfillNext.lastCommittedUid`, is persisted with Inbox suppression, and creates one Archive operation. Add a `SENT` chunk test proving no automatic operation is created.

- [ ] **Step 4: Run the sync tests and verify failure**

Run:

```bash
pnpm exec vitest run tests/mailbox-sync.test.ts src/lib/mailboxes/mailbox-sync-source.test.ts src/lib/mailboxes/mailbox-sync-query-source.test.ts
```

Expected: FAIL because the sync contract has no canonical name, suppression set, or automatic operation dependency.

- [ ] **Step 5: Extend the sync types and production mailbox query**

Add to `SyncMailboxRecord`:

```ts
shopifyStoreName: string | null;
```

Extend `findMailbox()` to select the relation and flatten the value:

```ts
const row = await prisma.mailbox.findUnique({
  where: { id: mailboxId },
  select: {
    id: true,
    tenantId: true,
    storeId: true,
    email: true,
    initialSyncAfter: true,
    rtQueueId: true,
    isActive: true,
    store: { select: { shopifyStoreName: true } },
    syncCursor: { select: { lastCommittedUid: true, uidValidity: true } },
  },
});
if (!row) return null;
const { store, ...mailbox } = row;
return { ...mailbox, shopifyStoreName: store.shopifyStoreName };
```

Update every `SyncMailboxRecord` fixture to include either a canonical name or `null`; do not make the field optional.

Extend `MailboxSyncDeps` with the exact injectable runtime boundary:

```ts
autoArchiveEnabled?(): boolean;
enqueueShopifyOrderArchives?(input: {
  mailboxId: string;
  gmailThreadIds: Iterable<string>;
  trigger: "SHOPIFY_ORDER_SUBJECT";
}): Promise<{ requested: number; queued: number; missing: number }>;
```

- [ ] **Step 6: Add explicit suppression to persistence and reconciliation contracts**

Extend both dependency inputs with:

```ts
suppressInboxThreadIds?: ReadonlySet<string>;
```

Change `observedGmailLabelNames()` to accept:

```ts
options: { suppressInbox?: boolean } = {}
```

After normalization, remove only `inbox` when `options.suppressInbox` is true. In Prisma persistence, call it with suppression derived from `message.gmailThreadId`. In Inbox reconciliation, skip messages whose thread ID is in the suppression set.

- [ ] **Step 7: Classify and queue matching threads in normal sync**

Add top-level static imports from `shopify-order-auto-archive.ts`. After Inbox scan and skipped-sender processing, calculate:

```ts
const suppressInboxThreadIds = deps.autoArchiveEnabled?.() && mailbox.shopifyStoreName
  ? shopifyOrderThreadIds(scan.messages, mailbox.shopifyStoreName)
  : new Set<string>();
```

Pass the set to every `persist()` and `reconcileInboxState()` call for this scan. Immediately after first persistence/reconciliation and before the `hasNewMessages` branch, run:

```ts
if (suppressInboxThreadIds.size > 0) {
  if (!deps.enqueueShopifyOrderArchives) {
    throw new Error("shopify_order_auto_archive_unavailable");
  }
  const result = await deps.enqueueShopifyOrderArchives({
    mailboxId: mailbox.id,
    gmailThreadIds: suppressInboxThreadIds,
    trigger: "SHOPIFY_ORDER_SUBJECT",
  });
  console.log(
    `[MailboxSync] shopify_order_auto_archive mailboxId=${mailbox.id} matchedThreads=${result.requested} queued=${result.queued} missing=${result.missing}`,
  );
}
```

The production dependencies return `shopifyOrderAutoArchiveEnabled()` and delegate queue creation to `enqueueShopifyOrderArchiveOperations()`.

- [ ] **Step 8: Apply the same contract to Inbox backfill chunks**

For `folder === "INBOX"`, calculate the same set, persist with suppression, enqueue with `SHOPIFY_ORDER_SUBJECT`, and reconcile with suppression. For `SENT`, use an empty set and do not enqueue. Matching messages still determine `nextCursor`, so backfill cannot loop on an archived order message.

- [ ] **Step 9: Run focused mailbox tests**

Run:

```bash
pnpm exec vitest run tests/mailbox-sync.test.ts src/lib/mailboxes/mailbox-sync-source.test.ts src/lib/mailboxes/mailbox-sync-query-source.test.ts src/lib/mailboxes/shopify-order-auto-archive.test.ts src/lib/mailboxes/labels.test.ts
```

Expected: PASS.

- [ ] **Step 10: Commit mailbox integration**

```bash
git add src/lib/mailboxes/sync.ts tests/mailbox-sync.test.ts src/lib/mailboxes/mailbox-sync-source.test.ts src/lib/mailboxes/mailbox-sync-query-source.test.ts
git commit -m "feat: auto archive Shopify order threads during mailbox sync"
```

---

### Task 5: Add a dry-run-first rollout and existing Inbox backfill command

**Files:**
- Create: `src/lib/mailboxes/shopify-order-auto-archive-backfill.ts`
- Create: `src/lib/mailboxes/shopify-order-auto-archive-backfill.test.ts`
- Create: `scripts/backfill-shopify-order-auto-archive.ts`
- Create: `scripts/shopify-order-auto-archive-backfill-source.test.ts`
- Modify: `package.json:6-30`

**Interfaces:**
- Consumes: live read-only Shopify `getShop()`, local active Inbox conversations, Task 2 matcher, and Task 3 queued Archive creation.
- Produces: `parseShopifyOrderAutoArchiveBackfillArgs()` and `runShopifyOrderAutoArchiveBackfill()` with dry-run/apply safety.

- [ ] **Step 1: Write parser tests for destructive-scope gates**

Test these exact contracts:

```ts
expect(parseShopifyOrderAutoArchiveBackfillArgs([
  "--store-id", "cmptiehgx0006qizscyacyfa3",
])).toEqual({
  storeId: "cmptiehgx0006qizscyacyfa3",
  mailboxId: null,
  all: false,
  apply: false,
  limit: 500,
});

expect(() => parseShopifyOrderAutoArchiveBackfillArgs(["--apply"]))
  .toThrow("apply_requires_store_id_mailbox_id_or_all");

expect(parseShopifyOrderAutoArchiveBackfillArgs(["--all", "--apply", "--limit", "100"]))
  .toMatchObject({ all: true, apply: true, limit: 100 });
```

Reject simultaneous `--store-id` and `--mailbox-id`, non-positive limits, unknown flags, and `--all` combined with a specific target.

- [ ] **Step 2: Write service tests with no network or queues**

Use injected dependencies and assert:

- dry-run calls read-only `getShop()` and lists local Inbox conversations but never persists a name or creates an Archive operation;
- exact matching includes `[ThreadsMuse] Order #TM30583 placed by Amanda Christensen` and excludes partial/case-mismatched Store names;
- apply mode first persists canonical `ThreadsMuse`, then creates queued operations with `SHOPIFY_ORDER_BACKFILL`;
- one Store failure is reported and does not authorize processing an unrelated Store outside the selected scope;
- returned summary includes `stores`, `mailboxes`, `examined`, `matched`, `queued`, `failed`, and `dryRun`.

- [ ] **Step 3: Run the backfill tests and verify failure**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/shopify-order-auto-archive-backfill.test.ts scripts/shopify-order-auto-archive-backfill-source.test.ts
```

Expected: FAIL because the service and script do not exist.

- [ ] **Step 4: Implement the parser and injected rollout service**

Use these exported types:

```ts
export interface ShopifyOrderAutoArchiveBackfillOptions {
  storeId: string | null;
  mailboxId: string | null;
  all: boolean;
  apply: boolean;
  limit: number;
}

export interface ShopifyOrderAutoArchiveBackfillSummary {
  stores: number;
  mailboxes: number;
  examined: number;
  matched: number;
  queued: number;
  failed: number;
  dryRun: boolean;
}
```

Define the injected service contract and exported function:

```ts
export interface ShopifyOrderAutoArchiveBackfillDeps {
  findTargets(options: ShopifyOrderAutoArchiveBackfillOptions): Promise<Array<{
    storeId: string;
    shopifyDomain: string;
    mailboxIds: string[];
  }>>;
  getShopifyStoreName(input: {
    storeId: string;
    shopifyDomain: string;
  }): Promise<string>;
  persistShopifyStoreName(storeId: string, shopifyStoreName: string): Promise<void>;
  findInboxConversations(input: {
    mailboxId: string;
    limit: number;
  }): Promise<Array<{
    id: string;
    subject: string | null;
    gmailThreadId: string;
    lastActivityAt: Date | null;
  }>>;
  enqueueArchives(input: {
    mailboxId: string;
    gmailThreadIds: Iterable<string>;
    trigger: "SHOPIFY_ORDER_BACKFILL";
  }): Promise<{ requested: number; queued: number; missing: number }>;
}

export async function runShopifyOrderAutoArchiveBackfill(
  options: ShopifyOrderAutoArchiveBackfillOptions,
  deps: ShopifyOrderAutoArchiveBackfillDeps = prismaShopifyOrderAutoArchiveBackfillDeps,
): Promise<ShopifyOrderAutoArchiveBackfillSummary>
```

The production dependency object `prismaShopifyOrderAutoArchiveBackfillDeps` is defined in the same module. It statically imports Prisma, `getDecryptedTokens`, `ShopifyClient`, `normalizeShopifyStoreName`, and `enqueueShopifyOrderArchiveOperations`.

The production dependency must:

1. query only active, non-deleted target Stores and active mailboxes;
2. decrypt each target Store's Shopify token without logging it;
3. call `ShopifyClient.getShop()` once per Store;
4. normalize the returned `shop.name`;
5. query local `MailboxConversation` rows carrying an active Inbox label, ordered by ID, limited per mailbox;
6. filter subjects with `matchShopifyOrderSubject()`;
7. in dry-run, return counts with no writes;
8. in apply mode, persist `shopifyStoreName` and call `enqueueShopifyOrderArchiveOperations()` with trigger `SHOPIFY_ORDER_BACKFILL`.

Do not call `gmail.archiveThread()` or any Gmail adapter directly from this service.

- [ ] **Step 5: Add the thin CLI entrypoint with static imports**

Create `scripts/backfill-shopify-order-auto-archive.ts`:

```ts
import "dotenv/config";
import { pathToFileURL } from "node:url";
import { prisma } from "@/lib/db";
import {
  parseShopifyOrderAutoArchiveBackfillArgs,
  runShopifyOrderAutoArchiveBackfill,
} from "@/lib/mailboxes/shopify-order-auto-archive-backfill";

export async function main(argv = process.argv.slice(2)) {
  const options = parseShopifyOrderAutoArchiveBackfillArgs(argv);
  const summary = await runShopifyOrderAutoArchiveBackfill(options);
  console.log(JSON.stringify(summary));
  return summary;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
```

The source test must assert the default dry-run path, explicit apply gate, static imports, and absence of direct Gmail adapter calls.

- [ ] **Step 6: Add a package command**

Add:

```json
"mailbox:backfill-shopify-order-archive": "tsx scripts/backfill-shopify-order-auto-archive.ts"
```

- [ ] **Step 7: Run the backfill tests**

Run:

```bash
pnpm exec vitest run src/lib/mailboxes/shopify-order-auto-archive-backfill.test.ts scripts/shopify-order-auto-archive-backfill-source.test.ts
```

Expected: PASS without network, DB, queue, or Gmail access.

- [ ] **Step 8: Commit the rollout tooling**

```bash
git add package.json src/lib/mailboxes/shopify-order-auto-archive-backfill.ts src/lib/mailboxes/shopify-order-auto-archive-backfill.test.ts scripts/backfill-shopify-order-auto-archive.ts scripts/shopify-order-auto-archive-backfill-source.test.ts
git commit -m "feat: add Shopify order archive rollout command"
```

---

### Task 6: Verify the complete boundary and prepare the gated rollout

**Files:**
- Modify only files listed in Tasks 1-5 if verification exposes a scoped defect.
- Review: `docs/superpowers/specs/2026-08-18-mailbox-shopify-order-auto-archive-design.md`
- Review: `docs/superpowers/plans/2026-08-18-mailbox-shopify-order-auto-archive.md`

**Interfaces:**
- Consumes: all implementation tasks.
- Produces: a verified build plus exact dry-run/apply commands for a separately authorized production rollout.

- [ ] **Step 1: Run all focused tests**

```bash
pnpm exec vitest run \
  src/lib/shopify/store-name.test.ts \
  src/app/api/shopify/callback/shopify-store-name-source.test.ts \
  src/lib/stores/shopify-store-name-refresh-source.test.ts \
  src/lib/mailboxes/shopify-order-auto-archive.test.ts \
  src/lib/mailboxes/labels.test.ts \
  tests/mailbox-sync.test.ts \
  src/lib/mailboxes/mailbox-sync-source.test.ts \
  src/lib/mailboxes/mailbox-sync-query-source.test.ts \
  src/lib/mailboxes/shopify-order-auto-archive-backfill.test.ts \
  scripts/shopify-order-auto-archive-backfill-source.test.ts \
  tests/gmail-client.test.ts
```

Expected: PASS. The existing Gmail client Archive tests prove whole-thread `\\Inbox` removal without live Gmail.

- [ ] **Step 2: Run generated-client and static verification**

```bash
pnpm db:generate
pnpm exec tsc --noEmit
git diff --check
```

Expected: Prisma generation and diff check pass. If TypeScript has pre-existing unrelated failures, record exact baseline versus feature-local failures and resolve every feature-local failure.

- [ ] **Step 3: Run the production build**

```bash
pnpm build
```

Expected: PASS. Confirm the build does not delete or rewrite unrelated tests or user files.

- [ ] **Step 4: Review the final diff**

```bash
git status --short
git diff --stat
git diff -- prisma/schema.prisma prisma/migrations/20260818100000_add_shopify_store_name src/lib/shopify src/lib/stores/store-service.ts src/app/api/shopify/callback src/lib/mailboxes/sync.ts src/lib/mailboxes/labels.ts src/lib/mailboxes/shopify-order-auto-archive.ts src/lib/mailboxes/shopify-order-auto-archive-backfill.ts scripts/backfill-shopify-order-auto-archive.ts package.json .env.example
```

Confirm:

- no dynamic imports were added;
- no Gmail OAuth/filter code was added;
- no direct Gmail mutation exists in the rollout command;
- no fallback to user-editable `Store.name` exists;
- every runtime and backfill match uses the same pure matcher;
- automatic operations have null actor and an explicit trigger;
- the emergency switch is off by default, so automatic matching is enabled.

- [ ] **Step 5: Prepare, but do not execute, the ThreadsMuse production dry-run**

After migration deployment and application/worker deployment, with the emergency switch absent or set to `false`, the exact pilot command is:

```bash
pnpm mailbox:backfill-shopify-order-archive --store-id cmptiehgx0006qizscyacyfa3
```

Expected: JSON summary with `dryRun: true`, zero queue writes, and a reviewed match count that includes the local conversation for order `TM30583`. Do not expose email bodies, credentials, or unrelated subjects in output.

- [ ] **Step 6: Document the separately authorized apply sequence**

Only after the user reviews the dry-run summary:

```bash
pnpm mailbox:backfill-shopify-order-archive --store-id cmptiehgx0006qizscyacyfa3 --apply
```

Then verify the created operations reach `SUCCEEDED`, confirm the matching thread remains in Gmail All Mail and disappears from both Gmail Inbox and the application Inbox. Automatic matching is already enabled by default; set `MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED="true"` only for an emergency stop and restart only the mailbox worker through the existing deployment procedure. These are production mutations and require separate explicit authorization; implementation approval alone does not authorize them.

- [ ] **Step 7: Commit final verification-only corrections if any**

If verification required scoped corrections:

```bash
git add prisma src tests scripts package.json .env.example
git commit -m "test: verify Shopify order auto archive"
```

If no correction was required, do not create an empty commit.
