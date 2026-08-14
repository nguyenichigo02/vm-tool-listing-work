---
name: pod-keyword-to-idea
description: Use when the user provides POD keyword, trend, marketplace, discussion, or social-signal NDJSON and wants evidence-backed product ideas, clustering, risk screening, or a research shortlist.
---

# POD Keyword to Idea

Turn legacy `pod-keyword-signal/v1` JSONL, `pod-run-header/v2` runs, or the
two-pass `pod-discovery-run/v1` → `pod-enriched-run/v1` transport into traceable
US POD apparel opportunities and design briefs.

## Two-pass Discovery workflow

Use the extension's **US Broad Niche Discovery** profile when the goal is to
choose a niche. It is seedless and covers profession/workplace, hobby/outdoor,
pet owner, family/relationship, regional/local, lifestyle/routine, recurring
occasion, and culture/meme-safe signals without anchoring the run on nurse.

1. **Discovery pass:** validate the Edge `pod-discovery-run/v1` NDJSON with the
   discovery contracts, build a raw Discovery Inbox, classify lifecycle, score
   niche candidates, and quarantine named IP. Rank 20–30 niche candidates for
   validation, then write a bounded `pod-validation-plan/v1` JSON for Edge.
2. **Validation pass:** import that plan into the extension, execute only the
   candidate-specific steps, then validate the exported `pod-enriched-run/v1`.
   Attach observations only through `derivedFromCandidateId`.
3. Select no more than 20 qualified opportunities with the balanced 4 Flash / 9
   Rising / 7 Durable-Seasonal target. Underfilled buckets are reported rather
   than padded. IP Watchlist and manual review remain outside the quota.
4. Build evidence packets, author original-first design opportunities with
   exactly five routes, validate the routes and provenance, and write the eight
   reconciled discovery artifacts.

The extension does not invoke this skill unattended. Social attention, cultural
velocity, autocomplete rank, marketplace counts, and competitor ad longevity
retain their source semantics and never become sales/profit claims.

## Required workflow

1. Validate every input with `scripts/validate-input.mjs`. Stop on mixed unknown schemas, invalid observations, or malformed lines.
2. Normalize and classify POD relevance with `scripts/normalize-input.mjs`. Retain every record for audit; exclude `irrelevant` records from clustering.
3. Cluster `relevant` and `review` records with `scripts/cluster-keywords.mjs`. Preserve member IDs, split reasons, and named-IP quarantine.
4. Derive observation-backed dimensions with `scripts/derive-evidence.mjs`. Keep search language, trend direction, discussion, social attention, cultural velocity, purchase intent, competition, and POD fit separate.
5. For discovery/enriched inputs, use `build-discovery-inbox.mjs`, `classify-lifecycle.mjs`, `niche-scorecard.mjs`, `quarantine-ip.mjs`, `merge-validation-evidence.mjs`, and `select-opportunities.mjs`; do not route them through the legacy universal keyword score. Recompute the niche scorecard after validation evidence is merged.
6. Build packets with `build-design-brief-input.mjs`, validate agent-authored JSON with `validate-design-briefs.mjs`, and create canonical/model-adapted prompts with `prompt-adapters.mjs`.
7. Write the eight discovery artifacts with `writeDiscoveryArtifacts` and reconcile every raw candidate into exactly one terminal bucket. Legacy inputs still use the seven-artifact `writeRunArtifacts` path.

Do not crawl sources. Do not invent, repair, or estimate missing metrics. Every
niche-score axis records `observed`, `inferred`, or `missing`; missing metrics
stay at zero until the corresponding evidence is captured. Treat social
attention, ad longevity, marketplace evidence, and purchase intent as different
evidence classes.

Read:

- `references/evidence-policy.md` before interpreting signals.
- `references/pod-relevance-policy.md` before classifying or clustering.
- `references/pod-idea-framework.md` before clustering or creating ideas.
- `references/risk-gates.md` before assigning status.
- `references/discovery-policy.md` before using the two-pass transport.
- `references/design-brief-policy.md` before authoring routes or prompts.

## Output contract

Legacy runs write all seven artifacts under `output/pod-idea-runs/<run-id>/`.
Discovery runs write exactly `run-summary.json`, `raw-observations.jsonl`,
`discovery-inbox.jsonl`, `ip-watchlist.jsonl`, `design-opportunities.jsonl`,
`design-briefs.md`, `prompt-pack.json`, and `rejected-candidates.jsonl`.
Every evidence claim links to observation IDs; label claims as observed fact,
inference, or recommendation.

## Common mistakes

- Treating TikTok views, Reddit votes, or Pinterest saves as buying demand.
- Treating Meta ad longevity as proof of sales.
- Treating Etsy `1,000+` as an exact competition count.
- Combining broad, humor, gift, and personalization intent into one cluster.
- Hiding rejected ideas from the run artifacts.
- Treating `blocked`, `login-required`, `rate-limited`, or `unsupported-region` as empty or successful capture.
