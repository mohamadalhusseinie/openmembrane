---
"openmembrane": patch
---

Harden GitHub Team handling of local state and shared repository data: validate the memory checkout before using it, run its Git commands without hooks or symlinks, require memory IDs to be plain file names, keep stored records inside local storage, and scan decoded values for secrets on import. Reconnect the repository if a checkout is reported as untrusted.
