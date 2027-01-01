---
"openmembrane": minor
---

Record feedback on knowledge-check findings with `gate feedback`: confirm a violation or report a false positive in one checked revision, propose a rule correction, or approve an exception that is limited to paths, one rule revision, and an expiry date. Entries live in the committed `openmembrane/knowledge-feedback.json`, which `check-pr` reads from the base commit only. Waived findings stay visible, and reports now count actionable, waived, and false-positive findings. `gate feedback-summary` supports a pilot period before the check is required.
