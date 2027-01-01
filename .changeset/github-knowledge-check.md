---
"openmembrane": minor
---

Add `check-pr --github-check advisory|required`, which publishes the result of the knowledge check as a GitHub check with annotations on changed lines. The documented GitHub Actions workflow takes the rules from the base commit, works for forks, and never runs code from the pull request.
