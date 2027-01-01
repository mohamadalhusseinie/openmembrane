---
"openmembrane": minor
---

GitHub Team mode: when merging one memory pull request makes another one conflict, OpenMembrane now updates the other one automatically and keeps reviewer edits. If the result needs a decision, it leaves the branch alone and records a diagnostic. Publishing also recovers from leftover files of an interrupted publication and from a failed first push to an empty repository.
