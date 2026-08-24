# Run output contract

Write one folder under `output/pod-design-runs/<YYYYMMDD>-<slug>/`.

## Required files

- `research-report.md`: dated sources; Observed, Inference, Recommendation;
  scorecard; verdict; IP and commercial caveats.
- `idea-shortlist.json`: proposed concepts, evidence, risks, ranking, and one
  selected concept ID.
- `design-brief.md`: selected concept, exact copy, composition, palette,
  exclusions, production target, and image-mode decision with reasons.
- `prompt-pack.json`: canonical generation prompt, negative constraints,
  `doNotCopy`, mode, and adapter instructions.
- `visual-qa.md`: inspected checks, corrections, accepted limitations, and final
  PASS/FAIL verdict.
- `run-manifest.json`: machine-readable reconciliation record.

Production images:

- `universal`: `design-universal.png` only;
- `light-dark-pair`: `design-dark.png` and `design-light.png` only;
- `none`: no production image, allowed only when status is `blocked`.

Optional directories:

- `source-masters/` for original generator files;
- `previews/` for light/dark garment simulations.

## Manifest schema

```json
{
  "schemaVersion": "pod-idea-to-design-run/v1",
  "runId": "20260819-example",
  "generatedAt": "2026-08-19T12:00:00.000Z",
  "targetMarket": { "geo": "US", "locale": "en-US", "currency": "USD" },
  "status": "complete",
  "researchVerdict": "proceed-as-hypothesis",
  "selectedConceptId": "concept_02",
  "imageMode": "universal",
  "productionFiles": ["design-universal.png"],
  "sourceUrls": ["https://www.etsy.com/market/example"],
  "warnings": ["automated-search-is-not-legal-clearance"],
  "qaVerdict": "PASS"
}
```

For a blocked run use `status: "blocked"`, `imageMode: "none"`, an empty
`productionFiles` array, `selectedConceptId: null`, and `qaVerdict: "NOT_RUN"`.

## JSON contracts

`idea-shortlist.json` is an object containing `ideas` and
`selectedConceptId`. Each idea includes `conceptId`, `title`, `buyer`,
`wearerOrUser`, `useMoment`, `product`, `exactCopy`, `compositionMechanic`,
`differentiation`, `evidence`, `ipRisk`, `printRisk`, and `status`.

`prompt-pack.json` contains `selectedConceptId`, `imageMode`, `canonicalPrompt`,
`negativeConstraints`, `doNotCopy`, and `adapters`. For pair mode `adapters`
must contain `dark` and `light`; for universal mode it must contain
`universal`.

## Final response

Link the report, brief, prompt pack, final artwork, and QA file. State the
research verdict and why one image or a pair was chosen. List remaining IP,
sample-print, and market-test work without presenting it as completed.

