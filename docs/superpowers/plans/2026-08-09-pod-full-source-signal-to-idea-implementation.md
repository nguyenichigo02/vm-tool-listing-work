# POD US Trend Discovery to Design Brief Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add seedless US cultural-trend discovery, evidence-preserving validation, balanced selection, and original POD apparel design-brief generation to the existing Edge extension and POD skill.

**Architecture:** Keep the existing observation store, source adapters, checkpoint executor, and competitor-intelligence boundary. Add a separate seedless discovery program and use an explicit file handoff between the Edge extension and the Codex skill: discovery NDJSON → skill validation plan → enriched Edge run → final design artifacts. The existing seed planner remains a candidate-specific validation engine and the legacy keyword score never selects the final 20 ideas.

**Tech Stack:** Microsoft Edge Manifest V3 extension, browser JavaScript ES modules, `chrome.storage.local`, `chrome.alarms`, Node.js ESM skill scripts, JSON/JSONL/NDJSON, Node built-in test runner.

## Global Constraints

- Target market is exactly `US / en-US / USD`.
- Product scope is POD clothing; do not ask the workflow to choose a product category.
- A run returns at most 20 ideas and never pads the result with weak ideas.
- Default balance is 4 Flash, 9 Rising, and 7 Durable/Seasonal.
- Every accepted idea has exactly five distinct creative routes.
- IP Watchlist records never count toward the main 20.
- Viral wording is evidence only; generated wording must be original-first.
- Social metrics, autocomplete rank, Etsy counts/reviews, and ad longevity retain their source semantics.
- Competitor evidence cannot assert spend, targeting, ROAS, revenue, margin, or profit.
- Daily discovery targets approximately `20:00 Asia/Ho_Chi_Minh`; Edge-closed time is not reported as active execution.
- No CAPTCHA/login bypass, private API, or anti-bot evasion.
- Preserve legacy `pod-keyword-signal/v1` and `/v2` input compatibility.
- Preserve unrelated dirty-worktree changes.
- Do not stage, commit, push, or deploy during this implementation.
- Use top-level static imports; do not add function-body dynamic imports.

---

## File structure and ownership

### Extension files to create

- `tools/POD all /pod-trend-harvester/lib/discoveryContracts.js` — source groups and pure validation helpers.
- `tools/POD all /pod-trend-harvester/lib/discoveryPlan.js` — deterministic seedless source plan.
- `tools/POD all /pod-trend-harvester/lib/discoveryAdapters.js` — source-wide parser wrappers.
- `tools/POD all /pod-trend-harvester/lib/discoveryRun.js` — persisted discovery job state machine.
- `tools/POD all /pod-trend-harvester/lib/discoveryExecutor.js` — checkpointed sequential executor.
- `tools/POD all /pod-trend-harvester/lib/discoveryExport.js` — discovery and enriched-run NDJSON transport.
- `tools/POD all /pod-trend-harvester/lib/discoveryScheduler.js` — 20:00 eligibility, catch-up, and manual cooldown.
- `tools/POD all /pod-trend-harvester/lib/validationPlan.js` — imported skill-plan validation and conversion to executable steps.
- `tools/POD all /pod-trend-harvester/content/google-daily-trends.js` — visible US Daily Trends capture.
- Focused `tests/discovery-*.test.js` and fixtures for each responsibility.

### Extension files to modify

- `manifest.json` — `alarms` permission and Google Daily Trends content surface.
- `background.js` — message routing and source capture integration only.
- `lib/store.js` — discovery job, schedule, validation plan, and export metadata accessors.
- `lib/socialAdapters.js` — source-wide modes without changing existing query-mode contracts.
- `lib/sourceRegistry.js` — semantic source-group metadata.
- `app/app.html`, `app/app.js`, `app/app.css` — Discovery UI and explicit file handoff.
- `README.md`, `MANUAL-TEST-CHECKLIST.md`, `FULL-SOURCE-LIVE-VERIFICATION.md` — truthful operating instructions.

### Skill files to create

- `.codex/skills/pod-keyword-to-idea/schemas/pod-discovery-candidate-v1.schema.json`.
- `.codex/skills/pod-keyword-to-idea/schemas/pod-discovery-run-v1.schema.json`.
- `.codex/skills/pod-keyword-to-idea/schemas/pod-enriched-run-v1.schema.json`.
- `.codex/skills/pod-keyword-to-idea/schemas/pod-validation-plan-v1.schema.json`.
- `.codex/skills/pod-keyword-to-idea/schemas/pod-design-opportunity-v1.schema.json`.
- `.codex/skills/pod-keyword-to-idea/schemas/pod-prompt-pack-v1.schema.json`.
- `.codex/skills/pod-keyword-to-idea/scripts/source-groups.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/build-discovery-inbox.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/classify-lifecycle.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/quarantine-ip.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/build-validation-plan.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/merge-validation-evidence.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/select-opportunities.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/build-design-brief-input.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/validate-design-briefs.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/prompt-adapters.mjs`.
- `.codex/skills/pod-keyword-to-idea/scripts/light-dark-tokens.mjs`.
- `.codex/skills/pod-keyword-to-idea/templates/design-opportunity-generation.md`.
- `.codex/skills/pod-keyword-to-idea/references/discovery-policy.md`.
- `.codex/skills/pod-keyword-to-idea/references/design-brief-policy.md`.
- Focused `.test.mjs` files and golden fixtures.

### Skill files to modify

- `SKILL.md` — two-pass extension handoff and final artifact workflow.
- `scripts/validate-input.mjs`, `scripts/normalize-input.mjs` — accept discovery/enriched transports.
- `scripts/evaluate-gates.mjs` — balanced lifecycle gates without legacy universal score.
- `scripts/generate-ideas.mjs` — retain legacy API while delegating new design generation.
- `scripts/write-run-artifacts.mjs` — new reconciled artifact set.
- `references/evidence-policy.md`, `references/pod-idea-framework.md`, `references/risk-gates.md` — approved semantics.

---

## Phase A — Extension seedless discovery

### Task 1: Lock source-group and transport contracts

**Files:**

- Create: `tools/POD all /pod-trend-harvester/lib/discoveryContracts.js`
- Modify: `tools/POD all /pod-trend-harvester/lib/sourceRegistry.js`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-contracts.test.js`

**Interfaces:**

- Consumes: `canonicalSourceId(sourceId)` from `lib/sourceRegistry.js`.
- Produces: `DISCOVERY_SCHEMA_VERSION`, `SOURCE_GROUPS`, `sourceGroupFor(sourceId)`, `validateDiscoveryPlan(value)`, `validateValidationPlan(value)`.

- [ ] **Step 1: Write the failing contract tests**

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  sourceGroupFor,
  validateDiscoveryPlan,
  validateValidationPlan,
} from '../lib/discoveryContracts.js';

test('maps canonical sources to semantic independent groups', () => {
  assert.equal(sourceGroupFor('google-trends'), 'search-trend');
  assert.equal(sourceGroupFor('google-autocomplete'), 'search-language');
  assert.equal(sourceGroupFor('etsy-marketplace'), 'marketplace');
  assert.equal(sourceGroupFor('tiktok'), 'social-video');
});

test('rejects seed-dependent discovery plans and malformed validation plans', () => {
  assert.equal(validateDiscoveryPlan({ schemaVersion: 'pod-discovery-plan/v1', seeds: ['nurse'], steps: [] }).ok, false);
  assert.equal(validateValidationPlan({ schemaVersion: 'pod-validation-plan/v1', candidates: [] }).ok, false);
});
```

- [ ] **Step 2: Run the focused test and verify failure**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-contracts.test.js`

Expected: FAIL because `lib/discoveryContracts.js` does not exist.

- [ ] **Step 3: Implement the immutable source-group map and validators**

```js
export const DISCOVERY_SCHEMA_VERSION = 'pod-discovery-plan/v1';

export const SOURCE_GROUPS = Object.freeze({
  'google-trends': 'search-trend',
  reddit: 'community',
  tiktok: 'social-video',
  x: 'cultural-velocity',
  pinterest: 'visual-aesthetic',
  youtube: 'creator-video',
  'etsy-autocomplete': 'marketplace',
  'etsy-marketplace': 'marketplace',
  'google-autocomplete': 'search-language',
});

export function sourceGroupFor(sourceId) {
  return SOURCE_GROUPS[sourceId] || null;
}
```

Validators must reject unknown schema versions, empty steps/candidates, non-US target markets, duplicate step IDs, and validation steps without `candidateId`, `source`, `query`, and `mode`.

The validation-plan shape is fixed as:

```js
{
  schemaVersion: 'pod-validation-plan/v1',
  planId: 'validation_<stable-hash>',
  discoveryRunId: 'discovery-run-id',
  targetMarket: { geo: 'US', locale: 'en-US', currency: 'USD' },
  createdAt: 'ISO timestamp',
  candidates: [{ candidateId: 'cand_1', theme: 'run club', lifecycle: 'rising' }],
  steps: [{ id: 'step_1', candidateId: 'cand_1', source: 'etsy-marketplace', sourceGroup: 'marketplace', query: 'run club shirt', mode: 'search', delayMs: 4000 }],
}
```

- [ ] **Step 4: Expose `sourceGroup` from `listSourceDefinitions()` without changing existing IDs**

Each registered source definition gains `sourceGroup: sourceGroupFor(id)`. Existing tests for evidence classes and purchase-intent weights must remain unchanged.

- [ ] **Step 5: Run focused and registry tests**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-contracts.test.js tests/source-registry.test.js`

Expected: PASS.

- [ ] **Step 6: Review checkpoint; do not commit**

Run: `git diff --check -- "tools/POD all /pod-trend-harvester/lib/discoveryContracts.js" "tools/POD all /pod-trend-harvester/lib/sourceRegistry.js"`

Expected: no output.

### Task 2: Build a deterministic discovery plan without seeds

**Files:**

- Create: `tools/POD all /pod-trend-harvester/lib/discoveryPlan.js`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-plan.test.js`

**Interfaces:**

- Consumes: `validateDiscoveryPlan(plan)`.
- Produces: `buildDiscoveryPlan({ targetMarket, filters, createdAt }): DiscoveryPlan`.

- [ ] **Step 1: Write failing plan tests**

```js
test('builds the same seedless plan for the same market and date', () => {
  const input = {
    targetMarket: { geo: 'US', locale: 'en-US', currency: 'USD' },
    filters: { include: ['pet'], exclude: ['politics'] },
    createdAt: '2026-08-09T13:00:00.000Z',
  };
  const first = buildDiscoveryPlan(input);
  const second = buildDiscoveryPlan(input);
  assert.deepEqual(first, second);
  assert.equal('seeds' in first, false);
  assert.deepEqual(first.steps.map((step) => step.source), [
    'google-trends', 'tiktok', 'tiktok', 'reddit', 'x', 'pinterest', 'youtube',
  ]);
});
```

- [ ] **Step 2: Run and verify failure**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-plan.test.js`

Expected: FAIL because `buildDiscoveryPlan` is undefined.

- [ ] **Step 3: Implement the exact source-wide steps**

```js
const SURFACES = [
  ['google-trends', 'daily', 'https://trends.google.com/trending?geo=US', 5000],
  ['tiktok', 'hashtag', 'https://ads.tiktok.com/creative/creativeCenter/trends/hashtag?countryCode=US&period=7&region=US', 7000],
  ['tiktok', 'video', 'https://ads.tiktok.com/creative/creativeCenter/trends/video?countryCode=US&period=7&region=US', 7000],
  ['reddit', 'popular', 'https://www.reddit.com/r/popular/', 5000],
  ['x', 'explore', 'https://x.com/explore/tabs/trending', 5000],
  ['pinterest', 'trends-home', 'https://trends.pinterest.com/', 5000],
  ['youtube', 'trending', 'https://www.youtube.com/feed/trending', 5000],
];
```

Step IDs must be stable hashes of `source|mode|url`; filters are preserved as ranking metadata and must not remove capture steps.

- [ ] **Step 4: Add rejection tests for non-US market and filter-driven source removal**

Assert that a non-US market throws and that `exclude: ['politics']` does not remove X capture from the raw plan.

- [ ] **Step 5: Run tests and checkpoint**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-plan.test.js tests/discovery-contracts.test.js`

Expected: PASS. Do not stage or commit.

### Task 3: Add source-wide capture adapters

**Files:**

- Create: `tools/POD all /pod-trend-harvester/lib/discoveryAdapters.js`
- Create: `tools/POD all /pod-trend-harvester/content/google-daily-trends.js`
- Modify: `tools/POD all /pod-trend-harvester/lib/socialAdapters.js`
- Modify: `tools/POD all /pod-trend-harvester/manifest.json`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-adapters.test.js`
- Create fixtures: `tests/fixtures/discovery/google-daily.html`, `reddit-popular.html`, `pinterest-home.html`, `youtube-trending.html`, `x-explore.html`

**Interfaces:**

- Consumes: existing `createSocialObservation`, `parseRedditSearch`, `parsePinterestTrends`, `parseYouTubeSearch`, `parseXExplore`, and TikTok normalization.
- Produces: `parseDiscoverySurface({ source, mode, html, context }): PodObservation[]` and page message `HARVEST_GOOGLE_DAILY_TRENDS`.

- [ ] **Step 1: Add fixture tests that preserve visible text and provenance**

```js
test('parses source-wide discovery without inventing purchase intent', () => {
  const observations = parseDiscoverySurface({
    source: 'youtube',
    mode: 'trending',
    html: youtubeFixture,
    context: { sourceUrl: 'https://www.youtube.com/feed/trending', capturedAt: NOW },
  });
  assert.equal(observations[0].source, 'youtube');
  assert.equal(observations[0].query, null);
  assert.equal(observations[0].metrics.purchaseIntent, undefined);
  assert.match(observations[0].warnings.join(' '), /not product demand/i);
});
```

- [ ] **Step 2: Run the fixture test and verify failure**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-adapters.test.js`

Expected: FAIL because the wrapper and fixtures do not exist.

- [ ] **Step 3: Extend parsers with explicit modes**

Reddit Popular reuses article parsing with `query: null`; X reuses Explore;
Pinterest home extracts visible trend links/labels; YouTube Trending reuses video
cards but stores `query: null`. Do not modify existing query-mode output fields.

- [ ] **Step 4: Implement Google Daily Trends visible-page capture**

The content script must return only page-visible topic title, rank/order, displayed
search label, related visible terms, source URL, capture time, and `geo: US` when
the page explicitly shows United States. It must not call undocumented private
endpoints or infer volume from chart geometry.

- [ ] **Step 5: Add access-state and empty-surface tests**

Blocked/login/interstitial HTML must be detected before parsing. A recognized
empty list returns `[]`; unrecognized markup returns `parser-error` at the caller.

- [ ] **Step 6: Run all adapter regression tests**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-adapters.test.js tests/reddit.test.js tests/pinterest.test.js tests/youtube.test.js tests/x.test.js tests/tiktok-metrics.test.js tests/source-access.test.js`

Expected: PASS.

- [ ] **Step 7: Review checkpoint; do not commit**

Run: `git diff --check -- "tools/POD all /pod-trend-harvester"`

Expected: no whitespace errors.

### Task 4: Implement the discovery job state machine and executor

**Files:**

- Create: `tools/POD all /pod-trend-harvester/lib/discoveryRun.js`
- Create: `tools/POD all /pod-trend-harvester/lib/discoveryExecutor.js`
- Modify: `tools/POD all /pod-trend-harvester/lib/store.js`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-run.test.js`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-executor.test.js`

**Interfaces:**

- Consumes: `DiscoveryPlan.steps` and existing append-only observations.
- Produces: `createDiscoveryJob`, `resumeDiscoveryJob`, `recordDiscoveryStep`, `requestDiscoveryStop`, `finalizeDiscoveryJob`, `executeDiscoveryJob`.

- [ ] **Step 1: Write failing state-transition tests**

```js
test('checkpoints each source and exports partial work after stop', () => {
  let job = createDiscoveryJob({ id: 'disc_1', plan, createdAt: NOW });
  job = resumeDiscoveryJob(job, NOW);
  job = recordDiscoveryStep(job, plan.steps[0], {
    status: 'success', observationIds: ['obs_1'], warnings: [],
  }, LATER);
  job = requestDiscoveryStop(job, LATER);
  job = finalizeDiscoveryJob(job, LATER);
  assert.equal(job.status, 'stopped');
  assert.equal(job.exportable, true);
  assert.deepEqual(job.completedObservationIds, ['obs_1']);
});
```

- [ ] **Step 2: Run and verify failures**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-run.test.js tests/discovery-executor.test.js`

Expected: FAIL because the modules do not exist.

- [ ] **Step 3: Implement a discovery-specific state machine**

Use schema `pod-discovery-job/v1`, statuses `planned|running|stopping|stopped|completed|needs_attention`, one cursor, per-source results, and one checkpoint timestamp per completed step. Do not overload `pod-full-source-job/v1` because seeds are required there.

- [ ] **Step 4: Implement sequential execution with dependency injection**

Mirror `executeFullSourceJob`, but stop on explicit request only; source failures
become step results and do not terminate the queue. `login-required`, CAPTCHA, or
repeated rate-limit must mark the source `needs_attention` without retry loops.

- [ ] **Step 5: Add store accessors**

```js
async getDiscoveryJob() { return getRaw('discoveryJob', null); },
async setDiscoveryJob(job) { return setRaw('discoveryJob', job); },
async getDiscoverySchedule() { return getRaw('discoverySchedule', null); },
async setDiscoverySchedule(value) { return setRaw('discoverySchedule', value); },
async getValidationPlan() { return getRaw('validationPlan', null); },
async setValidationPlan(value) { return setRaw('validationPlan', value); },
```

- [ ] **Step 6: Run state, executor, and existing full-source tests**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-run.test.js tests/discovery-executor.test.js tests/full-source-run.test.js tests/full-source-executor.test.js tests/full-source-store.test.js`

Expected: PASS; the existing seeded job remains unchanged.

### Task 5: Wire background capture and discovery export

**Files:**

- Create: `tools/POD all /pod-trend-harvester/lib/discoveryExport.js`
- Modify: `tools/POD all /pod-trend-harvester/background.js`
- Modify: `tools/POD all /pod-trend-harvester/lib/store.js`
- Modify: `tools/POD all /pod-trend-harvester/manifest.json`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-export.test.js`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-e2e.test.js`

**Interfaces:**

- Consumes: discovery plan/job, `parseDiscoverySurface`, `store.appendObservations`.
- Produces: `buildDiscoveryExportBundle({ job, observations, extensionVersion })`, background messages `START_DISCOVERY`, `STOP_DISCOVERY`, `RESUME_DISCOVERY`, `GET_DISCOVERY_JOB`, `EXPORT_DISCOVERY_RUN`.

- [ ] **Step 1: Write a failing export test**

```js
test('exports header plus only observations belonging to the discovery job', () => {
  const bundle = buildDiscoveryExportBundle({ job, observations, extensionVersion: '0.3.0' });
  assert.equal(bundle.header.schemaVersion, 'pod-discovery-run/v1');
  assert.equal(bundle.header.mode, 'discovery');
  assert.deepEqual(bundle.records.map((record) => record.observationId), ['obs_owned']);
  assert.equal(bundle.ndjson.split('\n').filter(Boolean).length, 2);
});
```

- [ ] **Step 2: Run and verify failure**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-export.test.js tests/discovery-e2e.test.js`

Expected: FAIL because discovery export and routes do not exist.

- [ ] **Step 3: Implement source capture dispatch**

Add `captureDiscoveryStep(step)` with explicit branches for Google Daily Trends,
TikTok hashtag/video, Reddit Popular, X Explore, Pinterest home, and YouTube
Trending. Every branch must call access detection before parsing and append only
validated observations.

- [ ] **Step 4: Implement run-port messages and checkpoint progress**

Progress messages use `DISCOVERY_PROGRESS` with `{ phase, job, step, result }`.
Closing the dashboard must not lose the persisted job. A stop request is honored
after the current bounded step is checkpointed.

- [ ] **Step 5: Implement discovery NDJSON export**

Line 1 is `pod-discovery-run/v1`; remaining lines are canonical observations with
`mode: discovery`, source group, URL, captured time, geo confidence, raw labels,
metrics, and warnings. Do not aggregate away raw phrases.

- [ ] **Step 6: Bump the extension version to `0.3.0`**

Change only `manifest.json.version` after the new discovery transport and
background routes pass focused tests. Export headers must read this version from
the manifest rather than hard-code it.

- [ ] **Step 7: Run focused and full extension tests**

Run: `cd "tools/POD all /pod-trend-harvester" && npm test`

Expected: all existing and new tests PASS.

## Phase B — Scheduling and Edge UX

### Task 6: Add the daily 20:00 scheduler and catch-up behavior

**Files:**

- Create: `tools/POD all /pod-trend-harvester/lib/discoveryScheduler.js`
- Modify: `tools/POD all /pod-trend-harvester/manifest.json`
- Modify: `tools/POD all /pod-trend-harvester/background.js`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-scheduler.test.js`

**Interfaces:**

- Consumes: persisted schedule state and `START_DISCOVERY` eligibility.
- Produces: `nextDailyEligibility(now)`, `evaluateDiscoverySchedule(state, now)`, `recordDiscoveryStarted(state, now, trigger)`.

- [ ] **Step 1: Write timezone and catch-up tests**

```js
test('targets 20:00 Asia/Ho_Chi_Minh and catches up once after Edge reopens', () => {
  const before = evaluateDiscoverySchedule(enabledState, new Date('2026-08-09T12:30:00.000Z'));
  assert.equal(before.runNow, false);
  const due = evaluateDiscoverySchedule(enabledState, new Date('2026-08-09T13:05:00.000Z'));
  assert.equal(due.runNow, true);
  assert.equal(due.trigger, 'daily-catch-up');
});
```

- [ ] **Step 2: Run and verify failure**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-scheduler.test.js`

Expected: FAIL because scheduler functions do not exist.

- [ ] **Step 3: Implement pure timezone eligibility**

Use `Intl.DateTimeFormat(..., { timeZone: 'Asia/Ho_Chi_Minh' })`; persist the last
eligible local date and last started time. A missed run catches up at most once.
Manual `Scan now` does not erase the next daily date unless it occurs inside that
date's eligible window.

- [ ] **Step 4: Add `alarms` and startup hooks**

Create a lightweight periodic alarm for eligibility checks. On `runtime.onStartup`
and `runtime.onInstalled`, evaluate catch-up. Do not claim an alarm ran while Edge
was closed.

- [ ] **Step 5: Run scheduler and competitor-scheduler regression tests**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-scheduler.test.js tests/competitor-scheduler.test.js`

Expected: PASS.

### Task 7: Build the non-technical Discovery UI and file handoff

**Files:**

- Modify: `tools/POD all /pod-trend-harvester/app/app.html`
- Modify: `tools/POD all /pod-trend-harvester/app/app.js`
- Modify: `tools/POD all /pod-trend-harvester/app/app.css`
- Test: `tools/POD all /pod-trend-harvester/tests/discovery-ui-contract.test.js`

**Interfaces:**

- Consumes: discovery background messages and browser downloads.
- Produces: Discovery tab controls, filter state, progress, source health, discovery export, validation-plan import.

- [ ] **Step 1: Write a source-contract UI test**

The test reads `app.html` and `app.js` and asserts stable IDs:

```js
for (const id of [
  'dailyDiscoveryEnabled', 'scanNowBtn', 'discoveryFilters',
  'stopDiscoveryBtn', 'resumeDiscoveryBtn', 'exportDiscoveryBtn',
  'validationPlanFile', 'startValidationBtn', 'discoveryStatus',
]) assert.match(html, new RegExp(`id=["']${id}["']`));
assert.match(js, /START_DISCOVERY/);
assert.match(js, /IMPORT_VALIDATION_PLAN/);
```

- [ ] **Step 2: Run and verify failure**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/discovery-ui-contract.test.js`

Expected: FAIL because the controls do not exist.

- [ ] **Step 3: Add a first-position `Discovery` tab**

Render four primary actions only: daily toggle/next eligible time, `Scan now`,
optional filters, and `Review/export`. Keep legacy Seeds/Keywords/Capture tabs for
validation and backward compatibility.

- [ ] **Step 4: Implement truthful status rendering**

Show `discovering`, `stopping`, `stopped`, `completed with warnings`,
`needs attention`, and `ready for skill analysis`. Never render `0 trends` for a
blocked/login/rate-limit/parser-error source.

- [ ] **Step 5: Implement explicit handoff instructions**

After discovery export, show: “Run `$pod-keyword-to-idea` with this NDJSON to
create a validation plan.” The import control accepts only
`pod-validation-plan/v1`; invalid schema shows a line/field error before any tab
opens.

- [ ] **Step 6: Run UI contract and full extension tests**

Run: `cd "tools/POD all /pod-trend-harvester" && npm test`

Expected: PASS.

## Phase C — Skill Discovery Inbox and risk gates

### Task 8: Add discovery, validation, opportunity, and prompt schemas

**Files:**

- Create: `.codex/skills/pod-keyword-to-idea/schemas/pod-discovery-candidate-v1.schema.json`
- Create: `.codex/skills/pod-keyword-to-idea/schemas/pod-discovery-run-v1.schema.json`
- Create: `.codex/skills/pod-keyword-to-idea/schemas/pod-enriched-run-v1.schema.json`
- Create: `.codex/skills/pod-keyword-to-idea/schemas/pod-validation-plan-v1.schema.json`
- Create: `.codex/skills/pod-keyword-to-idea/schemas/pod-design-opportunity-v1.schema.json`
- Create: `.codex/skills/pod-keyword-to-idea/schemas/pod-prompt-pack-v1.schema.json`
- Modify: `.codex/skills/pod-keyword-to-idea/scripts/validate-input.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/discovery-schemas.test.mjs`

**Interfaces:**

- Consumes: `pod-discovery-run/v1`, legacy keyword signal v1/v2.
- Produces: strict schema validation for discovery transport, enriched transport, candidate, validation plan, design opportunity, and prompt pack records.

- [ ] **Step 1: Write failing schema tests**

```js
test('rejects a candidate without provenance or IP decision', () => {
  const result = validateDiscoveryCandidate({
    schemaVersion: 'pod-discovery-candidate/v1',
    candidateId: 'cand_1',
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /observationIds|ipDecision/);
});
```

- [ ] **Step 2: Run and verify failure**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/discovery-schemas.test.mjs`

Expected: FAIL because new schemas and validators do not exist.

- [ ] **Step 3: Implement exact approved fields**

Use `additionalProperties: false` at contract boundaries. Require observation IDs,
source groups, US confidence, lifecycle, facet object, POD translation state, IP
decision, qualification reasons, exactly five routes, and light/dark tokens.

- [ ] **Step 4: Extend input detection without breaking v1/v2**

`validate-input.mjs` must distinguish `pod-discovery-run/v1`,
`pod-signal-run/v2`, and legacy signal lines from the header schema, never filename.

- [ ] **Step 5: Run schema and legacy validation tests**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/discovery-schemas.test.mjs .codex/skills/pod-keyword-to-idea/tests/validate-input.test.mjs`

Expected: PASS.

### Task 9: Normalize raw observations into the Discovery Inbox

**Files:**

- Create: `.codex/skills/pod-keyword-to-idea/scripts/source-groups.mjs`
- Create: `.codex/skills/pod-keyword-to-idea/scripts/build-discovery-inbox.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/build-discovery-inbox.test.mjs`
- Create fixture: `.codex/skills/pod-keyword-to-idea/tests/fixtures/discovery-run.ndjson`

**Interfaces:**

- Consumes: canonical discovery observations.
- Produces: `sourceGroupForObservation(observation)`, `buildDiscoveryInbox(observations, options): DiscoveryCandidate[]`.

- [ ] **Step 1: Write failing dedupe and intent-separation tests**

```js
test('deduplicates aliases but does not merge different buyer or occasion intent', () => {
  const inbox = buildDiscoveryInbox(observations, { filters: {} });
  const teacher = inbox.filter((candidate) => candidate.theme.includes('teacher'));
  assert.equal(teacher.length, 2);
  assert.notEqual(teacher[0].facets.occasion, teacher[1].facets.occasion);
});

test('counts multiple TikTok URLs as one independent source group', () => {
  const [candidate] = buildDiscoveryInbox(twoTikTokObservations, { filters: {} });
  assert.deepEqual(candidate.sourceGroups, ['social-video']);
});
```

- [ ] **Step 2: Run and verify failure**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/build-discovery-inbox.test.mjs`

Expected: FAIL because the scripts do not exist.

- [ ] **Step 3: Implement conservative phrase normalization**

Normalize whitespace, case, hashtag prefix, and safe punctuation while preserving
`rawPhrases`. Do not strip meaningful names, negation, audience, product, occasion,
or personalization tokens.

- [ ] **Step 4: Implement theme and intent clustering**

Cluster only when cultural theme plus buyer/product/occasion intent are compatible.
Unknown facets create review candidates, not one global cluster. Preserve every
source URL through observation IDs.

- [ ] **Step 5: Apply filters as ranking annotations only**

Store `filterMatches` and `filterExclusions`; do not delete candidates from the
raw Discovery Inbox.

- [ ] **Step 6: Run focused tests**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/build-discovery-inbox.test.mjs`

Expected: PASS.

### Task 10: Classify lifecycle and quarantine IP before ideation

**Files:**

- Create: `.codex/skills/pod-keyword-to-idea/scripts/classify-lifecycle.mjs`
- Create: `.codex/skills/pod-keyword-to-idea/scripts/quarantine-ip.mjs`
- Modify: `.codex/skills/pod-keyword-to-idea/references/risk-gates.md`
- Test: `.codex/skills/pod-keyword-to-idea/tests/classify-lifecycle.test.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/quarantine-ip.test.mjs`

**Interfaces:**

- Consumes: DiscoveryCandidate plus comparable observation history.
- Produces: `classifyLifecycle(candidate, history, now)`, `decideIpQuarantine(candidate)`.

- [ ] **Step 1: Write failing lifecycle tests**

```js
test('does not call one large snapshot Rising', () => {
  const decision = classifyLifecycle(singleSnapshotCandidate, [], NOW);
  assert.equal(decision.lifecycle, 'unknown');
  assert.equal(decision.velocityState, 'not-comparable');
});

test('gives Flash a 72-hour maximum expiry', () => {
  const decision = classifyLifecycle(flashCandidate, [], NOW);
  assert.equal(decision.lifecycle, 'flash');
  assert.ok(Date.parse(decision.expiresAt) - Date.parse(NOW) <= 72 * 60 * 60 * 1000);
});
```

- [ ] **Step 2: Write failing IP isolation tests**

Named franchises, celebrities, leagues, teams, songs, copied slogans, and political
campaign phrases must become `watchlist` or `blocked`. A risky member must not
propagate risk to a separate safe candidate.

- [ ] **Step 3: Run and verify failures**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/classify-lifecycle.test.mjs .codex/skills/pod-keyword-to-idea/tests/quarantine-ip.test.mjs`

Expected: FAIL.

- [ ] **Step 4: Implement lifecycle decisions without a universal score**

Use age, recurrence, comparable captures, explicit event dates, and independent
source groups. Return reasons and caveats; never infer velocity from one metric.

- [ ] **Step 5: Implement deterministic preliminary IP rules**

Return `clear-for-ideation|review|watchlist|blocked` plus reasons. The rules are a
preliminary screen only and must include `automated-search-is-not-legal-clearance`.

- [ ] **Step 6: Run lifecycle, IP, and existing gate tests**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/classify-lifecycle.test.mjs .codex/skills/pod-keyword-to-idea/tests/quarantine-ip.test.mjs .codex/skills/pod-keyword-to-idea/tests/evaluate-gates.test.mjs`

Expected: PASS.

## Phase D — Candidate validation round trip

### Task 11: Generate a bounded candidate-specific validation plan

**Files:**

- Create: `.codex/skills/pod-keyword-to-idea/scripts/build-validation-plan.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/build-validation-plan.test.mjs`

**Interfaces:**

- Consumes: non-quarantined DiscoveryCandidate records.
- Produces: `buildValidationPlan({ candidates, targetMarket, maxCandidates, maxQueriesPerCandidate, createdAt }): ValidationPlan`.

- [ ] **Step 1: Write failing plan tests**

```js
test('creates bounded validation steps per candidate without cross-niche seed bleed', () => {
  const plan = buildValidationPlan({
    candidates: [runClub, teacherGraduation],
    targetMarket: US,
    maxCandidates: 30,
    maxQueriesPerCandidate: 8,
    createdAt: NOW,
  });
  assert.ok(plan.steps.every((step) => step.candidateId));
  assert.ok(plan.steps.filter((step) => step.candidateId === runClub.candidateId).every((step) => !/teacher/i.test(step.query)));
  assert.ok(plan.steps.length <= 16);
});
```

- [ ] **Step 2: Run and verify failure**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/build-validation-plan.test.mjs`

Expected: FAIL.

- [ ] **Step 3: Implement source-appropriate query variants**

For each candidate, create only the useful subset of Google autocomplete, Etsy
autocomplete, Etsy marketplace, Google Trends, Reddit search, YouTube search, X
search, and TikTok confirmation. Each step carries `candidateId`, `source`,
`sourceGroup`, `query`, `mode`, `delayMs`, and stable ID.

- [ ] **Step 4: Enforce quarantine and bounds**

Exclude `watchlist|blocked`; retain `review` only in a separate manual-review list.
Default `maxCandidates` is 30 and `maxQueriesPerCandidate` is 8.

- [ ] **Step 5: Add CLI output and schema validation**

Usage: `node build-validation-plan.mjs <run-summary.json> <discovery-inbox.jsonl> <validation-plan.json>`.
Write atomically and print counts only; do not print full evidence text to stdout.

- [ ] **Step 6: Run tests and checkpoint**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/build-validation-plan.test.mjs .codex/skills/pod-keyword-to-idea/tests/discovery-schemas.test.mjs`

Expected: PASS. Do not commit.

### Task 12: Import and execute validation plans in Edge

**Files:**

- Create: `tools/POD all /pod-trend-harvester/lib/validationPlan.js`
- Modify: `tools/POD all /pod-trend-harvester/background.js`
- Modify: `tools/POD all /pod-trend-harvester/app/app.js`
- Modify: `tools/POD all /pod-trend-harvester/lib/discoveryExport.js`
- Test: `tools/POD all /pod-trend-harvester/tests/validation-plan.test.js`
- Test: `tools/POD all /pod-trend-harvester/tests/validation-e2e.test.js`

**Interfaces:**

- Consumes: `pod-validation-plan/v1` JSON.
- Produces: `parseValidationPlan(text)`, `toFullSourceCompatibleSteps(plan)`, background messages `IMPORT_VALIDATION_PLAN`, `START_VALIDATION_PLAN`, `EXPORT_ENRICHED_RUN`.

- [ ] **Step 1: Write failing import tests**

```js
test('rejects unknown schema before opening any tab', () => {
  assert.throws(() => parseValidationPlan('{"schemaVersion":"unknown"}'), /schemaVersion/);
});

test('preserves candidateId through executable steps and export', () => {
  const parsed = parseValidationPlan(validPlanText);
  const [step] = toFullSourceCompatibleSteps(parsed);
  assert.equal(step.candidateId, 'cand_run_club');
});
```

- [ ] **Step 2: Run and verify failure**

Run: `cd "tools/POD all /pod-trend-harvester" && node --test tests/validation-plan.test.js tests/validation-e2e.test.js`

Expected: FAIL.

- [ ] **Step 3: Validate before persisting or navigating**

Reject unknown fields, duplicate IDs, unsupported sources, non-US target market,
missing candidate IDs, empty queries for query-mode steps, and plans over the
documented caps.

- [ ] **Step 4: Reuse the existing full-source executor**

Convert valid steps to the existing executor shape, but retain `candidateId` in
step results and append it as `rawEvidence.derivedFromCandidateId` on every
observation created by validation.

- [ ] **Step 5: Export an enriched transport**

The header schema is `pod-enriched-run/v1`; include the original discovery run ID,
validation plan ID, source statuses, candidate IDs, observation IDs, warnings,
and no credentials.

- [ ] **Step 6: Run validation and full-source regression tests**

Run: `cd "tools/POD all /pod-trend-harvester" && npm test`

Expected: PASS.

### Task 13: Merge validation evidence and apply the balanced gate

**Files:**

- Create: `.codex/skills/pod-keyword-to-idea/scripts/merge-validation-evidence.mjs`
- Create: `.codex/skills/pod-keyword-to-idea/scripts/select-opportunities.mjs`
- Modify: `.codex/skills/pod-keyword-to-idea/scripts/evaluate-gates.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/merge-validation-evidence.test.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/select-opportunities.test.mjs`

**Interfaces:**

- Consumes: Discovery Inbox plus `pod-enriched-run/v1`.
- Produces: `mergeValidationEvidence(candidates, observations)`, `evaluateOpportunityGate(candidate)`, `selectBalancedOpportunities(candidates, config)`.

- [ ] **Step 1: Write failing merge tests**

Evidence attaches only by `derivedFromCandidateId`; lexical similarity alone must
not attach a nurse observation to a run-club candidate.

- [ ] **Step 2: Write failing balanced-selection tests**

```js
test('returns fewer than 20 rather than padding rejected ideas', () => {
  const result = selectBalancedOpportunities(onlySevenQualified, DEFAULT_BALANCE);
  assert.equal(result.selected.length, 7);
  assert.equal(result.deviation.unfilled, 13);
});

test('keeps IP Watchlist outside the selected quota', () => {
  const result = selectBalancedOpportunities([...safeCandidates, riskyCelebrity], DEFAULT_BALANCE);
  assert.equal(result.selected.some((item) => item.candidateId === riskyCelebrity.candidateId), false);
  assert.equal(result.ipWatchlist.length, 1);
});
```

- [ ] **Step 3: Run and verify failures**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/merge-validation-evidence.test.mjs .codex/skills/pod-keyword-to-idea/tests/select-opportunities.test.mjs`

Expected: FAIL.

- [ ] **Step 4: Implement explicit hard gates**

Rising/Durable require two semantic source groups, clear buyer/wearer/product/use
moment, one search/buyer/marketplace group, five possible visual expressions,
printability, provenance, and IP pass. Flash requires one strong US-confirmed
source, expiry, original apparel translation, and IP pass.

- [ ] **Step 5: Implement ranking without metric collapse**

Compare candidates dimension by dimension: cultural velocity, recurrence, buyer
clarity, occasion depth, purchase-intent support, creative depth, differentiation,
mockup feasibility, lifecycle fit, and evidence completeness. Never sum raw views,
rank, comments, listing counts, or ad age.

- [ ] **Step 6: Fill 4/9/7 targets with truthful deviation reporting**

Borrow only from another qualified bucket. Return `{ selected, ipWatchlist,
rejected, needsReview, deviation }`; every input candidate appears exactly once.

- [ ] **Step 7: Run selection and legacy gate tests**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/select-opportunities.test.mjs .codex/skills/pod-keyword-to-idea/tests/evaluate-gates.test.mjs`

Expected: PASS.

## Phase E — Design brief and prompt pack

### Task 14: Prepare evidence packets and validate five agent-authored creative routes

**Files:**

- Create: `.codex/skills/pod-keyword-to-idea/scripts/build-design-brief-input.mjs`
- Create: `.codex/skills/pod-keyword-to-idea/scripts/validate-design-briefs.mjs`
- Create: `.codex/skills/pod-keyword-to-idea/templates/design-opportunity-generation.md`
- Modify: `.codex/skills/pod-keyword-to-idea/SKILL.md`
- Modify: `.codex/skills/pod-keyword-to-idea/scripts/generate-ideas.mjs`
- Modify: `.codex/skills/pod-keyword-to-idea/references/pod-idea-framework.md`
- Create: `.codex/skills/pod-keyword-to-idea/references/design-brief-policy.md`
- Test: `.codex/skills/pod-keyword-to-idea/tests/design-brief-input.test.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/validate-design-briefs.test.mjs`

**Interfaces:**

- Consumes: selected safe candidates, supporting observations, and Codex-authored design opportunity JSON.
- Produces: `buildDesignBriefPackets(candidates, observations)`, `validateDesignOpportunities(opportunities, packets)`.

- [ ] **Step 1: Write failing route-diversity tests**

```js
test('accepts exactly five different mechanisms for each evidence-backed idea', () => {
  const [packet] = buildDesignBriefPackets([qualifiedCandidate], observations);
  const [idea] = validateDesignOpportunities([authoredOpportunity], [packet]);
  assert.deepEqual(idea.routes.map((route) => route.type), [
    'typography-first', 'badge-emblem', 'original-mascot',
    'visual-metaphor', 'personalization-experimental',
  ]);
  assert.equal(new Set(idea.routes.map((route) => route.compositionMechanic)).size, 5);
});
```

- [ ] **Step 2: Add original-first tests**

Given evidence phrase `SOURCE PHRASE`, assert no route hook equals it, contains a
close normalized copy, or asks the image model to reproduce a named character,
brand, celebrity, song lyric, league, team, or marketplace artwork.

- [ ] **Step 3: Run and verify failure**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/design-brief-input.test.mjs .codex/skills/pod-keyword-to-idea/tests/validate-design-briefs.test.mjs`

Expected: FAIL.

- [ ] **Step 4: Build compact evidence packets without generating creative copy in JavaScript**

Each packet contains the selected candidate facets, lifecycle/expiry, supported
evidence statements with observation IDs, raw source phrases kept in a
`doNotCopy` array, caveats, garment constraints, and the five required route
types. It contains no invented trend or buyer fact.

- [ ] **Step 5: Add the Codex generation template and skill instruction**

The template instructs the Codex skill to author an original premise, optional
original hook, and five independent routes from one packet. Each route defines
an independent composition mechanic, hierarchy, typography, original asset
direction, garment placement, print constraints, thumbnail check, and forbidden
copy list. The generated JSON must cite only packet observation IDs.

- [ ] **Step 6: Implement deterministic post-generation validation**

Reject missing/unknown observation IDs, copied or closely normalized source
phrases, repeated composition mechanics, protected names, missing buyer/use
moment, fewer or more than five routes, and route types outside the approved set.

- [ ] **Step 7: Preserve the legacy generator**

Keep `generateIdeas(clusters, options)` for legacy inputs. Do not route legacy
`pod-idea-card/v1` generation through the new agent-authored contract.

- [ ] **Step 8: Run new and legacy generator tests**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/design-brief-input.test.mjs .codex/skills/pod-keyword-to-idea/tests/validate-design-briefs.test.mjs .codex/skills/pod-keyword-to-idea/tests/idea-contract.test.mjs .codex/skills/pod-keyword-to-idea/tests/e2e.test.mjs`

Expected: PASS.

### Task 15: Add canonical prompts, model adapters, and light/dark tokens

**Files:**

- Create: `.codex/skills/pod-keyword-to-idea/scripts/prompt-adapters.mjs`
- Create: `.codex/skills/pod-keyword-to-idea/scripts/light-dark-tokens.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/prompt-adapters.test.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/light-dark-tokens.test.mjs`

**Interfaces:**

- Consumes: CreativeRoute and garment palette constraints.
- Produces: `buildCanonicalPrompt(route)`, `adaptPrompt(canonical, model)`, `buildLightDarkTokens(route, palette)`.

- [ ] **Step 1: Write failing prompt-invariance tests**

```js
test('adapters preserve wording and composition invariants', () => {
  const canonical = buildCanonicalPrompt(route);
  for (const model of ['chatgpt-image', 'ideogram', 'midjourney']) {
    const adapted = adaptPrompt(canonical, model);
    assert.equal(adapted.designText, canonical.designText);
    assert.equal(adapted.compositionId, canonical.compositionId);
    assert.deepEqual(adapted.forbiddenElements, canonical.forbiddenElements);
  }
});
```

- [ ] **Step 2: Write failing light/dark tests**

Assert identical `compositionId`, wording, character, proportions, and hierarchy;
only `inkPrimary`, `inkSecondary`, `accent`, and necessary outline tokens may differ.

- [ ] **Step 3: Run and verify failures**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/prompt-adapters.test.mjs .codex/skills/pod-keyword-to-idea/tests/light-dark-tokens.test.mjs`

Expected: FAIL.

- [ ] **Step 4: Implement one canonical structured prompt**

The canonical object contains subject, exact original design text or `null`,
composition, hierarchy, typography, illustration direction, print method,
transparent-background requirement, garment placement, palette tokens, negative
constraints, and provenance warnings.

- [ ] **Step 5: Implement syntax-only adapters**

ChatGPT Image receives natural-language sections; Ideogram receives explicit text
rendering and layout emphasis; Midjourney receives concise visual tokens and
parameters. Adapters cannot invent new subject matter or protected references.

- [ ] **Step 6: Run focused tests**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/prompt-adapters.test.mjs .codex/skills/pod-keyword-to-idea/tests/light-dark-tokens.test.mjs`

Expected: PASS.

### Task 16: Write reconciled artifacts and optional competitor enrichment

**Files:**

- Modify: `.codex/skills/pod-keyword-to-idea/scripts/write-run-artifacts.mjs`
- Create: `.codex/skills/pod-keyword-to-idea/scripts/attach-competitor-evidence.mjs`
- Modify: `.codex/skills/pod-keyword-to-idea/SKILL.md`
- Modify: `.codex/skills/pod-keyword-to-idea/references/evidence-policy.md`
- Create: `.codex/skills/pod-keyword-to-idea/references/discovery-policy.md`
- Test: `.codex/skills/pod-keyword-to-idea/tests/write-discovery-artifacts.test.mjs`
- Test: `.codex/skills/pod-keyword-to-idea/tests/competitor-enrichment.test.mjs`

**Interfaces:**

- Consumes: selected opportunities, IP Watchlist, rejected/review candidates, optional validated competitor report.
- Produces: `writeDiscoveryArtifacts(input)` and `attachCompetitorEvidence(opportunities, report)`.

- [ ] **Step 1: Write failing artifact reconciliation tests**

Assert the run folder contains exactly:

```text
run-summary.json
raw-observations.jsonl
discovery-inbox.jsonl
ip-watchlist.jsonl
design-opportunities.jsonl
design-briefs.md
prompt-pack.json
rejected-candidates.jsonl
```

Assert `raw candidates = selected + watchlist + rejected + needs review` and every
record ID appears in exactly one terminal bucket.

- [ ] **Step 2: Write failing competitor-boundary tests**

Competitor evidence may add creative family, offer, format, destination, and
longevity notes. Assert it cannot change `qualification`, lifecycle, source-group
count, or introduce spend/targeting/ROAS/revenue/margin/profit fields.

- [ ] **Step 3: Run and verify failures**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/write-discovery-artifacts.test.mjs .codex/skills/pod-keyword-to-idea/tests/competitor-enrichment.test.mjs`

Expected: FAIL.

- [ ] **Step 4: Implement atomic artifact writes**

Reuse the existing `atomicWrite` pattern. `design-briefs.md` shows evidence,
lifecycle/expiry, buyer/wearer/use moment, original premise, five routes, caveats,
and next validation step. `prompt-pack.json` stores canonical plus three adapters
and light/dark tokens.

- [ ] **Step 5: Update the skill workflow**

Document two invocations:

1. discovery NDJSON → Discovery Inbox + IP Watchlist + validation-plan JSON;
2. enriched NDJSON → balanced opportunities + briefs + prompts.

State explicitly that the extension cannot invoke the Codex skill unattended.

- [ ] **Step 6: Run all skill tests**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/*.test.mjs`

Expected: all tests PASS.

## Phase F — End-to-end and live Edge verification

### Task 17: Add a golden two-pass end-to-end run

**Files:**

- Create: `.codex/skills/pod-keyword-to-idea/tests/fixtures/golden-discovery-run.ndjson`
- Create: `.codex/skills/pod-keyword-to-idea/tests/fixtures/golden-enriched-run.ndjson`
- Create: `.codex/skills/pod-keyword-to-idea/tests/discovery-e2e.test.mjs`
- Modify: `tools/POD all /pod-trend-harvester/tests/full-source-e2e.test.js`

**Interfaces:**

- Consumes: all contracts from Tasks 1–16.
- Produces: reproducible proof of discovery → validation plan → enriched run → artifacts.

- [ ] **Step 1: Create golden evidence covering every critical branch**

Include one Flash cultural spike, one Rising aesthetic, one Durable identity/use
moment, one Seasonal candidate, one high-IP event, one social-only signal, one
non-text aesthetic idea, one buyer/wearer mismatch, and one blocked source.

- [ ] **Step 2: Write the failing two-pass test**

The test must assert:

- no seed is required;
- high-IP evidence lands only in IP Watchlist;
- social-only cannot become `research-qualified`;
- fewer than 20 is allowed;
- accepted ideas have exactly five different routes;
- prompt adapters preserve canonical invariants;
- all counts reconcile.

- [ ] **Step 3: Run and fix only contract mismatches**

Run: `node --test .codex/skills/pod-keyword-to-idea/tests/discovery-e2e.test.mjs`

Expected after fixes: PASS. Do not loosen a gate merely to make the fixture pass.

- [ ] **Step 4: Run complete automated verification**

Run extension tests:

```bash
cd "tools/POD all /pod-trend-harvester" && npm test
```

Run skill tests from repo root:

```bash
node --test .codex/skills/pod-keyword-to-idea/tests/*.test.mjs
node --test .codex/skills/pod-competitor-ad-intelligence/tests/*.test.mjs
```

Expected: all PASS.

- [ ] **Step 5: Run repository hygiene checks**

Run: `git diff --check`

Expected: no whitespace errors. Record unrelated pre-existing failures separately;
do not modify unrelated application files.

### Task 18: Verify each provisional source live in Microsoft Edge US

**Files:**

- Modify: `tools/POD all /pod-trend-harvester/FULL-SOURCE-LIVE-VERIFICATION.md`
- Modify: `tools/POD all /pod-trend-harvester/MANUAL-TEST-CHECKLIST.md`
- Modify: `tools/POD all /pod-trend-harvester/README.md`
- Create only if failures exist: `tools/POD all /pod-trend-harvester/DISCOVERY-LIVE-BUG-REPORT.md`

**Interfaces:**

- Consumes: loaded unpacked Edge extension and US VPN/session.
- Produces: page-visible live evidence and a source support matrix.

- [ ] **Step 1: Reload the unpacked extension and verify version/state migration**

Confirm existing seeds, keyword records, observations, and competitor watchlist are
preserved. Confirm the new Discovery tab appears without console errors.

- [ ] **Step 2: Run three capture/reload cycles per discovery source**

Test Google Daily Trends, TikTok hashtag/video, Reddit Popular, X Explore,
Pinterest Trends, and YouTube Trending. For each cycle record visible page term,
captured term, region label/confidence, observation count, warnings, and access
state.

- [ ] **Step 3: Verify failure semantics**

Where practical, verify login-required, blocked/rate-limit, empty recognized
surface, and parser mismatch. Confirm none is displayed as successful `0 trends`.

- [ ] **Step 4: Verify MV3 checkpoint and stop/resume**

Start discovery, allow at least two source checkpoints, reload the service worker,
resume, stop during a bounded source, export partial data, then resume to finish.
Confirm no already-completed source is duplicated.

- [ ] **Step 5: Verify the two-pass file handoff**

Export discovery NDJSON; run the skill to create `pod-validation-plan/v1`; import
it into Edge; execute and export enriched NDJSON; run the skill again; inspect one
Flash, one Rising/Durable, one IP Watchlist record, five routes, and a light/dark
pair.

- [ ] **Step 6: Verify privacy and report truthfulness**

Search exports for cookie, token, account ID, visitor/session identifiers, email,
and full IP. Confirm no social metric is labeled sales, no ad longevity is labeled
profit, and no copied phrase appears in final design text.

- [ ] **Step 7: Classify source support**

Mark a source `supported` only after three successful live cycles plus MV3 restart.
Otherwise keep `provisional` or `unavailable` with the exact failure. Write bugs to
`DISCOVERY-LIVE-BUG-REPORT.md`; do not silently change selectors during the audit.

- [ ] **Step 8: Final review checkpoint; do not commit**

Summarize files changed, automated test counts, live source matrix, known gaps,
and the exact commands needed for the user to rerun verification. Do not stage,
commit, push, deploy, publish listings, or launch ads.
