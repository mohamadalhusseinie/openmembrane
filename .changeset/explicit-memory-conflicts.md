---
"openmembrane": minor
---

Contradictions between new and saved memories now need an explicit decision. The review UI, the CLI (`candidates conflicts`, `candidates resolve`, `memory update --preview`), and two new MCP tools (`list_memory_conflicts`, `resolve_memory_conflict`) show both sides and let you keep the existing memory, replace it, merge both, or keep both.

Saving or approving a memory no longer retires a contradicted one by itself. Before, the old memory could be retired even while the new one was still waiting for review. Contradictions worded almost like the saved memory are no longer dropped as duplicates, and editing a saved memory runs the same check.

Secrets in rejection and superseding reasons are redacted before they reach the audit log. Stored files are replaced in one step, so an interrupted write no longer damages or loses a memory.

In GitHub Team mode, editing or superseding a memory no longer overwrites a version that a teammate merged in the meantime, and editing a memory no longer brings it back after the team removed it.
