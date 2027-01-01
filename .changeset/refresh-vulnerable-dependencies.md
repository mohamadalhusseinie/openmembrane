---
"openmembrane": patch
---

Fix the "Dynamic require of punycode" crash on Node.js 22 at its source and raise the minimum versions of dependencies with known vulnerabilities. Memory extraction no longer lets provider SDK debug variables (`OPENAI_LOG`, `ANTHROPIC_LOG`) print transcripts and no longer follows redirects away from the configured endpoint.
