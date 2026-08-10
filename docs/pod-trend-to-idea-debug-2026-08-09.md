# POD trend-to-idea debug report — 2026-08-09

## Scope

Read-only diagnosis of the Edge extension → JSONL export → `pod-keyword-to-idea` handoff. No source-code fix was applied in this investigation.

Environment: Microsoft Edge, `POD Trend Harvester` `0.1.0`, seed `nurse`, Google autocomplete capture.

## Reproduction and evidence

1. Fresh Keywords tab showed `Chưa có dữ liệu`.
2. Added seed `nurse` and ran Google autocomplete.
3. Edge reported `Xong: 32/32, mới: 314`.
4. Keywords then rendered hundreds of rows, so capture and storage are working.
5. Export produced two pending Edge downloads. The files stayed as `.crdownload` until each `Save` action was confirmed in `edge://downloads-hub/`.
6. After saving, the canonical files were:
   - `pod-keyword-signals-2026-08-09.jsonl`
   - `pod-keyword-signals-2026-08-09-run-manifest.json`
7. Validator accepted the JSONL: 314 records, schema `pod-keyword-signal/v1`.
8. The skill run completed: 13 clusters, 27 ideas, 0 shortlisted, 27 rejected.
9. The extension suite passed 112/112 tests. The skill suite passed 18/18 tests.

## Findings

### P1 — Export appears stuck until Edge saves both files (UX / runbook gap)

`app/app.js` calls `downloadBlob()` twice in one click. Edge treats this as multiple automatic downloads and places both files in a pending `What do you want to do with ...?` state. Until `Save` is clicked for each file, the Downloads folder only shows temporary `.crdownload` files.

This is not data loss: the JSONL content was complete while temporary, and the manifest count matched 314. However, the current runbook only says “Keep both downloaded files” and does not tell the user to open the Edge Downloads panel and confirm both saves. This can look like export failed.

Evidence: `docs/pod-trend-to-idea-runbook.md` §2; `tools/POD all /pod-trend-harvester/app/app.js` export handler and `downloadBlob()`.

### P1 — Legacy source alias is exported as a second source

Every Google-only record had:

```json
"provenance": [{"source": "google-autocomplete"}],
"sourceSummary": {
  "sourceCount": 2,
  "sources": ["google-autocomplete", "googleAuto"]
}
```

The manifest correctly counted only `google-autocomplete` (319 provenance observations). `googleAuto` is an internal legacy storage key, not an independent evidence source. `lib/export.js` adds `record.sources` keys into `sourceSummary.sources`, which leaks this alias into the canonical contract.

Impact:

- source diversity is overstated;
- clusters and idea cards retain the alias as a source type;
- later ranking or single-source policies can misread one Google source as two.

This was not caught by the current export tests because they test round-tripping and schema validity, not canonical source identity.

### P1 — Broad seed creates a contaminated 256-keyword cluster

The `nurse` Google capture produced unrelated suggestions such as jobs, salaries, hotlines, TV/game/fandom terms, shoes, nursery queries and other non-POD language. The clusterer placed 256 terms in one `nurse`/general-intent cluster because its signature only distinguishes a small set of facets; most terms have no recognized product/occasion facet.

The same cluster also contains IP-risk terms such as `nurse barbie` and `nurse joy pokemon`. Cluster review flags are the union of member flags, so a single risky member can make every generated idea from the broad cluster inherit the IP gate.

Impact:

- unrelated search suggestions are treated as one business intent;
- safe nurse ideas can be contaminated by an IP-risk member;
- the result does not satisfy the plan’s requirement that broad keywords must not swallow distinct long-tail intents.

Evidence: `output/pod-idea-runs/20260809-edge-google-debug/clusters.jsonl`; `tools/POD all /pod-trend-harvester/lib/normalize.js`; `.codex/skills/pod-keyword-to-idea/scripts/cluster-keywords.mjs`.

### P2 — No explicit POD-relevance gate before idea generation

The plan defines business-semantic clustering and risk gates, but does not define a pre-cluster relevance classifier for generic autocomplete output. A broad seed therefore produces a large amount of valid-but-irrelevant Google language, which is then rejected late or contaminates clusters.

This is an architecture/spec gap rather than a validator failure. Safer input is a product-shaped seed such as `nurse shirt`, but the pipeline should also make the broad-seed limitation explicit.

### P2 — Google-only capture correctly produces zero shortlist

This is expected behavior, not a bug. The live run had only `google-autocomplete` evidence, no Etsy marketplace evidence, and no independent purchase-intent evidence. The risk gate correctly rejected all 27 ideas with `No purchase-intent or marketplace evidence`.

The Edge UI also showed `Chưa có tab Etsy`, and the Etsy capture button was disabled. The plan’s E2E/manual checkpoints require Etsy, Trends, TikTok and Meta evidence before treating the pipeline as a meaningful idea run; those checkpoints were not completed in this live test.

### P2 — Plan tracking is stale

The implementation and test suites exist, but the implementation plan still shows its task checkboxes as unchecked. This makes it impossible to tell from the plan whether Phase A–C acceptance criteria have actually been verified. The live Edge checkpoint in Task 16 is still incomplete: only Google was captured; Etsy/Trends/TikTok/Meta and the 10-card reverse trace were not verified in this run.

## Correct behavior confirmed

- Empty Keywords before any seed capture is expected.
- Raw Facebook crawl/knowledge files are not valid inputs for this skill and must be rejected rather than guessed into canonical signals.
- Google autocomplete alone must not become `research-qualified`.
- The seven skill artifacts were written successfully for the debug run.

## Debug run artifacts

`output/pod-idea-runs/20260809-edge-google-debug/`

Summary: 314 normalized records, 13 clusters, 27 generated ideas, 0 shortlisted, 0 hypothesis-only, 27 rejected.

## Fix priority (not implemented)

1. Canonicalize `sourceSummary.sources` from provenance source types only; keep legacy aliases inside platform-specific payloads.
2. Split or isolate IP-risk and distinct buyer/product intents before cluster-level flag propagation.
3. Add an explicit POD-relevance policy/gate for broad autocomplete captures.
4. Make export a single downloadable bundle or document the two Edge Save confirmations in the runbook/UI.
5. Update plan checkboxes and record the completed Edge checkpoint evidence.

## Follow-up implementation verification — extension 0.2.0

The earlier findings above describe the 0.1.0 diagnostic run. The approved
full-source implementation was subsequently applied and tested without a commit.

### Resolved in the current implementation

- Export now uses one run-scoped NDJSON download rather than a JSONL plus a
  separate manifest download.
- Canonical source identity comes from v2 evidence observations; the live export
  did not contain the legacy `googleAuto` source alias.
- Broad seeds are expanded with POD qualifiers and pass through an explicit POD
  relevance policy before clustering and idea generation.
- IP-risk terms are quarantined instead of contaminating otherwise safe clusters.
- Full-source state is checkpointed per query with Stop and Resume controls.

### Bugs found and fixed during live Edge verification

1. A missing Etsy tab was reported as `login-required`. The executor now reports
   `failed` with `NEED_ETSY_TAB`, because absence of a tab is not evidence that
   Etsy requires login.
2. Etsy marketplace counted both the passive page capture and the explicit query
   capture in the active run. The executor now attaches only the explicit query
   observation ID to the run export. A clean Edge run showed exactly one Etsy
   marketplace observation for one marketplace query.
3. Stop could be overwritten by a query finishing at the same time. The executor
   now re-checks persisted stop state before saving the step result.

### Live result

- Microsoft Edge 151.0.4129.72, extension 0.2.0.
- Seven-query run completed: Google autocomplete 30 observations, Etsy
  autocomplete 33, Etsy marketplace 1.
- Completed export contained one header, 54 keyword records and 64 unique
  observations with no duplicate observation IDs.
- A second run stopped at checkpoint 5/7, survived a full extension/MV3 worker
  reload, resumed at the next query, and completed at 7/7.
- No extension `Errors` action was present on the Edge extension card after the
  clean run.

### Still open / not proven

- The current browser session visibly resolved Etsy as Vietnam; this is not proof
  of US-region output.
- Google Trends, Reddit, TikTok and X were not run live in this verification.
- Three consecutive reloads, partial-run file content and ten idea-card reverse
  traces remain manual acceptance items.

Detailed evidence is recorded in
`tools/POD all /pod-trend-harvester/FULL-SOURCE-LIVE-VERIFICATION.md`.

## Full-source follow-up — 17-query Edge run

The complete plan ran to checkpoint 17/17. Source outcomes were:

- Google autocomplete: success, 30 observations.
- Etsy autocomplete: success, 33 observations.
- Etsy marketplace: success, 2 observations.
- Google Trends: success, 43 observations.
- Reddit: empty, 0 observations.
- TikTok: success, 16 discovery-only observations.
- X: parser-error, 0 observations.

Google Trends initially looked stalled, but source inspection and completion
timing confirmed expected quota-safe behavior: each query waits 60 seconds
between the timeline and rising-query widgets. It completed successfully and is
not logged as a bug.

### Open live issue — X search parser

Both X keyword queries reached a terminal `parser-error` with no evidence. The
failure did not abort the run or erase other sources, so failure isolation works;
however, X cultural-velocity evidence is unavailable until its current live
surface is inspected and the parser/gate is updated. This was reported only and
was not fixed in this pass.

### Expected low-evidence outcomes

- Reddit's three queries reached recognized empty surfaces. The extension kept
  the source status as empty and the skill did not invent discussion depth.
- TikTok returned current discovery-page signals but warned that the page was
  not query-filtered. The skill correctly did not use those unrelated records as
  social evidence for nurse clusters.

### Full export and skill result

The completed run exported one NDJSON file with one header, 97 keyword records,
124 unique observations and no duplicate observation IDs:

`/Users/tuyen.tq/Downloads/pod-signal-run-podrun-1786253964893-49dd28.ndjson`

The correct relevance-first skill workflow wrote seven artifacts to:

`output/pod-idea-runs/20260809-edge-full-source-classified/`

Result: 44 relevant, 31 review, 22 irrelevant keywords; 10 clusters; 23 ideas;
0 research-qualified, 2 hypothesis-only, and 21 rejected. Ten idea cards were
reverse-traced across 178 evidence references with no missing observation ID,
source URL, or capture timestamp.
