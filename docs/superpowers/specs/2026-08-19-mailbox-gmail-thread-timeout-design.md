# Mailbox Gmail Thread Timeout Design

Date: 2026-08-19
Status: Implemented; pending authorized deployment and browser verification

## Goal

Keep a mailbox conversation readable when Gmail/IMAP is slow while repairing
the cache path that repeatedly forces the same expensive live fetch.

The target failure is a Gmail-only conversation whose cached messages have
body content but still contain unresolved inline `cid:` image references. The
current route discards that cache, fetches the complete Gmail thread, and
returns `504 Gmail thread fetch timed out` after 12 seconds.

## Verified Failure Chain

1. The target conversation has a complete cached message set, but at least one
   body matches `hasUnresolvedInlineImageReference`.
2. `cachedGmailThreadMessages` returns `null`, so the Gmail-only detail path
   must fetch every message from Gmail All Mail.
3. The detail timeout is 12 seconds. Its `Promise.race` rejects the request but
   does not cancel the underlying ImapFlow operation.
4. The Gmail-only branch has no RT-history fallback, so the client renders an
   empty body after the 504.
5. A successful live fetch does not currently replace the stale cached bodies,
   so the next open can repeat the same path.

## Design

### Cache classification

Classify a cached thread with two independent properties:

- `complete`: there is at least one cached message and the number of cached
  messages is at least the conversation `articleCount` when that count is
  available;
- `needsRefresh`: the complete cache contains an unresolved inline image
  reference.

A complete cache remains a valid display fallback even when `needsRefresh` is
true. An incomplete or empty cache is not sufficient to avoid a live fetch.

### Gmail detail request behavior

- Complete and clean cache: return the existing cache-only response.
- Complete cache needing refresh: start one bounded live fetch, but retain the
  complete cache as the fallback response.
- Live fetch succeeds: use the live messages and persist their parsed bodies
  and content types into existing `GmailMessageLink` rows for this mailbox and
  thread.
- Live fetch times out or fails and a complete cache exists: return HTTP 200
  using the cached messages, log a degraded-cache event, and preserve the
  existing response shape. The UI must not show the fatal “body not loaded”
  state for a readable cached body.
- Live fetch fails without a complete cache: keep the existing 504 error.

The RT-backed branch uses the same complete-cache fallback before falling back
to RT history. This keeps the two detail paths consistent without changing RT
data semantics.

### IMAP timeout cleanup

When the route-level 12-second timeout fires, call the adapter's existing
`closeActiveConnection()` hook before returning the timeout result. This fences
the active ImapFlow connection so its mailbox lock can be released instead of
continuing in the background for the longer adapter operation timeout.

Concurrent detail requests for the same mailbox and Gmail thread share one
in-flight fetch promise. A timeout removes that promise after the connection
has been fenced, preventing repeated clicks from creating parallel IMAP
fetches.

### Cache repair

Persist only rows that already exist for the requested mailbox and Gmail
thread. Update `body` and `contentType` from the successfully parsed live
message; do not create messages, alter labels, change unread flags, or run a
mailbox sync. A failed cache repair is logged but does not turn a successful
Gmail detail response into a 5xx response.

## API and UI Contract

The JSON response shape remains unchanged. A degraded cache response is still a
normal 200 response with the same `conversation`, `gmailThreadId`, and
`threads` fields. Server logs identify whether the detail came from live Gmail
or a stale-but-readable cache.

## Safety Boundaries

- No Prisma migration is required.
- No Gmail mutation is performed by the detail path.
- No unread/read flags or labels are changed.
- Cache repair is restricted by `mailboxId`, `gmailThreadId`, and existing
  `gmailMessageId` rows.
- The 12-second route budget remains unchanged in this slice; increasing it is
  a separate measured decision after timeout/lock metrics are available.

## Verification Criteria

- A complete cache with unresolved `cid:` content is classified as displayable
  and refreshable.
- A live timeout invokes `closeActiveConnection()` and returns cached messages
  when available.
- A successful live fetch updates the matching existing cache rows.
- Two concurrent requests for the same mailbox/thread do not start two live
  fetches.
- An incomplete cache still returns the existing 504 when live Gmail is
  unavailable.
- Existing Gmail parsing, RT fallback, response-metric repair, and source
  contract tests remain green.
