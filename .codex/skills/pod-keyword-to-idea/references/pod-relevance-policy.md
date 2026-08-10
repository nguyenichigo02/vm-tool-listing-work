# POD relevance policy

Classify relevance before intent clustering.

| Status | Meaning | Downstream action |
|---|---|---|
| `relevant` | Buyer, wearer, product, gift, occasion, style, humor, or personalization language clearly fits POD | Cluster normally |
| `review` | Broad identity language, unclear product fit, or named/suspected IP needs human review | Cluster conservatively; never auto-qualify |
| `irrelevant` | Employment, salary, login, navigation, education, medical service, or other non-product intent | Retain for audit and exclude from clustering |

Marketplace evidence may support product relevance. It cannot override named-IP risk.
Apply IP quarantine before grouping so safe members never inherit a risky member's
brand, franchise, character, celebrity, team, or suspicious-slogan flags.

Every classification must include reasons plus positive and negative signals.
Do not delete irrelevant records from `normalized-keywords.jsonl`.
