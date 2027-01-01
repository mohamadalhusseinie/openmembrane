---
"openmembrane": minor
---

Add an explicit opt-in to model review in `check-pr`. `--review-with <openai|anthropic> --review-model <name>` asks a model about advisory rules without an assertion, using the key in `OPENMEMBRANE_REVIEW_API_KEY`. This sends the text of those rules and redacted diffs of the files they apply to, to that provider. Suggestions cite changed lines and never fail the check. Without the flag, `check-pr` contacts no provider.
