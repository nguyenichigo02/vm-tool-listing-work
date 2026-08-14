# Mailbox Gmail-Like Layout Design

## Goal

Make the Mailboxes route feel closer to Gmail's reading workflow while preserving the support-specific mailbox, label, internal-note, response-metric, and reply-delivery features.

## Approved interaction

- `/mailboxes` uses the same compact 56px dark shell as Auto Fulfill: the global navigation is hidden and replaced by the VMG mark plus a Dashboard back button.
- The Mailbox filter rail remains available inside the page and keeps its existing collapse control. It must not be the global navigation replacement.
- The conversation reader keeps the message thread as the primary content. The rich reply editor and internal-note textarea are not rendered in the reader by default.
- The reader exposes compact Gmail-style `Reply` and `Internal note` launch actions at the bottom of the thread. Each action expands the matching composer inline in the reader; no reply modal or backdrop is used.
- Collapsing the inline composer keeps the current reply HTML/plain-text draft, attachments, and note draft in React state. Collapsing does not send, discard, or mutate mailbox data.
- The inline composer keeps the existing attachment upload, rich-text toolbar, internal-note persistence, queued/sending/verifying status, and delivery recovery behavior.
- The inline composer can be collapsed from its close control or Escape without changing send semantics.

## Layout rules

- The compact shell must be selected before the normal global sidebar branch in `AuthedShell`.
- Mailbox page content remains width-constrained by its own `pageShell`; no API, database, authentication, or mailbox state changes are part of this work.
- Desktop reader layout may use the freed global-sidebar width for the conversation list and thread. The inner filter rail collapse remains reversible.
- At mobile widths, the mailbox page must remain a usable single-column flow: the inner filter rail cannot consume the conversation list column, and the conversation list/detail must not collapse to zero width.

## Acceptance criteria

1. The Mailboxes route renders the compact shell with `Sparkles` and `Back to dashboard` controls, while other normal routes retain the full sidebar.
2. A selected conversation shows no rich editor toolbar or reply textarea until `Reply` or `Internal note` is clicked.
3. Reply expands an inline Gmail-style composer at the bottom of the reader; Internal note expands the same inline surface in note mode.
4. Collapsing and reopening the inline composer preserves the current draft state.
5. Existing send, attachment, internal-note, delivery-status, label, and reader actions remain wired to their existing callbacks.
6. Focused source-contract tests pass, the production build passes, and a 390px browser check shows a visible conversation list or reader rather than a zero-width column.

## Non-goals

- No global sidebar redesign for routes other than Mailboxes.
- No new reply API, database migration, delivery-state change, or Gmail synchronization behavior.
- No automatic reply sending on inline composer open or close.
- No reply modal or backdrop interaction.
