---
"openmembrane": patch
---

Fix GitHub Team proposals staying "proposed" after their pull request was merged or closed. The GitHub CLI rejected the status request because it included an unsupported field.

Also fix publishing changes to an already merged shared memory, which failed because Git could not create the branch, updates reported as published although their push failed, and proposals shown as active before their merged content was imported.
