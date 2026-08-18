# Shopify Order Email Auto-Archive Design

## Status

Proposed for user review. This document does not authorize implementation, deployment, production backfill, or any live Gmail mutation.

## Goal

Automatically remove Shopify order notification threads from both the application Inbox and Gmail Inbox when an inbound subject starts with the exact Shopify shop name followed by `Order #`, while retaining the message in the application database and Gmail All Mail.

The observed production example is:

```text
[ThreadsMuse] Order #TM30583 placed by Amanda Christensen
```

## Decisions Requiring Approval

1. The canonical name is Shopify Admin GraphQL `shop.name`, cached separately from the user-editable `Store.name`.
2. Matching is case-sensitive and requires the complete canonical shop name inside the opening brackets.
3. The subject may contain text after the order reference, such as `placed by ...`.
4. `Re:` and `Fwd:` prefixes do not match because the rule is anchored at the beginning of the subject.
5. A match archives the entire Gmail thread, which is the behavior of the existing `archiveThread(gmailThreadId)` operation.
6. The rule applies by default to every active mailbox whose connected Store has a canonical Shopify name; an emergency global disable switch can stop new automatic operations.
7. No mailbox settings UI or per-store override is included in this slice. Automatic archiving is enabled by default; only an emergency global disable switch is included.

## Existing Behavior

`Store.name` is not a reliable source of truth by itself:

- store creation accepts a user-entered name;
- the Shopify OAuth callback overwrites it once with `shop.name`;
- the Store PATCH endpoint allows a user to edit it later;
- connection health checks currently do not persist the latest Shopify name.

Mailbox sync already:

- scans Gmail Inbox metadata before getmail delivery;
- persists Gmail conversations and message links;
- maps observed Gmail Inbox state to local `ConversationLabel` rows;
- serializes Gmail IMAP work per mailbox;
- supports durable, idempotent, queued Archive operations with dead-letter readback.

The new rule reuses those boundaries rather than introducing a second Gmail mutation path.

## Canonical Shopify Name

Add `Store.shopifyStoreName`, mapped to `stores.shopify_store_name`. The database column is nullable because stores that have never connected Shopify legitimately have no Shopify name and because the migration must tolerate historical rows. A store with a successful Shopify connection must always have a non-empty value; that is an application invariant, not an optional matching input.

The value is normalized with Unicode NFKC and trimmed. It is written only from Shopify API responses:

- during the OAuth callback after `ShopifyClient.getShop()` succeeds;
- during a successful Store connection check;
- during the explicit rollout/backfill command for existing stores.

The user-editable `Store.name` remains the application display name and is never used by this rule. If a Store has never connected Shopify, `shopifyStoreName` is null and the rule is not applicable. If a connected Store is missing the value, the system records a data-integrity error and does not create an automatic operation until the value is refreshed from Shopify; it never falls back to a guessed value.

For an already connected Store, a missing canonical name is a data-integrity failure that must be repaired from Shopify before automatic matching is considered healthy. The mailbox path must not infer a name from `Store.name`, sender display name, email address, or subject text.

Mailbox sync reads the cached canonical name through the existing `Mailbox.store` relation. It does not call Shopify during Gmail sync, avoiding Shopify latency, token failures, and rate limits in the mailbox path.

## Subject Contract

The matcher consumes `subject` and `shopifyStoreName` and returns an order reference or `null`.

Equivalent contract:

```text
subject starts with "[" + exact shopifyStoreName + "] Order #"
then contains one non-whitespace order-reference token
then ends or continues with whitespace and arbitrary trailing text
```

Examples for canonical name `ThreadsMuse`:

| Subject | Match |
| --- | --- |
| `[ThreadsMuse] Order #TM30583` | yes |
| `[ThreadsMuse] Order #TM30583 placed by Amanda Christensen` | yes |
| `[ThreadsMuse US] Order #TM30583` | no |
| `[Thread] Order #TM30583` | no |
| `[threadsmuse] Order #TM30583` | no |
| `Re: [ThreadsMuse] Order #TM30583` | no |
| `[ThreadsMuse] Order #` | no |

The implementation uses literal prefix comparison instead of interpolating the Store name into a regular expression. This avoids regex metacharacter bugs in legitimate Shopify shop names.

## Runtime Flow

For each Inbox scan or Inbox backfill chunk:

1. Scan Gmail Inbox metadata under the existing per-mailbox IMAP lease.
2. Identify exact Shopify order subjects using the cached canonical Shopify name.
3. Persist every matching message and conversation normally so application search and Gmail-only conversation detail continue to work.
4. Suppress only the local Inbox label for matching thread IDs during both persistence and Inbox reconciliation.
5. Create one existing `ARCHIVE` operation per matching conversation version, with nullable actor and trigger `SHOPIFY_ORDER_SUBJECT`.
6. Enqueue the existing Gmail label operation worker. The worker waits for the mailbox IMAP lease held by sync, then removes `\\Inbox` from every Inbox UID in the Gmail thread.
7. Keep Gmail All Mail, message bodies, conversation history, unread metadata, and non-Inbox labels intact.

The existing Archive idempotency key remains based on mailbox, conversation, and `lastActivityAt`. Manual and automatic Archive requests for the same conversation version converge on the same operation.

## Local Inbox Consistency

Matching thread IDs are supplied to both persistence and reconciliation as `suppressInboxThreadIds`.

- `observedGmailLabelNames()` removes normalized `inbox` when suppression is active, even when Gmail metadata or the scan source contains Inbox.
- `reconcileInboxState()` skips suppressed thread IDs instead of recreating the local Inbox join.
- the message remains persisted and advances the sync/backfill cursor.

If Archive enqueue fails, the existing Archive transaction restores the local Inbox join and marks the operation failed. The mailbox sync fails safely rather than leaving a locally hidden message without durable Gmail intent.

## Failure and Retry Semantics

- Matching is a pure local decision and never fails because Shopify is temporarily unavailable.
- A missing canonical Shopify name on a non-Shopify Store is expected and has no effect. A missing canonical name on a connected Shopify Store emits a structured data-integrity error and does not create an automatic operation; the system never infers a replacement value.
- Archive worker retries and dead-letter behavior remain unchanged.
- On final failure, Gmail readback decides whether to restore local Inbox state.
- Automatic matching and operation creation are enabled by default.
- An emergency runtime switch, `MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED`, disables new automatic operations only when its exact value is `true`. It does not cancel operations already durably queued.

## Existing Conversation Backfill

The rollout command operates on application-visible Inbox conversations; it does not scan unrelated Gmail mail or mutate Gmail directly.

Default mode is dry-run. It:

1. resolves target active Stores/mailboxes;
2. reads the canonical name from Shopify once per Store;
3. lists local conversations carrying the active Inbox label;
4. applies the same exact subject matcher;
5. reports counts without DB writes or queue writes.

Apply mode requires `--apply` plus either a specific `--store-id`, a specific `--mailbox-id`, or explicit `--all`. It persists the canonical Shopify name and creates the same durable Archive operations used by runtime sync. The operation worker performs Gmail changes under the normal mailbox lease.

The first production pilot is Store `cmptiehgx0006qizscyacyfa3` (`ThreadsMuse`). A dry-run and reviewed match count are required before apply mode.

## Observability

Mailbox sync logs counts only:

```text
[MailboxSync] shopify_order_auto_archive mailboxId=... matchedThreads=... queued=...
```

Missing-name logs contain Store and mailbox IDs but no subject or customer name. The operation payload records the trigger but does not add new customer data.

## Out of Scope

- Gmail OAuth or Gmail Filter API integration.
- Direct Gmail filtering before IMAP delivery.
- Deleting, spamming, or marking matching messages read.
- A user-facing rule builder or mailbox settings UI.
- Fuzzy, case-insensitive, partial-name, sender-based, body-based, `Re:`, or `Fwd:` matching.
- Cancelling already queued Archive operations when the runtime switch is disabled.

## Acceptance Criteria

1. `[ThreadsMuse] Order #TM30583 placed by Amanda Christensen` matches only when the cached Shopify name is exactly `ThreadsMuse`.
2. A matching message is persisted but never gains or regains the local Inbox label during sync or backfill.
3. One idempotent Archive operation is queued for the matching conversation version with a null actor and automatic trigger.
4. The existing worker archives the complete Gmail thread and keeps it in All Mail.
5. A nonmatching subject follows the existing mailbox flow unchanged.
6. A missing Shopify canonical name on a connected Store or an emergency-disabled runtime switch creates no automatic operation; no fallback name is used.
7. Enqueue failure restores local Inbox state.
8. Dry-run backfill performs no DB writes, queue writes, or Gmail mutations.
9. No test contacts Shopify or Gmail.
