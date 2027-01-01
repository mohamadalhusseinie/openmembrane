---
"openmembrane": minor
---

Add `openmembrane check-pr` to evaluate a change against the knowledge-gate snapshot approved on its base branch, locally and without the daemon, a GitHub account, or an external model. It reports text or versioned JSON, never fails on advisory findings, and exits 7 on an enforceable violation and 5 when the change could not be evaluated.
