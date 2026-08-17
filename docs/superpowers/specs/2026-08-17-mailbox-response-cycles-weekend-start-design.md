# Mailbox Response Cycles and Weekend Start Design

Date: 2026-08-17
Status: Approved design; implementation not started

## Goal

Change mailbox response time from one conversation-wide span into a sequence of
customer-waiting response cycles. Every new customer message resets the active
timer. Messages that arrive after 18:00 on Friday or during the weekend start
their timer at 08:00 on the following Monday in Vietnam time.

This design preserves completed response history so resetting the current timer
does not destroy the data used by response-time reports.

## Relationship to the Existing Design

This document supersedes the response-start and follow-up semantics in
`docs/superpowers/specs/2026-06-28-mailbox-response-time-tracking-design.md`.
In particular:

- `responseStartedAt` is no longer immutable for the lifetime of a
  conversation;
- a customer follow-up resets the active response cycle;
- an admin follow-up without a newer customer message does not extend an
  already-completed response cycle; and
- reporting is based on completed response cycles rather than one mutable
  lifetime metric per conversation.

The existing Gmail confirmation requirement remains unchanged: only a reply
successfully confirmed in Gmail Sent can complete a response cycle.

## Approved Business Rules

All calendar decisions use the IANA timezone `Asia/Ho_Chi_Minh`.

### Timer start

| Customer message arrival | Effective timer start |
| --- | --- |
| Monday through Thursday, at any time | Exact message arrival time |
| Friday at or before 18:00:00 | Exact message arrival time |
| Friday after 18:00:00 | Following Monday at 08:00:00 |
| Saturday or Sunday | Following Monday at 08:00:00 |

The rule adjusts only the start of a new or reset cycle. A timer that already
started before Friday evening continues running through the weekend.

Examples:

- A customer message received Monday at 22:00 starts at Monday 22:00.
- A customer message received Friday at 18:00 starts at Friday 18:00.
- A customer message received Friday at 22:00 starts at Monday 08:00.
- A customer message received Sunday at 15:00 starts at Monday 08:00.

### Reset behavior

Every newer inbound customer message becomes the start of the active pending
cycle:

- when the current cycle is pending, update that cycle to the newest customer
  message and recompute its effective start;
- when the current cycle is completed, create a new pending cycle; and
- when the same or an older inbound message is processed again, do nothing.

Multiple customer messages received during the same weekend all resolve to the
same Monday 08:00 effective start, but the latest message remains the source of
the active cycle.

### Completion behavior

- The first successfully confirmed admin reply after the latest customer
  message completes the pending cycle.
- Failed, queued, or unconfirmed replies do not stop the timer.
- Additional admin messages without a newer customer message do not change the
  completed duration.
- A proactive outbound message with no pending customer cycle does not create a
  response cycle.
- If an admin reply is confirmed before the effective timer start, the
  completed duration is clamped to zero.

### SLA behavior

The current 24-hour overdue threshold remains unchanged. It is measured from
the effective start:

- pending duration is `max(0, now - effectiveStartAt)`; and
- completed duration is `max(0, repliedAt - effectiveStartAt)`.

## Response-Cycle State Machine

A conversation can have multiple historical cycles but at most one current
cycle.

### States

`PENDING`
: A customer is waiting for a confirmed admin response.

`COMPLETED`
: The pending cycle was closed by its first confirmed admin response.

### Transitions

1. Inbound customer message with no current cycle creates `PENDING`.
2. Newer inbound customer message while `PENDING` resets that same cycle.
3. Confirmed admin reply while `PENDING` changes it to `COMPLETED`.
4. Inbound customer message after `COMPLETED` creates a new `PENDING` cycle.
5. Admin message while `COMPLETED` leaves the cycle unchanged.
6. Duplicate or older events leave state unchanged.

The transition service must compare source-message timestamps and stable Gmail
message-link identifiers so repeated syncs and out-of-order processing are
idempotent.

## Data Model

### Current-cycle snapshot

Keep the existing one-to-one `MailboxResponseMetric` record as the fast current
snapshot used by the conversation list and overdue queries. Its new semantics
are:

- `responseStartedAt`: effective start of the current/latest cycle;
- `latestAdminReplyAt`: reply that completed the current/latest cycle, or null
  while pending;
- `latestAdminReplyActorUserId`: app user responsible for that completion;
- `responseDurationMs`: frozen completed duration, or null while pending; and
- new snapshot fields identify the actual customer message time, cycle state,
  source customer message, source reply message, and corresponding history
  cycle.

When a customer creates a new pending cycle, completed values from the previous
cycle are cleared only from this snapshot. The completed history row remains
unchanged.

### Historical cycles

Add a `MailboxResponseCycle` model containing:

- stable cycle ID;
- tenant, store, mailbox, and conversation IDs;
- state (`PENDING` or `COMPLETED`);
- source customer `GmailMessageLink` ID;
- actual customer-message timestamp;
- effective response-start timestamp;
- source outbound `GmailMessageLink` ID when completed;
- confirmed admin-reply timestamp;
- replying app user ID when known;
- completed duration in milliseconds; and
- created and updated timestamps.

Required constraints and indexes:

- the snapshot remains unique by conversation;
- a Gmail customer message cannot create duplicate cycle state;
- a Gmail outbound message cannot complete multiple cycles;
- cycle history is indexed by tenant/store/mailbox plus actual customer-message
  time for reporting; and
- current pending and overdue lookup paths are indexed.

The response-cycle service owns writes to both the history row and current
snapshot. They must be updated in one database transaction.

## Server-Side Time Calculation

Create one pure business-time function that accepts an absolute message
timestamp and returns the effective start timestamp. No UI or ingestion caller
may implement its own Friday/weekend calculation.

The function must:

1. Convert the timestamp to `Asia/Ho_Chi_Minh` for weekday and clock checks.
2. Preserve the exact timestamp for Monday through Thursday.
3. Preserve Friday timestamps through 18:00:00 inclusive.
4. Move Friday timestamps after 18:00:00 and all weekend timestamps to the next
   Monday at 08:00:00.
5. Return an absolute UTC timestamp for storage.

Vietnam currently has no daylight-saving transition, but the implementation
must still use the named timezone rather than duplicating a hard-coded UTC+7
offset throughout the codebase.

## Ingestion and Reply Data Flow

### Inbound Gmail sync

For each persisted inbound customer `GmailMessageLink`, pass its stable link ID
and Gmail internal date to the response-cycle service. The service applies the
state transition only when that message is newer than the customer message
already represented by the current snapshot.

The existing sync-time block that reconstructs a metric from the first inbound
and latest outbound message must no longer overwrite response state directly.
All reconstruction must replay the response-cycle state machine.

### App reply confirmation

After Gmail Sent read-back confirms a reply, pass the outbound message-link ID,
confirmed internal date, conversation ID, and actor user ID to the same service.
The service completes only the current pending cycle.

If mailbox sync records the outbound message before the reply-confirmation job,
the later confirmation enriches the existing completion with the actor user ID
instead of creating another completion.

### Gmail thread repair

The live Gmail thread repair path must replay messages chronologically. It must
not select only the earliest inbound and latest outbound because that would
restore the obsolete conversation-wide metric.

## API Contract

Conversation list and detail responses expose the current/latest cycle:

- actual customer-message time;
- effective response-start time;
- state;
- confirmed admin-reply time;
- completed duration when available; and
- whether the timer is waiting for a future effective start.

The server provides timestamps and durable state. The client may calculate a
live pending display from the server-provided effective start, but it must clamp
the value to zero and must not reapply calendar rules.

Summary endpoints report cycle-based fields explicitly:

- total response cycles in the selected arrival range;
- completed cycles;
- current pending conversations;
- overdue completed or current pending cycles;
- average completed response duration;
- maximum completed response duration;
- oldest current pending duration; and
- actor breakdown for completed cycles with a known app user.

Legacy summary fields may be returned during the same-deployment UI transition,
but new code must not label a count of cycles as a count of conversations.

## Reporting Attribution

Report-range and month attribution use the actual customer-message timestamp,
not the delayed effective start timestamp. This keeps an email received on
Sunday, August 31 in the August arrival report even when its timer starts on
Monday, September 1.

Completed-cycle duration belongs to the admin associated with the confirmed
reply. Older data for which an app user cannot be proven remains `unassigned`.
The system must not infer an actor from mailbox ownership or the most recent
user who viewed the thread.

## Mailbox UI

The conversation-row badge represents the current/latest cycle:

- pending and already started: show a live duration, refreshed once per minute;
- pending but deferred to Monday: show `Starts Mon 08:00` and expose the exact
  timestamp in accessible text/tooltip;
- completed: show the frozen completed duration;
- over 24 hours: use the current danger styling; and
- new customer follow-up: remove the replied indicator and reset the badge to
  the new pending cycle.

The existing reply indicator continues to mean that an admin reply exists at
or after the latest customer message. It must not be derived from an older
completed cycle.

Dashboard wording must distinguish cycles from conversations. In particular,
average response time is calculated from completed cycles, while pending counts
refer to conversations with a current pending cycle.

## Rebuild and Migration

Add a database migration for cycle history and new snapshot references. Then
rebuild response state from existing `GmailMessageLink` rows:

1. Read each conversation's links in chronological order.
2. Replay inbound and outbound events through the approved state machine.
3. Persist completed cycles and the current/latest snapshot.
4. Preserve a currently stored actor only when it can be matched to the same
   confirmed outbound completion.
5. Leave unknown historical actors as `unassigned`.

The rebuild command must support:

- `--dry-run` with no database writes;
- one mailbox override plus the existing convenient all-active-mailboxes mode;
- deterministic batching and restartable cursors;
- idempotent reruns; and
- progress totals for examined conversations, created cycles, completed cycles,
  pending cycles, skipped events, and failures.

The rebuild uses local database message links only. It must not open Gmail
messages, modify Gmail labels, or change read/unread state.

## Concurrency and Failure Handling

- History and snapshot changes occur in one transaction.
- Duplicate Gmail links are no-ops.
- Older inbound events cannot reset a newer pending start.
- A duplicate outbound completion cannot create a second completed cycle.
- A reply-confirmation job may enrich a sync-created completion with an actor,
  but cannot change its duration or source reply.
- A missing pending cycle for a proactive outbound is a valid no-op.
- A pending cycle remains pending when reply sending or Gmail confirmation
  fails.
- Rebuild failures are isolated per conversation and reported without silently
  fabricating partial history.

## Test Strategy

### Business-time unit tests

- Monday 22:00 starts immediately.
- Friday 18:00:00 starts immediately.
- Friday immediately after 18:00:00 starts Monday 08:00.
- Saturday and Sunday start Monday 08:00.
- Reply before effective start completes with zero duration.
- A timer started Friday before the cutoff continues through the weekend.

### State-machine tests

- Multiple inbound messages before a reply reset to the newest message.
- Inbound after completion creates a new cycle.
- Multiple admin messages complete only the first pending response.
- Duplicate sync and reply-job processing stay idempotent.
- Older out-of-order inbound messages cannot roll the timer backward.
- Proactive outbound messages do not create cycles.
- Sync-created actorless completion can be enriched by reply confirmation.

### Repository and API tests

- Schema constraints and migration contract.
- Conversation list/detail serialization of pending, deferred, and completed
  states.
- Summary calculations use completed cycles and actual arrival dates.
- Overdue queries use effective start and active Inbox scope.
- Gmail sync, reply confirmation, and Gmail thread repair all call the same
  response-cycle service.
- Rebuild dry-run performs no writes and reruns remain idempotent.

### UI tests

- Pending badge updates from effective start.
- Deferred weekend badge shows `Starts Mon 08:00`.
- Completed badge remains frozen.
- New inbound resets the badge and removes stale replied state.
- The danger style begins only after 24 measured hours.
- Dashboard labels do not mix cycle counts with conversation counts.

## Verification Boundary

Implementation verification must include focused mailbox response tests, sync
tests, reply-job tests, API/list normalization tests, UI contract tests, Prisma
validation, the production build, `git diff --check`, and a final `git status`
inspection. Any repository-wide baseline failure must be reported separately
from the focused response-cycle result.

## Rollout Sequence

1. Apply the additive schema migration.
2. Deploy code capable of writing and reading response cycles.
3. Run rebuild in dry-run mode and review totals.
4. Run the scoped rebuild against persisted Gmail message links.
5. Compare a sample of pending, completed, reset, and weekend conversations.
6. Enable the updated summary UI after cycle data is available.

No Gmail mutation, mailbox restart, production migration, deploy, or rebuild is
authorized by approval of this design document alone.

## Non-Goals

- Pausing an already-running timer every night or throughout the weekend.
- Applying the 08:00-18:00 window to Monday-through-Thursday arrivals.
- Holiday calendars or configurable staff schedules.
- Changing the 24-hour overdue threshold.
- Treating internal notes as customer or admin email events.
- Inferring historical reply actors without evidence.
- Mutating Gmail state during rebuild.
