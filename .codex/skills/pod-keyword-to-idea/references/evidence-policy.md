# Evidence policy

## Evidence classes

| Class | Supports | Does not prove |
|---|---|---|
| Google/Etsy autocomplete | Search or marketplace language and relative rank within one capture | Absolute volume |
| Google Trends | Relative interest for one query, geo, locale, metric, and time range | Cross-query absolute demand or sales |
| Etsy marketplace | Product competition and visible seller evidence | Exact competition when the count is capped |
| Reddit discussion | Community language and displayed discussion depth | Purchase intent |
| TikTok social attention | Displayed views, posts, growth, and creator language | Purchase intent |
| X cultural velocity | Fast-moving phrases and displayed post activity | Purchase intent |
| Meta ad longevity | Campaign persistence | Sales, margin, or return on ad spend |

## Claim levels

- `observed`: directly present in an input record and linked to provenance.
- `inference`: a bounded interpretation supported by named observations.
- `recommendation`: a proposed action that still needs validation.

Never create a numeric metric that is absent from input. Preserve `null`, lower-bound flags, raw labels, warnings, geo confidence, and capture context.

Compare snapshots only when source, query, geo, locale, metric semantics, and
time window match. A single snapshot is `insufficient-history`; incompatible
snapshots are `not-comparable`.

An idea is `research-qualified`, not commercially validated. Commercial validation requires compliant marketplace/IP checks plus a real test such as impressions, clicks, add-to-cart, or purchases.
## Discovery transport

Keep raw discovery observations separate from generated ideas. Preserve the
source group, US confidence, raw phrase, URL, capture time, metrics semantics,
and warnings. A competitor website/ad report can add observed creative family,
offer, format, destination, and longevity notes only; it cannot change a gate or
claim spend, targeting, ROAS, revenue, margin, or profit.
