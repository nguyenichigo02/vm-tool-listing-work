# POD trend-to-idea runbook

## 1. Capture

1. Load `tools/POD all /pod-trend-harvester` from `edge://extensions`.
2. Start with small queues and the intended US context.
3. Add one or more seeds, set a bounded query cap, and choose `Preview plan`.
4. Confirm Google, Etsy, Trends, Reddit, TikTok, and X are represented, then choose `Start full-source`.
5. Watch per-source status and checkpoint count. A gated source does not stop the others.
6. Use `Stop` to finish the current query and make the checkpoint exportable. Use `Resume` after a stop, dashboard reload, or MV3 worker restart.

Do not change VPN/session mid-capture without starting a new run context. Record whether geo is explicit, page-derived, IP-derived, or unknown.

## 2. Export

Choose `Export current run` for the checkpointed full-source job. The default
download is one `pod-signal-run-<run-id>.ndjson` containing header plus signals.
The generic Keywords export remains a snapshot export for compatibility.

Use CSV only for review.

## 3. Run the skill

Invoke `$pod-keyword-to-idea` with one or more JSONL paths. The skill validates all lines, deduplicates inputs, clusters business intent, creates distinct creative mechanics, applies gates, and writes:

1. `input-manifest.json`
2. `normalized-keywords.jsonl`
3. `clusters.jsonl`
4. `idea-candidates.jsonl`
5. `idea-rejected.jsonl`
6. `idea-shortlist.md`
7. `run-manifest.json`

## 4. Read the result

Start with `idea-shortlist.md`, then trace each shortlisted idea through `seedKeywordIds` into normalized keywords and provenance URLs. Review `idea-rejected.jsonl`; rejection is retained for audit and learning.

Before production, perform official IP/policy checks and a real buyer/listing test.

## Troubleshooting

| Symptom | Action |
|---|---|
| Parser returns no rows | Check Health, page login/gating, selector drift, and the Edge checklist |
| Etsy shows `1,000+` | Treat as lower bound; do not restore exact-score thresholds |
| Geo missing | Keep `null`/warning; rerun with explicit US selector if the source supports it |
| Worker restarted | Reopen dashboard; the persisted `running`/`stopped` job exposes Resume at the next query checkpoint |
| Reddit blocked | Keep `blocked`; continue other sources and retry only by an explicit later Resume/new run |
| X login required | Sign in manually if desired, then explicitly Resume; never retry-loop the gate |
| TikTok discovery caveat | Treat the current Creative Center page as trend discovery, not a keyword-search result |
| JSONL line corrupt | Validator reports file and line; fix/export again, never skip silently |
| Unknown schema | Run an explicit migration; do not rename fields by guesswork |
| Social trend dominates | Keep it as hypothesis until marketplace/buyer evidence exists |

## Verification

Automated:

```bash
cd 'tools/POD all /pod-trend-harvester'
npm test

cd '/Users/tuyen.tq/Documents/freelancer/vietminhglobal/app'
node --test .codex/skills/pod-keyword-to-idea/tests/*.test.mjs
```

Real-page verification follows `tools/POD all /pod-trend-harvester/MANUAL-TEST-CHECKLIST.md`; results belong in `FULL-SOURCE-LIVE-VERIFICATION.md`.

For source expansion and competitor research:

- Use `tools/POD all /pod-trend-harvester/SOURCE-REGION-MATRIX.md` before declaring a social source real-page verified.
- Use `tools/POD all /pod-trend-harvester/COMPETITOR-MANUAL-TEST.md` for competitor website/ad evidence.
- Instagram remains disabled until its feasibility gate passes.
- Competitor reports must separate observed facts, derived changes, and inferences. Public ad libraries do not expose spend, targeting, ROAS, revenue, margin, or profit.
