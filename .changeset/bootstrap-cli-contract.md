---
"openmembrane": minor
---

Define a non-interactive CLI contract for repository bootstrap: documented JSON output, JSON errors on stderr with --output json, distinct exit codes for usage, consent, prerequisite, partial, and cancelled outcomes, and new BOOTSTRAP_CONSENT_REQUIRED and BOOTSTRAP_PREREQUISITE daemon error codes. Client CLI failures that previously exited 1 for validation or daemon-unavailable errors now exit 2 or 4.
