# Mailbox Stable Reply Order Design

Date: 2026-08-11
Status: Approved

## Goal

Keep a support conversation in its current list position after an admin reply,
show that the conversation has been replied to, and move it upward only when a
new customer email arrives.

## User Experience

- Inbox, All conversations, user-label, Important, Starred, and search views
  sort conversations by the latest inbound customer message.
- Sent keeps activity-based ordering because outbound recency is the purpose of
  that view.
- A successful reply does not change support-queue ordering.
- A successfully replied conversation shows a green `Replied` badge. The row's
  existing timestamp shows when the reply was sent.
- The badge remains until a newer inbound customer message arrives.
- When a newer customer message arrives, the badge disappears; existing unread
  behavior shows `New`, and the new inbound timestamp moves the conversation up.
- A queued, sending, failed, or unknown reply never produces the durable
  `Replied` badge. Existing transient queue feedback remains responsible for
  those states.

## Data Contract

Add nullable `MailboxConversation.lastCustomerMessageAt`, mapped to
`last_customer_message_at`.

- Inbound Gmail messages advance it to the latest inbound internal date.
- Outbound messages never change it.
- `lastActivityAt` continues to represent the latest message in either
  direction and remains available for detail timestamps and Sent ordering.
- Existing `MailboxResponseMetric.latestAdminReplyAt` remains the source of the
  latest successful admin reply time.

A conversation is waiting for the customer when both timestamps exist and:

```text
latestAdminReplyAt >= lastCustomerMessageAt
```

The equality case counts as replied to avoid timestamp-resolution edge cases.

## Ordering Policy

Support views use:

1. `lastCustomerMessageAt DESC NULLS LAST`
2. `createdAt DESC`
3. `id DESC`

Sent uses:

1. `lastActivityAt DESC NULLS LAST`
2. `createdAt DESC`
3. `id DESC`

Admin activity is deliberately excluded from support-view tie-breakers so a
reply cannot reorder rows whose customer timestamps match.

## Migration And Backfill

The migration adds the nullable column and an index supporting mailbox/status
queue reads. It backfills each conversation from the maximum inbound
`GmailMessageLink.gmailInternalDate`, falling back to the link's `createdAt`.
Outbound-only conversations remain null and sort after customer conversations.

## Boundaries

- No change to Gmail provider state, labels, read/unread flags, or email
  sending.
- No reset or reinterpretation of the existing response-time KPI.
- No client-only row pinning; pagination and reloads must use the same durable
  server ordering.
- No schema field for a duplicate reply status; the badge is derived from the
  two durable timestamps.

## Verification

- Schema and migration tests cover the column, index, and inbound-only backfill.
- Sync tests cover create/update behavior for inbound and outbound messages.
- Ordering tests cover support views, Sent, null timestamps, and stable
  tie-breakers.
- Reply-state tests cover successful reply, newer customer follow-up, missing
  timestamps, and equality.
- UI source tests cover the `Replied` badge and `New` taking visual precedence.
- Focused mailbox tests, Prisma validation, production build, and
  `git diff --check` must pass before handoff.
