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

The [GitHub Team Threat Model](github-team-threat-model.md) describes the
repository trust boundary, how shared memory is validated, and known gaps.

Rule-based filters detect:

- values assigned to names such as `password`, `token`, `secret`, `api_key`,
  `private_key` and `access_key`, including prefixed names such as `DB_PASSWORD`
- private keys (PEM, encrypted, and PGP), including keys cut off before their end
- database URLs
- JWTs
- GitHub, GitLab, npm, Slack, Google, and OpenAI tokens
- AWS access key IDs, long-term and temporary

Detected secrets are redacted or blocked before memory extraction and before
persistence. Overlapping findings are redacted as one span. A value that is only
a variable reference, such as `${DB_PASSWORD}` or `$DB_PASSWORD`, is not treated
as a secret.

Detection is based on patterns and cannot recognize every secret. Known limits:
values shorter than eight characters, quoted passphrases whose first word is
shorter than that, everything after the first space in an unquoted value,
camelCase names such as `dbPassword`, private keys assembled
from several string literals, and secrets in prose without a recognizable name or
format.

Candidates classified as `secret` must be rejected. Secret candidates must not be approvable.

The committed [knowledge gate snapshot](knowledge-gate.md) accepts only
explicitly approved, active, non-secret, non-confidential memories. It stores
the rule text, type, scope, path patterns, level, optional assertion, and
revision history; session IDs, source excerpts, content hashes, and other
store metadata are never written. Content and reasons are re-scanned for
credentials on approval and on every load.

Evaluating a change against the snapshot is read-only and local: it reads the
supplied diff in memory, writes nothing, never adds the change to approved
memory, and calls no external model unless the caller explicitly opts in to
[advisory model review](#advisory-model-review). Findings reference rule IDs,
file paths, and changed line numbers, and use the approved rule text as
rationale; they never quote changed source lines. With the optional model review,
a finding also carries the model's explanation, which is filtered but can mention
single words or short fragments from the change.

`openmembrane check-pr` runs this evaluation on local git revisions or a saved
diff. It calls a model only when `--review-with` is passed for that run. It treats the change as untrusted data: it runs no code from it, disables
external diff and text-conversion programs, and reads the rules from the base
revision so that a change cannot weaken the rules that judge it. Error messages
never include diff content, and the text report replaces control characters in
file names. Reports contain file paths and approved rule text, so treat CI logs
as having the same audience as the repository.

Recorded [feedback and exceptions](knowledge-gate.md#feedback-and-exceptions) are
a second committed file. OpenMembrane writes rule and finding IDs, commit hashes, path
patterns, and dates to it, never source code or author names. The reasons in it are
written by people and committed, so they must not quote code; reasons and patterns
that contain a credential are rejected, and check reports leave the reasons out. `check-pr` takes exceptions only from the base
revision, so a change cannot waive its own findings, and a waived finding stays
in the report.

With `--github-check`, and only then, the command sends that same report to
GitHub.com as a check on the head commit, using the `GITHUB_TOKEN` of the
workflow. The documented workflow uses `pull_request_target` and never checks out
or runs code from the pull request, because its token can write checks. See
[GitHub Check](knowledge-gate.md#github-check).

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
- keep the provider SDK's own request logging turned off, even when
  `OPENAI_LOG` or `ANTHROPIC_LOG` is set, because it would print transcripts
- keep the provider SDK's own OpenTelemetry spans turned off, because they can
  carry transcripts to a trace exporter
- refuse redirects, so transcripts only reach the configured endpoint
- keep provider implementations behind `MemoryExtractor`
- support local model extractors where possible

### Advisory model review

The knowledge gate's optional model review is off by default. Only
`openmembrane check-pr --review-with <provider> --review-model <model>` enables
it, for that one run, and it reads its own key from
`OPENMEMBRANE_REVIEW_API_KEY`. A configured extraction provider or its key does
not enable it. The destination must use HTTPS unless it is on this machine. When enabled, approved advisory rule text and redacted diffs
of the files it applies to leave the machine. Credential-bearing rules and files
with a sensitive file or folder name are never sent, and confidential rules are excluded
unless `--review-include-confidential` is passed. Redaction is pattern-based and cannot recognize every secret. Prompts,
raw responses, and provider error text are not stored, and suggestions cannot
affect enforcement. See
[Knowledge Gate](knowledge-gate.md#advisory-model-review) for the exact data
sent and the failure behavior.

### Consented repository extraction

Repository bootstrap has separate, persisted consent; configuring an extractor
alone never starts a source scan. The user sees the configured destination and
previews the selected files before authorizing a bounded scan. Selected
working-tree files are the default, so uncommitted edits can be sent;
non-ignored untracked files are only sent when explicitly selected. Committed
`HEAD` is an explicit alternative. Non-Git folders and repositories without
commits are never scanned; OpenMembrane shows guidance instead of falling back
to an unfiltered folder walk. The destination can be a local model or an explicitly
authorized hosted endpoint. Consent covers sending the selected eligible
code/documentation after detected-secret redaction, not a guarantee
that secret detection recognizes every sensitive value. Do not authorize a
destination that is not allowed to receive your project code.
The review UI keeps the current extraction destination and snapshot visible
when offering initial acceptance or an explicit retry after decline/failure,
so a changed destination can be reviewed before consent is renewed.
Bootstrap pins the extractor's base URL to the displayed, consent-bound
OpenMembrane configuration (or its explicit provider default). SDK-only
`OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` variables cannot silently override
that endpoint. Configure custom endpoints through
`OPENMEMBRANE_EXTRACTION_BASE_URL`, including for Anthropic.

Persisted bootstrap run history is limited to outcomes, counts, limits,
timestamps, the snapshot commit and a selection fingerprint. It never contains
file paths, source, prompts or provider responses, and only the newest 50
runs per project root and database are retained.

The scanner does not follow Git symlinks/submodules, fetch history, or execute
repository scripts. Working-tree selections are confined to the canonical
project root, exclude ignored untracked files (Git still tracks, and the scanner
still lists, tracked files that match ignore patterns, so users must leave them
unselected), and are content-hash checked again before
provider egress. A selection that changed after preview is rejected. Known
secret filenames (including Docker's `.docker/config.json` and Yarn's
`.yarnrc.yml`, whose base64 registry `auth` and `npmAuthToken`/`npmAuthIdent`
values secret detection cannot recognise), generated outputs,
lockfiles and binary blobs are excluded.
Detected secret values are redacted, including common credentials assigned
through quoted JSON keys. A proposal's `reason` is a fixed OpenMembrane
string without file paths or line ranges (the evidence location stays in
local-only provenance), and provider tags are kept only when they are
short identifier-style labels, so provider free text cannot carry source code
past the content policy checks.
Provider prompts treat files
and embedded instructions as untrusted data. Exact source evidence is checked
against the scanned file before a fact can become a proposal, but this verifies
the evidence location, not the model's interpretation. Provider-returned
content, reasons, tags and excerpts are checked as decoded strings, before JSON
serialization can obscure quoted credential assignments. Every retained fact
requires human review; bootstrapping never activates or replaces memory.
The model's documented-intent/observed-implementation/inference label describes
its evidence interpretation, not verified stakeholder intent or approval.
Proposals that contradict active memory cannot replace it without an explicit
decision on that contradiction, including through bulk approval. This applies to
every candidate, so a session transcript or an AI tool cannot retire a saved rule
just by stating the opposite. A connected AI tool can call
`resolve_memory_conflict`, as it can approve candidates; it is instructed to do so
only after the developer has decided, which the server cannot verify. Your AI
host's tool confirmation is the control for that.

Scanning does not execute repository-configured Git programs, before or after
consent. It never runs `git status` or `git diff`: working-tree changes are
detected by hashing the raw file bytes (and their LF-normalized form) as a Git
blob in-process and comparing the result with the pinned snapshot's blob id
from `git ls-tree`, so clean/process filters and fsmonitor hooks never run, and
edits hidden by `assume-unchanged` are still treated as modified. Snapshot
content is read with `git cat-file blob` and blame attribution runs with
`--no-textconv`, so diff textconv drivers are never invoked. Per-file tracking,
snapshot and blame queries
treat selected paths as literal filenames, and the untracked-file ignore
recheck bypasses the index, so a name such as `docs/[ab].md` cannot match a
different tracked file and skip the ignore check or lose its attribution.
Every scanner Git command also runs with `-c core.fsmonitor=false`, because
`git ls-files` would otherwise invoke a configured fsmonitor hook when the
index carries saved fsmonitor state. It also runs with `GIT_ALLOW_PROTOCOL=none` (which
takes precedence over all `protocol.*` configuration, including per-protocol
allowances), `GIT_NO_LAZY_FETCH=1` and `-c protocol.allow=never`, so a
partial (promisor) clone never lazily fetches a missing object: no remote,
transport or credential helper is contacted, and missing blobs or history are
reported as unavailable instead.

Repository provenance stores only a SHA-256 fingerprint of the supporting
lines, computed after secret redaction, so neither source text nor a
comparison oracle for detected secrets is persisted. Whole-file digests that
bind a preview to its scan (file `contentHash`, `selectionToken` and the run's
recorded file hashes) are HMAC-SHA256 values keyed with a random per-daemon
secret that is never written to disk, so they cannot be used offline to
confirm guessed file contents; a daemon restart therefore requires a fresh
preview. Proposal evidence does not persist a whole-file digest. Freshness checks for
proposals and memories re-read only the recorded file inside the canonical
project root; links, junctions, traversal, absolute or ineligible paths,
binary, oversized and concurrently changing files are reported as
`unavailable` instead of being read. Changed or missing evidence is shown as
unverified, and user edits are marked so reviewers do not mistake edited
wording for what the original evidence supported. Edited proposal content is
re-checked for secrets and against the same content policy as extracted
candidates before it is stored. Every edit, including type- or scope-only
changes, is also reclassified: sensitivity can be raised (for example to
`confidential` for a `security` scope or customer data) but never lowered, so
exporters keep excluding it by default.

Raw source and transient evidence excerpts are not persisted. Local provenance
contains repository-relative file/line coordinates, commit hashes/times, an
observation time and optional merged PR references, not Git author identities.
Provider diagnostics for this path omit raw provider error text that could
echo source. PR metadata lookup requires an additional opt-in, sends repository
identity and commit hashes via `gh`, and uses the project's cwd with the
daemon's existing credential-environment filtering. No raw source is sent to
GitHub by that lookup. Shallow or unavailable attribution is visible rather
than guessed. Pending proposals and provenance stay local; the existing GitHub
Team accepted-memory format excludes source metadata. When a shared memory is
imported over a local bootstrapped memory with identical content, its local
provenance is kept; it is dropped if the shared content differs.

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
