---
name: pod-idea-to-design
description: Use when a POD niche, phrase, concept, design opportunity, brief, or reference image must be freshly researched and verified before refining original product ideas and generating final transparent apparel artwork, including deciding between one universal design and matched light/dark garment variants.
---

# POD Idea to Design

Turn one validated or exploratory POD idea into a research-backed concept and
actual print artwork. Keep commercial evidence, creative judgment, and final
visual QA separate.

## Inputs

Accept any of:

- a plain-language niche or visual idea;
- one record from `design-opportunities.jsonl` or `discovery-inbox.jsonl`;
- an existing design brief or prompt pack;
- a reference image plus instructions.

If the input is raw keyword/trend NDJSON, **REQUIRED SUB-SKILL:** use
`pod-keyword-to-idea` first. If a reference image is supplied, inspect it before
researching and treat it as direction, never as artwork to copy.

Default to US English apparel, one selected concept, and a front print when the
user does not specify market, product, quantity, or placement. Preserve explicit
user constraints. Do not ask for confirmation when these defaults are safe.

## Required workflow

### 1. Normalize the idea

Record the raw idea, audience, buyer, wearer, use moment, product, placement,
exact copy, personalization, visual motif, target market, and prior evidence.
Mark every missing field as `unknown`; do not silently invent user facts.

### 2. Research again

Browse current sources even when prior evidence exists. Read
`references/research-policy.md` and produce:

- observed marketplace/search/community evidence with direct URLs and dates;
- inference about buyer fit, competition, whitespace, and print suitability;
- recommendation with a `proceed`, `proceed-as-hypothesis`, `pivot`, or `block`
  verdict;
- exact and confusingly similar phrase/IP review notes.

Do not equate listing counts, autocomplete rank, social engagement, ad
longevity, or demographic size with sales.

### 3. Propose and select concepts

For a raw idea, propose three materially different original-first directions:

1. audience/use-moment direction;
2. visual-whitespace direction;
3. personalization or experimental direction.

For an upstream opportunity that already contains five routes, retain and rank
those routes instead of adding three more. Each direction must specify buyer,
wearer, product, exact copy or `no text`, composition mechanic,
differentiation, evidence, IP risk, and print risk.

Select the strongest direction using evidence fit, originality, thumbnail
clarity, printability, and IP safety. A weak-demand concept may proceed only as
an explicitly labeled hypothesis. A blocked named-IP or copied-art direction
must not be rendered; pivot to an original direction for the same safe audience
when possible.

### 4. Decide one image or a light/dark pair

Read `references/artwork-policy.md`. Set exactly one mode before generation:

- `universal`: one transparent artwork remains legible on both representative
  light and dark garments without changing essential inks.
- `light-dark-pair`: essential marks disappear on either garment family, the
  palette uses garment-dependent knockout/contrast, or the user requests two
  colorways.
- `none`: no safe concept can be generated.

Do not generate a pair merely because mockups use two garment colors.

### 5. Author the brief and prompt pack

Lock the selected premise, exact wording, hierarchy, object count, poses,
silhouette, composition, placement, print constraints, palette, exclusions, and
thumbnail test. Preserve evidence phrases in `doNotCopy`; do not turn them into
copy automatically.

For `light-dark-pair`, define shared composition tokens plus separate ink tokens.
The two files are adapters of one design, not two concepts.

### 6. Generate artwork

**REQUIRED SUB-SKILL:** use `imagegen` for every artwork generation or edit.

- Generate transparent artwork, not a garment mockup, unless the user asks for
  a mockup.
- Generate the source master, then export a 4500 × 5400 RGBA PNG.
- For `universal`, generate `design-universal.png` and preview it on both light
  and dark garments.
- For `light-dark-pair`, generate one base version, then edit that same image to
  create the second adapter. Never create both independently.
- Preserve exact copy. Reject pseudo-text, misspelling, unexpected extra text,
  watermarks, rectangular backgrounds, and copied visual signatures.

### 7. Inspect and correct

Open every final image and both garment previews. Check exact text, subject and
object count, composition lock, thumbnail legibility, transparent padding,
contrast, line weight, unintended IP, and production size. Use image editing to
correct failures, then inspect again.

Treat a generated PNG as a design candidate until a sample print passes. Do not
claim demand, trademark clearance, vector quality, separations, or commercial
performance from visual quality.

### 8. Write the run

Read `references/output-contract.md`. Write the complete run under
`output/pod-design-runs/<YYYYMMDD>-<slug>/`, then execute:

```bash
node skills/pod-idea-to-design/scripts/validate-run.mjs <run-directory>
```

Report the research verdict, selected concept, image mode decision, final image
links, QA verdict, and remaining commercial/IP/print tests.

## Decision rules

| Evidence state | Action |
|---|---|
| Buyer/product evidence plus safe whitespace | Proceed |
| Product relevance but weak demand evidence | Proceed as hypothesis and label it |
| Saturated execution but viable audience | Pivot the mechanic, not the evidence |
| Named IP, copied art, unsafe claim | Block that direction and quarantine it |
| Universal palette passes both previews | Generate one design |
| Essential contrast changes by garment family | Generate a composition-locked pair |

## Compact example

Input: “friendly blanket ghost with headphones and snacks on a sofa.” Research
the current cozy-Halloween marketplace, identify saturated ghost/coffee/slogan
mechanics, propose three original refinements, and select one. If the bone ghost
and dark contours cannot survive both white and black garments, generate a dark
adapter first and derive a light adapter from it. If a single outlined palette
passes both previews, generate only `design-universal.png`.

## Common mistakes

- Reusing stale research without a dated refresh.
- Calling Etsy results or TikTok views demand or sales.
- Copying a competitor phrase, character, composition, or branded object.
- Generating both colorways independently and accepting changed poses/layouts.
- Making a pair when one high-contrast transparent file works everywhere.
- Delivering a mockup, checkerboard, or RGB image as production artwork.
- Skipping visual inspection because generation completed successfully.

