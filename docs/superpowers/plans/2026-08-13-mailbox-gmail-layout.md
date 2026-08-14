# Mailbox Gmail-Like Layout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Mailboxes a compact global shell and a Gmail-like click-to-expand inline reply composer without changing mailbox business behavior.

**Architecture:** Route `/mailboxes` will reuse the existing compact shell branch in `AuthedShell`. `ConversationDetail` will retain draft and delivery state but render only a small Gmail-style action row until a new `ReplyComposerInline` is expanded at the bottom of the reader. Existing callback props and API calls remain unchanged.

**Tech Stack:** Next.js App Router, React client components, TypeScript, inline React CSS objects, Vitest source-contract tests, browser verification at desktop and 390px mobile widths.

## Global Constraints

- Preserve all unrelated dirty-worktree changes; only touch the mailbox shell, mailbox reader, focused UI tests, and these design artifacts.
- Do not change API routes, Prisma schema, mailbox sync, Gmail flags, reply queue semantics, or database state.
- Keep all imports top-level static; do not add dynamic imports.
- Reply and internal-note drafts stay in component state when the inline composer collapses.
- Mobile must keep the conversation list/detail visible and must not retain a fixed desktop grid that creates a zero-width content column.
- Do not commit or push unrelated worktree changes.

### Task 1: Lock the approved UI contract with failing tests

**Files:**
- Modify: `src/app/(authed)/mailboxes/mailbox-ui-source.test.ts`
- Modify: `tests/mailbox-ui-source.test.ts` only if the existing duplicate contract is the active focused suite

**Interfaces:**
- Consumes: current `AuthedShell` and `MailboxesClient` source.
- Produces: source assertions proving Mailboxes uses the compact shell and the composer is launch-only by default.

- [ ] **Step 1: Add the failing assertions**

    Assert that the Mailboxes route participates in the compact shell branch, that `ConversationDetail` has a closed composer state, that the reader renders `ReplyComposerInline` with a region label and collapse behavior, and that no reply modal function exists. Assert the inner mobile layout has an explicit one-column media-query class or equivalent responsive rule.

- [ ] **Step 2: Run the focused test and verify it fails for the missing behavior**

  Run:

  ```bash
  ./node_modules/.bin/tsx --test src/app/\(authed\)/mailboxes/mailbox-ui-source.test.ts
  ```

  Expected result: the new assertions fail because the current shell branch excludes `/mailboxes`, the composer is not Gmail-style inline, and no inline reply component exists.

### Task 2: Implement compact Mailboxes shell

**Files:**
- Modify: `src/app/(authed)/AuthedShell.tsx`

**Interfaces:**
- Consumes: existing `isMailboxRoute` pathname detection and compact Auto Fulfill shell branch.
- Produces: `/mailboxes` renders the existing 56px compact rail with the VMG mark and Dashboard back button.

- [ ] **Step 1: Extend the compact branch condition**

  Include `isMailboxRoute` in the existing `if (pathname.startsWith("/auto-fulfill") || isAiHubRoute)` branch. Do not alter `NAV_ITEMS`, permission filtering, or the normal sidebar branch.

- [ ] **Step 2: Run the shell source test**

  Run the focused UI source test from Task 1 and confirm the compact-shell assertions pass after the Mailboxes branch is changed.

### Task 3: Convert inline composer to Gmail-style launch actions plus inline composer

**Files:**
- Modify: `src/app/(authed)/mailboxes/MailboxesClient.tsx`

**Interfaces:**
- Consumes: existing `ConversationDetail` props, `ReplyRichTextEditor`, attachment callbacks, `replyStatusLabel`, and internal-note callback.
- Produces: `ReplyComposerInline` with `open`, `mode`, draft values, attachment actions, send/save callbacks, and `onClose`.

- [ ] **Step 1: Add closed-by-default composer state**

  Add `const [composerOpen, setComposerOpen] = useState(false)` in `ConversationDetail`. Reset it to `false` when `conversation.id` changes. Keep `composerMode` and all existing draft state intact.

- [ ] **Step 2: Replace the always-visible editor with Gmail-style launch actions**

  Render a compact reader footer containing pill-shaped `Reply` and `Internal note` buttons. Each button sets the mode and expands the inline composer. Do not render `ReplyRichTextEditor`, the internal-note textarea, attachment chips, or send/save controls in the collapsed footer.

- [ ] **Step 3: Extract the existing composer controls into `ReplyComposerInline`**

  Keep the current rich editor for reply mode and textarea for note mode. Add `role="region"`, an accessible reply-composer label, a collapse button, and Escape handling. Keep the existing disabled conditions and callback calls exactly wired. Collapsing must only call `onClose` so draft state remains in the parent.

- [ ] **Step 4: Add responsive inner mailbox layout rules**

  Add a stable class or global CSS rule for the mailbox grid at widths below 768px. The rule must make the inner grid one column, allow the filter rail and list/detail to occupy full width, and avoid the current `260px + minmax(0, 1fr)` desktop grid at mobile widths. Keep the existing desktop inline layout objects.

- [ ] **Step 5: Run the focused source-contract tests**

  Run:

  ```bash
  ./node_modules/.bin/tsx --test src/app/\(authed\)/mailboxes/mailbox-ui-source.test.ts
  pnpm exec vitest run tests/mailbox-ui-source.test.ts tests/mailbox-reply-mode-source.test.ts tests/mailbox-reply-editor-source.test.ts
  ```

  Expected result: all focused mailbox UI contracts pass.

### Task 4: Verify build and browser behavior

**Files:**
- Inspect only: `src/app/(authed)/AuthedShell.tsx`, `src/app/(authed)/mailboxes/MailboxesClient.tsx`, `src/app/globals.css`

**Interfaces:**
- Consumes: the compact shell and modal implementation from Tasks 2–3.
- Produces: fresh test/build evidence and a visual check at desktop and 390px widths.

- [ ] **Step 1: Run formatting and diff checks**

  ```bash
  pnpm exec biome check 'src/app/(authed)/AuthedShell.tsx' 'src/app/(authed)/mailboxes/MailboxesClient.tsx' 'src/app/(authed)/mailboxes/mailbox-ui-source.test.ts'
  git diff --check
  ```

- [ ] **Step 2: Run the production build**

  ```bash
  pnpm run build
  ```

  If stale `.next/standalone` artifacts cause `ENOTEMPTY`, remove only the generated `.next` directory and rerun the build; do not touch tracked tests or unrelated files.

- [ ] **Step 3: Browser-check desktop and mobile**

  Open the local Mailboxes route. Confirm desktop has the compact 56px global rail, the selected reader has only the compact Gmail-style Reply/Internal note action footer, and clicking Reply expands the composer inline without a backdrop. At 390px, confirm the inner filter/list/detail flow is visible and no content column is zero width.

- [ ] **Step 4: Inspect worktree boundaries**

  ```bash
  git status --short
  ```

  Confirm unrelated POD and pre-existing mailbox-config/store-switcher changes remain untouched and only the intended mailbox UI/test/docs files changed.
