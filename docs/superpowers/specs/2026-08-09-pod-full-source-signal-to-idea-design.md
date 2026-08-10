# POD US Trend Discovery to Design Brief — Unified Design

**Date:** 2026-08-09

**Status:** Approved by user

**Target:** Microsoft Edge, United States research market, POD apparel

**Components:** `POD Trend Harvester` extension, `pod-keyword-to-idea` skill,
and the existing `pod-competitor-ad-intelligence` skill

## 1. Purpose

Build a repeatable workflow that discovers what people in the United States are
currently discussing, searching for, watching, and saving, then translates the
best safe signals into actionable apparel design briefs.

The product decision is already fixed: POD clothing. The system does not ask the
user to choose a product category or force every discovery query to start from a
niche such as `nurse`. Its job is to find original design opportunities.

Each normal run targets up to 20 balanced ideas. Every accepted idea contains
five genuinely different creative routes, one canonical prompt, model-specific
prompt adapters, and future-ready light/dark color tokens.

The system produces research hypotheses and design briefs. It does not claim an
idea is profitable or commercially validated before real traffic and order data
exist.

## 2. Locked product decisions

- Discovery is hybrid: automatic US-wide scanning plus optional user filters.
- A normal run returns at most 20 ideas and never fills the quota with weak ideas.
- Default mix is 4 Flash, 9 Rising, and 7 Durable/Seasonal ideas.
- IP-sensitive candidates are isolated in a separate IP Watchlist and do not
  count toward the 20 main ideas.
- All generated wording is original-first. Viral phrases remain evidence only.
- The default automated scan is daily at approximately 20:00 Vietnam time.
- A `Scan now` action runs the same workflow manually.
- The output is a design brief and prompt pack, not final artwork.
- Every idea has five creative routes:
  1. typography-first;
  2. badge/emblem;
  3. original mascot/character;
  4. symbolic visual metaphor;
  5. personalization or experimental composition.
- Prompts use one canonical specification with adapters for ChatGPT Image,
  Ideogram, and Midjourney.
- Light and dark variants share the same composition and use paired color tokens.
- Flash ideas may pass with one strong current source but are experimental and
  expire quickly. Rising and Durable ideas require at least two independent
  source groups.

## 3. Scope

### Included

- Source-wide discovery without a seed.
- Optional filters for niche, profession, pet, sport, hobby, occasion, aesthetic,
  or holiday.
- Google Trends/Daily Trends, TikTok Creative Center, Reddit, X, Pinterest
  Trends, YouTube, Etsy, and Google autocomplete.
- Evidence-preserving normalization, lifecycle classification, IP quarantine,
  multi-source validation, design translation, and prompt generation.
- Existing append-only observations, checkpoint recovery, source health, access
  states, and one-file export.
- Optional competitor website/ad enrichment after candidates exist.
- Existing Facebook-group reports as a policy and practitioner-knowledge layer.

### Excluded from the first implementation

- Automatic generation of final artwork.
- Listing publication, ad launch, or store mutation.
- CAPTCHA bypass, login bypass, private API use, or anti-bot evasion.
- Treating Facebook-group advice as live market demand.
- Treating competitor ads as proof of profit.
- Automatic legal approval. IP screening is preliminary and important cases still
  require human or legal review.
- Instagram discovery until a public surface passes the stability gate.

## 4. Core principles learned from the POD evidence

### 4.1. Translate culture into a buying situation

Every design opportunity is modeled as:

> Audience × Buyer × Occasion × Emotion × Style × Product

The buyer and wearer are separate fields. A trend without a plausible buyer,
wearer, occasion/use moment, or apparel expression remains a cultural signal and
does not become a design brief.

### 4.2. Preserve source semantics

- Autocomplete rank is search language, not volume.
- Google Trends values are relative within a query, geography, and time window.
- Reddit activity is discussion and community language, not purchase demand.
- TikTok activity is attention and content velocity, not purchase demand.
- X is cultural velocity and timing, not product safety.
- Pinterest is visual/aesthetic direction, not sales.
- YouTube views are creator/video attention, not purchase intent.
- Etsy `1,000+` is a lower bound, not an exact competition count.
- Etsy SERP review counts may describe shop maturity rather than product proof.
- Ad longevity is a research signal, not proof of revenue or profit.

No universal score may add incomparable public metrics together as if they share
one meaning.

### 4.3. Observed before derived

Every derived claim references observation IDs, URLs, and capture times. Missing
data is `null`, not `0`. Velocity or delta requires comparable captures over time.

### 4.4. Original-first and IP-first

- Never output a copied meme, social caption, listing phrase, song lyric, sports
  slogan, character, celebrity reference, or close paraphrase as the design text.
- Save the source phrase only as evidence.
- Generate a new emotional premise, joke mechanic, or visual metaphor.
- Quarantine obvious brand, entertainment, music, sports, celebrity, political,
  and slogan risk before design generation.
- A clean automated search is not a legal guarantee.

### 4.5. Qualification is not commercial validation

`research-qualified` means the evidence is sufficient to spend design/test effort.
`validated` is reserved for real impressions, clicks, add-to-cart, purchases,
contribution, refund, and fulfillment evidence.

## 5. System architecture

```text
Daily schedule / Scan now / Optional filters
                    |
                    v
          Source-wide Discovery Engine
                    |
                    v
       Append-only Raw Observations
                    |
                    v
     Normalize + deduplicate + cluster themes
                    |
                    v
             Discovery Inbox
                    |
          +---------+---------+
          |                   |
          v                   v
   IP Watchlist        Candidate Lifecycle
   (quarantined)       Flash/Rising/Durable
                              |
                              v
                      Validation Planner
                 Search + market + buyer evidence
                              |
                              v
                         Balanced Gate
                              |
                              v
                  Up to 20 POD Opportunities
                              |
                              v
                POD Translation + 5 Routes
                              |
                              v
           Design Brief + Prompt Adapter Pack
```

### Extension responsibilities

- Run discovery and validation capture programs in Edge.
- Preserve source semantics, access state, geo, raw labels, URLs, and timestamps.
- Store append-only observations and source/run checkpoints.
- Detect `blocked`, `login-required`, `rate-limited`, `unsupported-region`,
  `empty`, and `parser-error` separately.
- Export one versioned run file without credentials, cookies, account IDs, or
  full IP addresses.
- Capture competitor pages only when the user has supplied competitor websites.

### Skill responsibilities

- Validate legacy and current export formats.
- Normalize and deduplicate observations without losing provenance.
- Create Discovery Inbox candidates and lifecycle decisions.
- Quarantine IP-sensitive candidates before phrase generation.
- Plan bounded validation queries from candidates, rather than from one global
  seed.
- Convert evidence into explicit audience, buyer, wearer, occasion, emotion,
  style, and apparel hypotheses.
- Apply balanced gates and choose up to 20 ideas.
- Generate five creative routes and prompt packs.
- Write reconciled artifacts whose counts trace back to input records.

### Extension-to-skill orchestration boundary

A Manifest V3 extension cannot invoke a local Codex skill as an API. The first
implementation therefore uses an explicit, resumable file handoff:

1. Edge runs daily discovery or `Scan now` and exports a discovery NDJSON file.
2. The manually invoked skill consumes that file and writes a bounded validation
   plan JSON file.
3. Edge imports and executes that validation plan, then exports the enriched run.
4. The skill consumes the enriched run and writes the final design artifacts.

The skill may guide the user through these handoffs, but it cannot claim the AI
brief runs unattended. Fully unattended AI generation requires a separately
approved local native host or authenticated service and is deferred.

## 6. Two separate planners

### 6.1. Discovery planner

Discovery does not require a seed. It opens only source surfaces that expose
current or rising material for the United States.

Optional filters influence ranking and follow-up validation, but do not erase
unfiltered discovery records.

Examples of filter groups:

- profession or identity;
- pet or animal;
- sport, activity, or hobby;
- holiday, season, milestone, or occasion;
- aesthetic or visual style;
- exclude terms and sensitivity preferences.

### 6.2. Validation planner

The existing seed-based planner becomes a validation tool. For each candidate,
it creates bounded, source-appropriate queries such as:

- the cultural phrase or canonical theme;
- apparel-qualified phrase;
- gift/buyer phrase;
- audience or occasion phrase;
- original wording concept, only after IP isolation.

Validation queries are candidate-specific and cannot cause unrelated candidates
to be merged into one niche.

## 7. Practical source roles

| Source | Discovery role | Validation role | Required caveat |
| --- | --- | --- | --- |
| Google Trends/Daily Trends | Current/rising search topics and seasonality | Compare candidate direction and prior-year pattern | Values are relative |
| TikTok Creative Center | Hashtags, videos, content velocity | Confirm a candidate appears in relevant content | Discovery page is not keyword search |
| Reddit | Community topics, language, pain, jokes | Read recurrence and discussion depth | Upvotes/comments are not sales |
| X Explore/Search | Fast cultural spikes, names, events, phrases | Confirm timing and recurrence | High IP and short-life risk |
| Pinterest Trends | Visual aesthetics, colors, motifs, seasonal planning | Validate style fit and related visual terms | Saves/trend points are not sales |
| YouTube | Creator/video topics, titles, Shorts momentum | Confirm recurring language and content age | Views are not product demand |
| Etsy autocomplete/SERP | None until a candidate exists | Buyer, gift, product, pricing and competition evidence | Counts/reviews require caveats |
| Google autocomplete | None until a candidate exists | Language expansion and search-language support | Rank is not volume |

Facebook-group exports do not enter current-trend scoring. They supply policy,
failure modes, buyer logic, operational heuristics, and practitioner vocabulary.

Independent source groups are semantic, not URL counts:

- `search-trend`: Google Trends/Daily Trends;
- `community`: Reddit;
- `social-video`: TikTok;
- `cultural-velocity`: X;
- `visual-aesthetic`: Pinterest;
- `creator-video`: YouTube;
- `marketplace`: Etsy;
- `search-language`: Google autocomplete.

Multiple captures, queries, or URLs from the same group still count as one source
group. Google Trends and Google autocomplete remain separate because one measures
relative trend direction while the other preserves query language.

## 8. Data contracts

### 8.1. Source result envelope

```ts
type SourceRunResult = {
  source: string;
  mode: 'discovery' | 'validation' | 'competitor';
  status: 'success' | 'partial' | 'empty' | 'blocked' | 'login-required'
    | 'rate-limited' | 'unsupported-region' | 'parser-error';
  query: string | null;
  sourceUrl: string;
  capturedAt: string;
  geo: 'US' | null;
  geoConfidence: 'explicit' | 'page' | 'ip-derived' | 'unknown';
  observationIds: string[];
  warnings: string[];
};
```

`empty` is valid only when the recognized result surface loaded and visibly had
no results. A challenge or broken parser never becomes a successful zero.

### 8.2. Discovery candidate

```ts
type DiscoveryCandidate = {
  schemaVersion: 'pod-discovery-candidate/v1';
  candidateId: string;
  theme: string;
  aliases: string[];
  rawPhrases: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  sourceGroups: string[];
  observationIds: string[];
  usConfidence: 'high' | 'medium' | 'low';
  lifecycle: 'flash' | 'rising' | 'durable' | 'seasonal' | 'unknown';
  expiresAt: string | null;
  velocityState: 'supported' | 'weak' | 'missing' | 'not-comparable';
  facets: {
    audience: string | null;
    buyer: string | null;
    wearer: string | null;
    occasion: string | null;
    emotion: string | null;
    style: string | null;
    product: string | null;
  };
  podTranslation: {
    state: 'ready' | 'review' | 'not-ready';
    reasons: string[];
  };
  ipDecision: {
    state: 'clear-for-ideation' | 'watchlist' | 'blocked' | 'review';
    reasons: string[];
  };
  warnings: string[];
};
```

Candidates are clustered by cultural theme and buying intent, not merely lexical
similarity. Unknown facets do not create one global catch-all cluster.

### 8.3. Design opportunity

```ts
type DesignOpportunity = {
  schemaVersion: 'pod-design-opportunity/v1';
  ideaId: string;
  candidateIds: string[];
  lifecycle: 'flash' | 'rising' | 'durable' | 'seasonal';
  expiresAt: string | null;
  audience: string;
  buyer: string;
  wearer: string;
  occasion: string | null;
  emotion: string;
  style: string;
  garmentTypes: string[];
  originalPremise: string;
  originalHook: string | null;
  evidenceSummary: {
    sourceGroups: string[];
    observationIds: string[];
    caveats: string[];
  };
  qualification: 'flash-experimental' | 'research-qualified';
  qualificationReasons: string[];
  routes: CreativeRoute[];
  lightDarkTokens: LightDarkTokenPair;
  warnings: string[];
};
```

### 8.4. Creative route and prompt pack

Each `CreativeRoute` contains:

- route type and design mechanism;
- composition and hierarchy;
- typography direction;
- original illustration/asset direction;
- print constraints and minimum detail size;
- garment placement and thumbnail-readability instructions;
- negative constraints, including what must not be copied;
- canonical prompt;
- ChatGPT Image adapter;
- Ideogram adapter;
- Midjourney adapter.

Adapters may change syntax but cannot change the core composition, wording,
artwork ownership constraints, or light/dark pairing contract.

## 9. Candidate lifecycle

### Flash

- Typical useful window: 24–72 hours.
- May pass with one strong, current, US-confirmed source.
- Must be marked `flash-experimental`.
- Must have a short `expiresAt` and cannot silently become Durable.
- IP-sensitive events, celebrities, teams, films, music, or slogans remain in the
  IP Watchlist even if culturally dominant.

### Rising

- Typical useful window: 7–30 days.
- Requires at least two independent source groups.
- Must include evidence of recurrence or comparable movement, not only one large
  metric snapshot.
- Must have a plausible buyer/use moment and an original apparel expression.

### Durable

- Typical useful window: 30–90+ days.
- Requires two independent source groups and buyer/search/marketplace support.
- Prioritizes identity, profession, hobby, pet, relationship, milestone, or
  repeatable emotional situations.

### Seasonal

- Uses an explicit event date, production lead time, and shipping cutoff.
- Compares current behavior with the same period in prior years where available.
- Seasonal lead time is operational planning, not a ranking guarantee.

## 10. Balanced gate and selection

Selection is a gate followed by ranking. A high aggregate score cannot hide a
hard failure.

### Hard stops

- IP state is `blocked` or `watchlist`.
- Copied or closely paraphrased source wording.
- No plausible POD/apparel translation.
- Buyer and wearer remain unclear for Rising/Durable.
- Prohibited, deceptive, medical, discriminatory, or unsafe claim.
- Evidence provenance is missing.

### Rising/Durable qualification

All must pass:

- relevant US evidence;
- at least two independent source groups;
- clear audience, buyer, wearer, product, and use moment;
- at least one search, buyer, or marketplace evidence group;
- original premise with at least five possible visual expressions;
- printable and thumbnail-readable apparel direction;
- preliminary IP gate passes.

### Flash qualification

All must pass:

- one strong, current, US-confirmed source;
- explicit experimental label and expiry;
- original premise and printable apparel translation;
- preliminary IP gate passes.

A strong Flash source must show a recognized result surface, a capture time,
high or medium US confidence, visible current evidence, and no promoted-content or
access-state warning. A large number without those properties is not strong.

### Ranking dimensions

Dimensions remain separate in the report:

- cultural velocity;
- recurrence/trend support;
- buyer clarity;
- occasion/use-moment depth;
- purchase-intent support;
- creative depth;
- differentiation potential;
- garment and mockup feasibility;
- lifecycle fit;
- evidence completeness.

The selector first fills the target balance of 4 Flash, 9 Rising, and 7
Durable/Seasonal. If a bucket lacks qualified ideas, it may borrow from another
qualified bucket but must report the deviation. It never promotes rejected ideas
to reach 20.

## 11. Original design translation

The source phrase is never the final design phrase by default. Translation uses:

```text
Observed cultural meaning
  -> audience recognition cue
  -> buyer/use moment
  -> emotional payoff
  -> original wording or non-text metaphor
  -> five distinct visual mechanisms
```

Every generated route must pass five practical checks:

1. Understandable within seconds at thumbnail size.
2. Recognizable to the audience or gift buyer.
3. Printable without fragile detail or unsupported effects.
4. Appropriate to garment placement and likely blank colors.
5. Original-first and safe enough to proceed to formal clearance.

The system must not force text onto an idea that is stronger as illustration,
pattern, personalization, or visual identity.

## 12. Light/dark pair contract

Each idea has one canonical layout and semantic color tokens:

```ts
type LightDarkTokenPair = {
  compositionId: string;
  invariantElements: string[];
  lightGarment: {
    garmentBase: string[];
    inkPrimary: string;
    inkSecondary: string;
    accent: string;
    outline: string | null;
  };
  darkGarment: {
    garmentBase: string[];
    inkPrimary: string;
    inkSecondary: string;
    accent: string;
    outline: string | null;
  };
};
```

The dark version is not a separately invented design. Layout, wording, character,
proportions, and hierarchy remain invariant. Only declared color tokens and
necessary contrast treatment change.

## 13. Competitor enrichment boundary

The user supplies only competitor website URLs. The existing competitor workflow
may derive public brand/domain/social identity candidates and then collect
traceable public website/ad evidence.

Competitor evidence may enrich:

- recurring creative family;
- message/offer angle;
- format and destination pattern;
- product, price, bundle, shipping, popup, or guarantee changes;
- observed ad longevity;
- landing-page organization.

It may not assert or estimate spend, targeting, bid, ROAS, revenue, margin, or
profit. It may not copy competitor artwork or protected copy. Competitor evidence
cannot independently qualify a trend; it is a commercial-pattern layer applied
after discovery or during manual review.

## 14. Scheduling, pacing, and recovery

- Daily automation targets approximately 20:00 Asia/Ho_Chi_Minh.
- `Scan now` uses the same source contracts and gates.
- Only one discovery job runs at a time.
- Sources run sequentially with source-specific human-safe pacing.
- A checkpoint is persisted after every source and bounded query step.
- MV3 worker interruption resumes from the checkpoint.
- Edge being closed is not represented as continued execution.
- Login challenge, CAPTCHA, or repeated rate limit moves the source to
  `needs_attention`; it does not create a retry loop.
- One source failure does not stop the remaining queue.

Automated recurring execution remains dependent on Edge and extension lifecycle
constraints. The UI must state whether a missed daily run was caught up later.

## 15. Output artifacts

One run folder contains:

1. `run-summary.json` — configuration, source status, counts, warnings.
2. `raw-observations.jsonl` — append-only canonical evidence.
3. `discovery-inbox.jsonl` — normalized candidates and lifecycle decisions.
4. `ip-watchlist.jsonl` — isolated risk candidates and reasons.
5. `design-opportunities.jsonl` — up to 20 accepted idea records.
6. `design-briefs.md` — human-readable briefs and five routes per idea.
7. `prompt-pack.json` — canonical prompts, adapters, and light/dark tokens.
8. `rejected-candidates.jsonl` — rejected/review candidates and gate reasons.

The human report must reconcile every count:

```text
raw candidates
= accepted design opportunities
+ IP watchlist
+ rejected
+ needs review
```

The extension may continue exporting a single NDJSON transport file. The skill
expands it into the run folder.

## 16. User experience

The primary UI has four simple actions:

- `Daily discovery`: enable/disable and show next eligible time.
- `Scan now`: start a source-wide run.
- `Optional filters`: narrow ranking without changing raw capture.
- `Review results`: open the 20 ideas, IP Watchlist, failures, and source health.

Progress separates:

- discovering sources;
- normalizing candidates;
- validating candidates;
- ready for skill analysis;
- completed with warnings;
- needs attention.

The UI never reports `0 trends` when a source was blocked or the parser failed.

## 17. Migration and reuse

- Keep the current observation store, source registry, access-state model,
  checkpoint runner, and export provenance.
- Keep the current seed query planner as validation planner v1.
- Add a separate discovery planner rather than making seeds optional inside the
  existing planner.
- Keep current social adapters as provisional adapters. A source becomes
  `supported` only after repeated live Edge US verification.
- Do not use the legacy `computeDemand`, `computeProof`, `computeOpportunity`, or
  `labelFor` outputs to select design opportunities.
- Keep legacy keyword signal inputs accepted by the skill.
- Extend rather than overload current idea-card schemas so older run artifacts
  remain readable.
- Keep competitor intelligence in its own skill and data contracts.

## 18. Verification strategy

### Unit and fixture verification

- Discovery plan is deterministic for the same date, market, and configuration.
- Discovery does not require a seed.
- Optional filters do not remove raw observations.
- Source semantics and warning labels survive normalization.
- Candidate clustering separates different buyer/product/occasion intents.
- IP risk is isolated before cluster-level propagation.
- Flash expiry and Rising/Durable source gates are enforced.
- Selection returns fewer than 20 when quality is insufficient.
- Five routes are structurally and semantically different.
- Prompt adapters preserve the canonical design contract.
- Light/dark pairs preserve composition and change only allowed tokens.
- Artifact counts reconcile exactly.

### Live Edge US verification

For each claimed supported source:

- run at least three reload/capture cycles;
- verify US region on the page or record lower geo confidence;
- verify normal, empty, blocked/login, and parser-change behavior where practical;
- verify captured terms against the visible page;
- restart the MV3 worker and confirm checkpoint recovery;
- confirm no credentials, cookies, account IDs, or full IP are exported.

Pinterest, YouTube, and X remain provisional until this gate passes. TikTok must
retain the warning that its trend discovery page is not query-filtered.

### Golden-run evaluation

Maintain golden fixtures covering:

- one fast cultural spike;
- one rising aesthetic;
- one durable identity/occasion idea;
- one seasonal idea;
- one high-IP meme/event;
- one social-only signal;
- one aesthetic-led non-text opportunity;
- one buyer/wearer mismatch;
- one incomplete run with source failures.

## 19. Success criteria

The design is successful when:

- a run can discover useful US candidates without any seed;
- results are not dominated by the last manually entered niche;
- every main idea has clear buyer, wearer, use moment, apparel fit, provenance,
  lifecycle, original premise, five routes, prompt adapters, and light/dark tokens;
- IP-sensitive candidates are isolated from the main 20;
- social popularity is never mislabeled as purchase demand;
- competitor longevity is never mislabeled as profit;
- source failures are visible and recoverable;
- reports reconcile all records and do not fabricate missing evidence.

## 20. Deferred improvements

- Automated final image generation and side-by-side light/dark rendering.
- Automated trademark/service lookup integrations.
- Instagram once a stable public surface exists.
- Commercial feedback loop from listing, traffic, conversion, contribution, and
  refund data.
- Learned ranking weights based on the user's real winners and failures.
- Expansion of proven cells such as profession × occasion, pet × activity, or
  relationship × milestone only after commercial evidence exists.
