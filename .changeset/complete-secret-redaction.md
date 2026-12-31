---
"openmembrane": patch
---

Security: redact a private key completely when it directly follows a name such as `password=`. Previously part of the key could be stored or sent to a configured provider. Also detect prefixed names such as `DB_PASSWORD` and `AWS_SECRET_ACCESS_KEY`, truncated, encrypted and PGP private keys, and temporary AWS, GitHub fine-grained, GitLab, npm, Slack and Google tokens. Quoted values are redacted to their closing quote, plain variable references such as `${DB_PASSWORD}` are accepted, and scanning time no longer grows quadratically on crafted input.

