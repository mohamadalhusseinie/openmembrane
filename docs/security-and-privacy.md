# Security And Privacy

OpenMembrane is a protective memory layer. It should persist durable project knowledge while blocking secrets, credentials, raw sensitive data, and temporary debugging noise.

## Principles

- local-first by default
- no cloud required for the MVP
- no account required for the MVP
- no raw full conversation storage by default
- no raw source code storage by default
- no secrets persisted
- no credentials persisted
- saved memory should be inspectable by the developer
- external LLM usage must be explicit and policy-controlled
- stored memory should not be sent to external model providers unless explicitly configured

## Local Private

The current release ships Local Private mode. It stores data locally in JSON
files under `.openmembrane` by default, and that directory is git-ignored.

The local store may contain:

- saved memory entries
- pending candidates
- audit events
- diagnostics events

The local store should not contain:

- raw full conversation history by default
- raw source code by default
- credentials
- API keys
- private keys
- raw database URLs
- access tokens

## Secret And Sensitive Data Handling

The optional local daemon uses a Unix socket with owner-only access on
macOS/Linux or an ephemeral `127.0.0.1` port on Windows. All endpoints
except the data-free `/v1/health` require a random per-user bearer token.
That local authentication token is stored only in the private run directory,
never in project memory or logs; it is not a GitHub or provider credential.
Windows access is restricted by a current-user DACL, not POSIX file modes.
See [Daemon Protocol](daemon-protocol.md) for lifecycle and discovery.

The daemon does not read, store, or forward GitHub tokens. GitHub Team uses
the same user's `gh` CLI authentication and runs commands in the caller's
project directory.
Detached startup excludes GitHub credential environment variables, and
foreground `serve` removes them before initializing the daemon. The daemon's
GitHub subprocess runner also filters them on every `gh`/`git` invocation,
including variables added after startup. This covers `GH_TOKEN`,
`GITHUB_TOKEN`, their enterprise variants, and other `GH_`/`GITHUB_`
variables ending in `TOKEN`, `PAT`, `PASSWORD`, or `SECRET`, case-insensitively.
Non-secret configuration such as `PATH`, `HOME`, `GH_HOST`, and `GH_CONFIG_DIR`
is retained. Daemon GitHub Team authentication therefore requires the user's
stored `gh` login rather than a shell-provided token. Other in-process
surfaces retain their existing environment behavior.

Guided GitHub Team connection (`openmembrane team connect` and the Review UI
**Team repository** view) never collects credentials. Login is delegated to
`gh auth login --hostname github.com --web`, started only after the user
asks: the CLI runs it in the user's terminal, and the loopback Review UI
opens a separate visible terminal window (single-flight with a cooldown) or
shows the command to run manually. The login process is started with the same
GitHub credential environment variables removed, so `gh` performs an
interactive login instead of reusing a shell token; Linux and macOS terminal
commands additionally run through `env -u` for `GH_TOKEN`, `GITHUB_TOKEN`, and
their enterprise variants because some terminals start shells from their own
environment. A Review UI launcher that exits with an error right away is
treated as failed, and the next terminal or the manual command is offered.
Guided GitHub API calls are pinned to `--hostname github.com`.
Before connecting, both surfaces disclose
that `gh` authentication may grant access beyond the selected repository,
that `gh` may store credentials in plain text without a system keyring, that
OpenMembrane never reads or stores the token, and that cancelling does not
revoke the login (`gh auth logout --hostname github.com`).

Rule-based filters should detect:

- API keys
- passwords
- tokens
- private keys
- database URLs
- `.env`-like secrets
- JWTs
- GitHub tokens
- cloud access keys

Detected secrets should be redacted or blocked before memory extraction and before persistence.

Candidates classified as `secret` must be rejected. Secret candidates must not be approvable.

The committed [knowledge gate snapshot](knowledge-gate.md) accepts only
explicitly approved, active, non-secret, non-confidential memories. It stores
the rule text, type, scope, path patterns, level, optional assertion, and
revision history; session IDs, source excerpts, content hashes, and other
store metadata are never written. Content and reasons are re-scanned for
credentials on approval and on every load.

Evaluating a change against the snapshot is read-only and local: it reads the
supplied diff in memory, writes nothing, never adds the change to approved
memory, and calls no external model. Findings reference rule IDs, file paths,
and changed line numbers, and use the approved rule text as rationale; they
never quote changed source lines.

## Noise Handling

OpenMembrane should reject:

- temporary stack traces
- temporary logs
- large raw code blocks
- raw source code snippets
- failed debugging attempts without durable lessons
- unverified guesses
- generic programming advice
- emotional commentary

## Audit Events Vs Diagnostics

Audit events describe normal memory lifecycle activity. Diagnostics describe operational problems. See [Architecture](architecture.md#audit-and-diagnostic-schemas) for the full schema definitions and event type values.

MCP tools should return safe user-facing errors with a diagnostic ID. Detailed diagnostics should be inspectable locally without exposing raw transcripts or secrets.

## External LLM Usage

The primary memory path (`remember` tool) does not call external LLM providers. The AI tool itself performs extraction and provides structured content directly.

The secondary CLI/daemon ingestion path uses an external LLM when a provider is explicitly configured in the daemon. Provider-backed extractors must follow these rules:

- no external model use unless explicitly configured
- redact secrets before provider calls
- do not persist raw full conversations by default
- log provider failures as diagnostics
- keep provider implementations behind `MemoryExtractor`
- support local model extractors where possible

## Deployment-Mode Positioning

Do not claim "everything is 100% secure" or "no data is ever shared" in vague terms.

Correct positioning:

- Local Private is the current default and keeps the local store in git-ignored
  `.openmembrane/`.
- GitHub Team is a current mode with initial limitations. It syncs only accepted
  memory through the selected dedicated private repository; pending candidates,
  raw transcripts, source excerpts, diagnostics, and credentials do not sync.
- Self-Hosted Team and Managed Team are planned, not current product features.
- External LLM usage must be explicit and policy-controlled.
- Stored memory should not be sent to external model providers unless explicitly configured.

See [Deployment Modes](deployment-modes.md) for the canonical description of
ownership, GitHub authentication and pull-request lifecycle, static exports,
and residency language.

## Future Hosted Requirements

Planned Self-Hosted Team and Managed Team modes should support:

- encryption
- tenant isolation
- audit logs
- policy controls
- data residency controls
- self-hosting
- explicit external LLM configuration

These are not part of the MVP.
