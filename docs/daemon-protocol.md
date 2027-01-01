# Local daemon protocol and client

`@openmembrane/protocol` defines the additive `/v1` HTTP contract.
`@openmembrane/client` supplies `OpenMembraneClient`; MCP, CLI data commands and
the review UI use it instead of opening storage. `apps/daemon` serves the contract via
the existing `OpenMembraneService`, with no HTTP framework dependency.

## Daemon lifecycle

The installed `openmembrane` executable provides:

| Command | Behavior |
| --- | --- |
| `serve` | Run the daemon in the foreground; SIGINT/SIGTERM initiate shutdown. |
| `start` | Start a detached daemon and wait for health readiness; an existing daemon is left running. |
| `status` | Report daemon availability; exit code 1 means it is not running. |
| `stop` | Request authenticated graceful shutdown and wait for lock cleanup. |
| `mcp`, or no arguments | Launch MCP stdio; auto-start the daemon on the first tool call if needed. |

From the repository, `npm run start -w @openmembrane/daemon` runs the
foreground daemon. Start the daemon before using `ingest`, `context`,
management commands, or the review UI. These clients do not auto-launch
or fall back to local services. MCP supplies the shared client's auto-launch
hook, keeping tool discovery lazy and reusing the daemon across calls and
sessions. It uses a 30-minute request deadline for GitHub Team operations.
The daemon owns project diagnostics and post-response publication retries;
MCP preserves safe error codes, messages, and diagnostic IDs, with local
client failures correlated on stderr. See [MCP migration](mcp-migration.md)
for the retained tools and maintenance replacements.

## CLI and review UI operations

All CLI data commands accept `--project <id>` and
`--output text|json|markdown`. Ingest retains its JSON default; context and
management commands default to text. CLI failures exit nonzero and retain
the daemon's safe error code and diagnostic ID. With `--output json`, a
failure writes `{"error":{"code","message","diagnosticId","exitCode"}}` to
stderr and leaves stdout empty. Client commands use these exit codes: `0`
success, `1` unexpected failure (including request timeouts), `2` invalid
usage or a policy refusal (for example `VALIDATION_ERROR`, `*_NOT_FOUND`,
`SECRET_CANDIDATE`), `3` consent or confirmation required
(`BOOTSTRAP_CONSENT_REQUIRED`), `4` prerequisite unavailable (daemon not
running, `BOOTSTRAP_PREREQUISITE`, `EXTRACTION_CONFIG_ERROR`), `5` partial
completion (a bootstrap run that reached a limit or completed with skipped
files, or `candidates approve-all`
with skipped candidates), and `6` a cancelled bootstrap run. Partial and
cancelled results are still printed to stdout. The daemon returns
`BOOTSTRAP_CONSENT_REQUIRED` for missing, stale, or changed consent and
selection tokens or an unconfirmed expanded budget, and
`BOOTSTRAP_PREREQUISITE` when no committed Git snapshot or enabled extractor
is available; both use HTTP 422 like other validation refusals.
Caller opt-outs (`OPENMEMBRANE_EXTRACTION_ENABLED=false` or
`OPENMEMBRANE_EXTRACTION_PROVIDER=mock`) are carried to ingestion as
`extractionEnabled: false`. The service then uses its local mock extractor
for that request, even if the daemon has a remote provider configured.
Callers cannot enable extraction or forward provider credentials through
this field; remote provider configuration remains daemon-owned.
Ingestion and management commands use a 30-minute request deadline instead
of the general client's 30-second default. Use `--timeout-ms <ms>` for longer
transcripts, slower providers, or large GitHub Team batches. The review UI
uses the same default and accepts `--timeout-ms <ms>` at startup (or
`timeoutMs` when embedded). A timeout does not cancel daemon processing or
imply that nothing was saved; CLI and UI errors warn to inspect context and
audit before retrying a mutation.

| Command | Client operation |
| --- | --- |
| `ingest --file <path>` or `ingest --stdin` | `ingest` (transcript parsing stays in the CLI) |
| `context [--query <query>] [--type <type>] [--scope <scope>]` | `getCliContext` |
| `candidates list [--limit <n>]` | `listMemoryCandidates` |
| `candidates approve <id>` / `reject <id> [--reason <text>]` | `approveMemoryCandidate` / `rejectMemoryCandidate` |
| `candidates approve-all` / `reject-all [--reason <text>]` | `approveAllCandidates` / `rejectAllCandidates` |
| `candidates conflicts [--limit <n>] [--run-id <id>]` | `listMemoryConflicts` |
| `candidates resolve <id> --resolution <choice> --conflict-token <token> [--content <text>] [--reason <text>]` | `resolveMemoryConflict` |
| `memory update <id> [--content <text>] [--type <type>] [--scope <scope>] [--tags <a,b>] [--resolution replace_existing\|keep_both --conflict-token <token>]` | `updateMemory` |
| `memory update <id> ... --preview` | `previewMemoryUpdate` (lists contradictions, saves nothing) |
| `memory supersede <id> [--reason <text>] [--replacement-id <id>]` | `supersedeMemory` |
| `memory stale [--stale-after-months <n>]` | `reviewStaleMemories` |
| `export [--targets <a,b>] [--output-dir <path>] [--include-confidential] [--preview]` | `exportStaticMemoryFiles` |
| `diagnostics [--severity <level>] [--code <code>] [--limit <n>]` | `getDiagnostics` |
| `audit [--limit <n>]` | `listAuditLog` |
| `team connect [--repo <owner/name\|url>] [--project <id>]` | `getGitHubTeamOnboarding`, `listGitHubRepositories`, `validateGitHubRepository`, `connectGitHubTeam` (interactive terminal only) |
| `team configure --owner <owner> --repo <name> [--host <host>]` | `configureGitHubTeamMode` |
| `team status` | `getCollaborationStatus` |
| `team proposals [--limit <n>]` | `listCollaborationProposals` |
| `bootstrap status [--source working_tree|snapshot]` | `getRepositoryBootstrapStatus` |
| `bootstrap plan --files <paths> [--source working_tree|snapshot] [--budget standard|expanded]` | `planRepositoryBootstrap` |
| `bootstrap accept` / `retry --consent-token <token> --selection-token <token> --files <paths>` | `decideRepositoryBootstrap` |
| `bootstrap decline` | `decideRepositoryBootstrap` |
| `bootstrap cancel --run-id <id>` | `cancelRepositoryBootstrap` |
| `bootstrap runs [--limit <n>] [--run-id <id>]` | `listRepositoryBootstrapRuns` |
| `gate approve <memoryId> [--paths <a,b>] [--forbidden-regex <pattern> [--regex-flags <imsu>] \| --companion-paths <a,b> \| --forbidden-imports <a,b>] [--enforceable] [--preview]` | `approveKnowledgeGateRule` |
| `gate revoke <ruleId> --reason <text> [--preview]` | `revokeKnowledgeGateRule` |
| `gate supersede <ruleId> --replacement-id <ruleId> [--reason <text>] [--preview]` | `supersedeKnowledgeGateRule` |
| `gate feedback <ruleId> --kind <kind> --rule-revision <n> --reason <text> [--finding <id> --head <revision>] [--paths <a,b> --expires-on <date>] [--preview]` | `recordKnowledgeFeedback` |
| `gate withdraw-feedback <feedbackId> --reason <text> [--preview]` | `withdrawKnowledgeFeedback` |

`GET /v1/repository/bootstrap` accepts project routing fields and optional
`source: working_tree|snapshot` (default `working_tree`; the plan and decision
requests use the same default); it returns the eligible file preview for that
source, file omissions, active `runId`, and `state` (`consent_required`,
`declined`, `running`, `completed`, `failed`, `cancelled`),
`consentToken` (bound to the source), optional `snapshotCommit`,
`extractionDestination`, `canScan`, `message`, optional `prerequisite`
(`git_repository` for a non-Git folder, `initial_commit` for a repository
without commits; no files are listed or scanned and planning fails with
`BOOTSTRAP_PREREQUISITE` and the same guidance), `scannedFiles`, `skippedFiles`, `pendingCount` and
`rejectedCount`. Repository evidence may carry `uncommitted: true` when it came
from a modified or untracked working-tree file; such evidence has
`historyStatus: "unavailable"` and no commits. Preview file `contentHash`
values are keyed per daemon process and are only meaningful within it.
Counts describe the scan, not the current review queue. Running/completed status reports
the scanned snapshot even when current `HEAD` has changed.
`POST /v1/repository/bootstrap/plan` accepts a distinct selected path list,
source and budget and returns a content-bound `selectionToken`, included paths,
byte count and approximate token estimate. Standard limits are 100 files,
64 KiB per file and 1 MiB total; expanded limits are 200 files, 128 KiB per
file and 4 MiB total and require explicit confirmation.
`POST` to `/v1/repository/bootstrap` accepts `decision: accept|decline|retry`,
a matching `consentToken`, `selectionToken` and selected file list for
acceptance/retry, and optional `lookupPullRequests: true`.
The token binds the canonical project root, project ID, selected database
backend/storage directory, current snapshot and daemon extractor configuration;
stale consent fails safely. Acceptance starts a bounded synchronous scan and
returns its final status. `POST /v1/repository/bootstrap/cancel` aborts an
active run by ID; late provider output is discarded. Failed or cancelled scans
preserve partial proposals and require an explicit retry, which creates a new
run over the confirmed scope rather than resuming execution checkpoints.
Declining, cancellation and completion are persisted.
Status also includes optional `outcome` and `history` (`runCount`,
`latestRun`, `activeBaselineMemories`, `pendingBaselineCandidates`).
`outcome` is one of `findings`, `no_findings`, `all_filtered`, `partial`,
`missing_provider`, `unsupported_capability`, `consent_refused`,
`no_eligible_files`, `unreadable_files`, `changed_files`,
`invalid_provider_output`, `rate_limited`, `timeout`, `provider_error`,
`budget_exhausted`, `cancelled` or `interrupted`; failed decision errors
carry the same value in `details.outcome` with the `runId` when a run exists.
A scan with no readable selected files returns a `failed` status with
`unreadable_files`; a scan that otherwise completes with both analysed and
unreadable files returns `completed` with `partial`. A confirmed working-tree
content hash mismatch aborts the scan with `changed_files`.
`GET /v1/repository/bootstrap/runs` accepts project routing fields, optional
`limit` (1?50; defaults to all retained runs) and `runId`, and returns `{ runs }` newest first.
Each run summary contains `runId`, `state`, optional `outcome`, `budgetLimit`,
`endedAt` and `diagnosticId`, `startedAt`, `updatedAt`, `source`,
`snapshotCommit`, a selection fingerprint, `budget`, `limits`,
`coverage` (`planned`, `analysed`, `skipped`, `failed`, `excluded` and
bounded reason counts), `candidates` (`extracted`, `pending`, `conflicts`,
`duplicates`, `filtered`), `partialCoverage` and `retryCount`. Summaries
never contain file paths, source, prompts or provider responses. After a daemon
crash, a terminal current record repairs its stale history entry. An ownerless
run still left `running` is reported as `failed` with outcome `interrupted`;
its pending proposals are kept.
Status includes processed/selected file counts, extracted output count, attempt
limits, retry usage, and whether the output or time limit was reached. While a
run is `running`, status omits the file-scope preview (`availableFiles` is empty
and `omittedFiles` is 0) so progress polling does not walk the repository.
Otherwise `availableFiles` lists at most 500 files and `omittedFiles` counts
further eligible paths without reading them. A plan validates each selected
path directly, so files beyond the preview can be selected by path; its
`omittedFiles` counts the other eligible paths not in the selection. Standard
and expanded scans cap provider responses at 2,048 output tokens and allow
400/800 candidate outputs within 5/10 minutes per attempt, respectively;
expanded limits require explicit confirmation. Failed runs allow at most
three retries; an explicit rerun after completion does not consume that limit.
Root aliases share decisions and scan ownership. JSON and SQLite databases
retain separate scan decisions/checkpoints; changing backends requires its own
consent and cannot reuse proposals/checkpoints from the other database.

Both operations respect caller `extractionEnabled: false`; acceptance/retry
is blocked even when the daemon has a provider configured. The client carries
`OPENMEMBRANE_EXTRACTION_ENABLED=false` or `OPENMEMBRANE_EXTRACTION_PROVIDER=mock`
to these operations. Callers cannot enable or configure a provider over HTTP.
MCP rules/context responses include optional `repositoryBootstrap` while a
committed project awaits its initial consent decision. This is an invitation,
not scan authorization. It omits the file-scope preview (`availableFiles` is
empty) so retrieval stays fast; read the bootstrap status to preview files.
No MCP tool gives this consent; it is a CLI or review-UI action.

Candidate and memory `source.repository` optionally contain `filePath`,
`startLine`, `endLine`, `snapshotCommit`, `observedAt`,
`evidenceClassification: documented_intent|observed_implementation|inference`,
`attribution: line_history`,
`historyStatus: available|shallow|unavailable`, `commits` (SHA and commit time),
`pullRequestStatus: resolved|not_requested|unavailable`, and `pullRequests`
(number, URL, merge time). The evidence identifies changes to supporting lines,
not a verified requirement-introduction date. A terminating excerpt newline
does not extend its inclusive line range into the following line.
New proposals also record `evidenceHash`, a SHA-256 fingerprint of the
secret-redacted, LF-normalized supporting lines (never the lines themselves),
and `userEditedAt` once a user edits the proposal or the resulting memory.
Responses that return repository-backed candidates or memories
(`listMemoryCandidates`, `updateMemoryCandidate`, `approveMemoryCandidate`,
local `approveAllCandidates`, `listMemories`, `getMemory`, local `updateMemory`,
`reviewStaleMemories`) add a computed, never-persisted top-level
`evidenceFreshness: unchanged|changed|missing|unavailable` comparing that
fingerprint with the current working-tree file. `changed` means the lines no
longer match (including a shorter file); `missing` means the file or a parent
directory no longer exists; `unavailable` means no fingerprint was recorded
(older proposals) or the file cannot be read safely within the project — a
link or junction in the path, traversal, absolute, ineligible, binary,
oversized (>1 MiB), or concurrently changing file. Freshness checks read each
referenced file once per response, at most four files at a time, and keep no
file text after its ranges are fingerprinted.
The review UI proxies status and
decisions at `/api/repository/bootstrap`, run history at
`/api/repository/bootstrap/runs`, using its bound project. It displays this
evidence, its freshness and any user edit in the queue and saved-memory editor;
changed, missing or unavailable evidence is labelled as unverified.
Approving a candidate that contradicts active memory, or saving an edit that
introduces a contradiction, fails with `MEMORY_CONFLICT` (HTTP 422). Bulk
approval skips those candidates and reports the reason. `listMemoryConflicts`
and `previewMemoryUpdate` return the contradicted memories and a
`conflictToken`; `resolveMemoryConflict` and `updateMemory` take the decision
together with that token and refuse it with `VALIDATION_ERROR` if either side has
changed. See [Contradictions](architecture.md#contradictions).

Two gate commands do not use the daemon, so CI can run them without project
memory. `gate validate [--ref <rev> | --file <path>]` reads and validates the
snapshot locally (from git when `--ref` is given), and `check-pr --base <rev>`
evaluates a change against it. Each documents its own exit codes. See [Knowledge Gate](knowledge-gate.md).

`POST /v1/knowledge-gate/rules`, `/v1/knowledge-gate/rules/revoke`, and
`/v1/knowledge-gate/rules/supersede` mutate the project's
`openmembrane/knowledge-gate.json`. Approval takes an optional `assertion`
discriminated by `kind` (`forbidden_regex`, `companion_change`, or
`forbidden_import`; see [Typed Assertions](knowledge-gate.md#typed-assertions)).
Each accepts `preview` and returns the
repository-relative `path`, the `change` (`created`, `updated`, `superseded`,
`revoked`, or `unchanged`), whether the file was `written`, the resulting
`rule`, and the full serialized `content`. Approval reads the memory through
the daemon's store (`MEMORY_NOT_FOUND` when missing); rejected approvals and
transitions return `KNOWLEDGE_GATE_REJECTED`, an existing invalid file returns
`KNOWLEDGE_GATE_INVALID` without being overwritten, and an unknown rule ID
returns 404 `KNOWLEDGE_GATE_RULE_NOT_FOUND`.

Guided GitHub Team onboarding uses four additive endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/collaboration/github-team/onboarding` | `gh`/`git` availability and versions, github.com authentication and account, current connection, unresolved proposals, and the login command |
| `GET /v1/collaboration/github-team/repositories` | One page (`page`, optional `query` filter applied to that page) of the viewer's private repositories, flagged `archived` and `canPush` |
| `POST /v1/collaboration/github-team/validate` | Validates an `owner/name` or GitHub.com URL and returns `valid` (`empty`/`initialized`) or `invalid` with a stable code |
| `POST /v1/collaboration/github-team/connect` | Revalidates and connects a GitHub.com repository; `confirmReplace` is required to switch repositories (compared by host, owner, and name). A replacement detaches memories imported from the previous repository; reconnecting the same repository returns `unchanged` with refreshed initialization state |

Listing and connecting failures (for example authentication, rate limits, or
missing replacement confirmation) return HTTP 422 with a safe code and
diagnostic ID. `getCollaborationStatus` also reports `repositoryInitialized`.
`GET /v1/collaboration/proposals` returns the locally recorded proposals, most
recently updated first (`limit` up to 500, default 50), with their memory ID,
content, operation, state, pull request, retry status (with `acceptedAt`, the
time the content was last accepted, and `commits`, the commits with that content
while its publication is unconfirmed), and event `history` (each event
may carry `reviewUrl` and `closedBy`). It reads local records only and works
without `gh`. In GitHub Team projects, `approveAllCandidates` returns
`confidential` candidates in `skipped`; they stay pending until they are approved
individually.
The daemon never starts `gh auth login`; the CLI and Review UI launch it in
a user-visible terminal. Repository metadata uses `gh`'s `defaultBranchRef`
field.

The additive `POST /v1/context/cli` preserves the CLI's existing context
ranking, filters and untruncated results, with a full pending-candidate
count. If only the reminder lookup fails, the endpoint still returns the
memories with `pendingCandidateCount: null` and a safe `pendingReminderError`
(`code`, `safeMessage`, `diagnosticId`); the CLI prints context and warns on stderr
instead of hiding memories or implying an empty review queue.
`POST /v1/memories` preserves the UI's active-memory listing and
search behavior. Unfiltered listings without a limit include all active entries.
`GET /v1/memory/:id` returns a memory (including superseded entries) or
JSON `null`. Candidate requests accept `limit: null` for complete review
listings; existing omitted and numeric limits keep their previous meaning.
`POST /v1/export` accepts `preview: true` to render the same files using
the same confidentiality filters without writing anything.
`GET /v1/audit` accepts `order: "append"` for newest-appended-first
ordering before applying the limit. Omitted order (or `"timestamp"`) keeps
newest-timestamp-first ordering for existing callers.
`GET /v1/graph` returns project-scoped, privacy-filtered graph nodes and edges.
It accepts optional `search`, `entityKinds`, `relationshipTypes`, and `limit`
filters; the limit is capped at 500 nodes. Session nodes use opaque identifiers,
and source excerpts are included only when saved and are redacted before return.
`GET /v1/graph/entity` accepts an entity `kind` and `id`, and returns its
bounded detail, connected edges, and neighboring nodes or a safe not-found error.
Both operations are exposed through `OpenMembraneClient` and do not give the
Review UI direct storage access.

`POST /v1/graph/relationships` (`createRelationship`) accepts directed `source`
and `target` references (`kind`, `id`), a relationship `type`, a `rationale`
of at most 500 characters, and optional numeric `confidence` between 0 and 1
(default 1). It creates or updates a manual decision for that exact
source/target/type key. `POST /v1/graph/relationships/remove`
(`removeRelationship`) accepts `relationshipId` and optional `rationale`.
It accepts both stored relationship IDs and projected IDs returned by the graph.
Both return the durable manual relationship, including `projectId`, origin,
status, timestamps, and removal timestamp where applicable. Missing or
whitespace-only rationale is rejected for `conflicts_with` and `supersedes`
creation, override, and removal. Other types allow an empty rationale; omitted
removal rationale records "Removed by user."

Both mutation responses apply the same rationale redaction and private
source-session ID masking as graph reads, including removed records. Stored
evidence and audit explanations are not rewritten by response sanitization.
Removal validates both endpoints against the current privacy-filtered snapshot,
even when the supplied ID refers to a retained stored relationship. Missing,
secret-bearing, and legacy raw-session endpoints are rejected before any
relationship or audit mutation.

The project service validates graph endpoints against privacy-filtered project
entities, rejects self-links and secret-like text, and owns precedence and audit
behavior. Manual decisions, including removal tombstones, suppress system edges
with the same directed key; different types and reverse directions remain
independent. Inferred evidence is not deleted. Removing a projected provenance
edge retains a local derived evidence record. Every successful manual mutation
appends a `relationship_created` or `relationship_removed` audit event with
endpoints, type, rationale, status, confidence, and overridden stored evidence
IDs. These edits remain local even in GitHub Team mode and never change memory
or candidate lifecycle or publish a memory proposal.

The loopback review server binds one caller project and never forwards
browser-supplied project/storage routing overrides. Its API preserves
existing response shapes:

| Review UI route | Behavior |
| --- | --- |
| `GET /api/project` | Bound review project ID only (`{ projectId }`); no daemon token or storage paths |
| `GET /api/memories` | Active memories; `q`, `type`, `scope`, `limit` filters |
| `GET /api/memories/stale` | Stale review; optional `staleAfterMonths` |
| `GET /api/memories/:id` | Memory detail, or 404 |
| `PATCH /api/memories/:id` | Update content, type, scope, tags; optional `conflictResolution` with `resolution` and `conflictToken` |
| `POST /api/memories/:id/preview` | Contradictions an edit would introduce; saves nothing |
| `POST /api/memories/:id/supersede` | Supersede with optional reason/replacement ID |
| `GET /api/candidates` | Complete pending list |
| `PATCH /api/candidates/:id` | Edit a pending proposal: `runId` and `expectedUpdatedAt` plus at least one of `content`, `type`, `scope`, `reason`, `tags`; project fields are bound by the server |
| `POST /api/candidates/:id/approve` / `reject` | Individual review |
| `GET /api/candidates/conflicts` | Pending candidates that contradict active memories, with both sides |
| `POST /api/candidates/:id/resolve` | Decide one contradiction: `resolution`, `conflictToken`, `content` for a merge, optional `reason` |
| `POST /api/candidates/approve-all` / `reject-all` | Bulk review; approval includes skipped IDs/reasons and per-memory publication outcomes |
| `GET /api/audit` | Newest-appended audit entries, optional `limit` |
| `GET /api/diagnostics` | Diagnostics; `severity`, `code`, `limit` filters |
| `GET /api/graph` | Bounded graph; `search`, repeated `kind`/`relationshipType`, `limit` filters |
| `GET /api/graph/entities/:kind/:id` | Entity detail, connected edges and neighbors, or 404 |
| `POST /api/graph/relationships` | Create or override a manual relationship |
| `POST /api/graph/relationships/remove` | Remove a stored or projected graph link with a durable manual decision |
| `POST /api/export/preview` | Render only, regardless of a supplied preview flag |
| `POST /api/export` | Write generated files |

`POST /api/candidates/approve-all` returns `{ approved, skipped, outcomes }`.
`outcomes` preserves every entry in the daemon's `approved` array, including
the `kind`, rejection `message`, proposal metadata, or retry deadline when
present. The numeric `approved` count excludes terminal `kind: "rejected"`
publication outcomes; it includes published proposals and scheduled/deferred
retries, not just active memories. The review UI reports those categories
separately and exposes each outcome and skipped reason in the bulk result.
Single approval preserves the same publication fields under `memory`.
An HTTP 200 response is not by itself evidence that team publication succeeded.

Browser errors use `{ error: "<safe message>", code, diagnosticId }`;
daemon diagnostic IDs and HTTP failure statuses are preserved. Invalid UI inputs are rejected
before proxying. Unavailable daemons produce HTTP 503, not empty success
responses. The daemon bearer token stays in the server process and is
never exposed to browser JavaScript.
Unsaved editor drafts remain in browser memory across memory/stale-list
refreshes, including saves to other memories. They are not written to
browser storage and disappear when the page is closed or reloaded.
Host and Origin validation reject cross-site browser requests and
non-loopback Host values before any daemon request is sent.

## Project routing and lifecycle guarantees

Project requests normalize their absolute root before validating the
directory or deriving the default ID from its basename. Dot and parent
segments therefore do not split memory visibility or bypass root-ID validation.
On Windows, request paths must include a drive and root separator or a UNC
server/share. Drive-dependent rooted paths such as `\project` are rejected
for both `projectRoot` and `storageDir` instead of using the daemon's drive.
Storage queue keys also resolve dot segments before filesystem canonicalization,
matching the service's storage resolution. A symlink followed by `..` cannot
give concurrent writers to the same store different serialization queues.
Project requests default their ID to the project directory's basename,
never to the daemon's environment. Filesystem-root projects (`/` or a
Windows drive root) require an explicit non-empty `projectId`; omission
returns a diagnostic-bearing validation error before storage is opened.

`daemon.lock` in the run directory records the PID, OS process-start identity, instance identifier,
and endpoint. Exclusive creation prevents concurrent instances, live
locks refuse another `serve`, and stale locks are reclaimed at startup.
Process-start identity distinguishes an unrelated process reusing an old
PID from the actual owner, even if the live daemon is slow or its listener
is closed for cleanup. POSIX `ps` lookups use the C locale and UTC timezone,
so callers with different timezone settings derive the same identity.
Recovery guards use the same identity.
Linux zombie and dead process states are treated as exited, even while the
PID and start ticks remain visible until the parent reaps the process.
Legacy
published locks without process-start identity use authenticated
`/v1/daemon/identity` verification; a timeout is indeterminate and fails
with `DAEMON_OWNERSHIP_UNCERTAIN` without reclaiming the lock.
Legacy unpublished live-PID locks and recovery guards are protected by
a ten-second startup grace period. `stop` likewise verifies ownership
instead of terminating a PID.
Incomplete locks are treated as a startup in progress for ten seconds.
`status` reports an invalid lock as unavailable and records a safe local
diagnostic; `start` still launches the recovery path, which reclaims an
old malformed lock but preserves the ten-second startup grace period.
The bearer token is randomly generated on each startup. Shutdown closes
the listener, drains requests and retrieval-triggered retry work, closes
all cached project stores, and removes the lock, token, endpoint file,
and socket. Before closing the listener, the instance holds the recovery
election until its discovery cleanup finishes. A concurrent restart cannot
publish replacement files that the stopping instance would then delete.
An instance that has already lost its lock does not remove shared discovery.
`stop` uses an authenticated `POST /v1/daemon/stop` lifecycle
endpoint with JSON `{ "instanceId": "<expected UUID>" }` rather than
process termination, including on Windows. A replacement rejects a stop
request for the old instance with `DAEMON_INSTANCE_MISMATCH`, even if the
caller read the replacement's token during the transition.

Logs live in `~/.openmembrane/logs/daemon.log`, independently of
`OPENMEMBRANE_HOME`. Logs contain lifecycle events, safe failure codes,
and diagnostic IDs, not tokens, request content, raw errors, or GitHub
command output. Detached startup has ignored stdio. Logs and discovery
directories have owner-only access: POSIX directory mode `0700` and file
mode `0600`, or a Windows DACL restricted to the current user's SID.
Atomic discovery replacement retries transient Windows `EPERM`/`EBUSY`
errors for at most 775 milliseconds; persistent errors fail startup with
`DAEMON_PRIVATE_PUBLICATION` rather than weakening file permissions.
Unexpected listener errors record `DAEMON_LISTENER_ERROR` with a diagnostic
ID, drain work and clean up discovery, then fail the foreground lifecycle
rather than reporting a successful shutdown. Raw listener error details
are not written to the log.
The listener-error handler is installed before listening and remains active
through discovery publication. Failures before readiness or during startup
publication reject startup only after cleanup; they do not leave an
uncaught listener error or stale discovery files. Project requests during
publication receive `DAEMON_STARTING` instead of starting work before the
daemon is ready.
Initialization after lock acquisition is also covered by cleanup: a service
or server-factory exception closes any initialized service and releases the
lock, allowing another startup in the same still-running host process.
If shutdown cannot acquire its recovery guard, it still closes the listener,
drains in-flight work, closes stores, and attempts lock release. Shared
discovery files are not explicitly deleted without ownership protection.
Cleanup failures are aggregated in memory and reported with the safe
`DAEMON_CLEANUP_ERROR` diagnostic rather than leaving a live, unusable listener.

The protocol's `endpoints` map is the source of truth for HTTP methods,
paths, request/response Zod schemas, and project scope. `EndpointRequest`
and `EndpointResponse` derive TypeScript types from that map. Responses
match the service's JSON results, including GitHub Team publication and
retry state. Errors use `{ error: { code, safeMessage, diagnosticId } }`.
Health returns `{}` with no project data and requires no token.

## Request encoding

POST and PATCH send the complete validated request as JSON. GET sends it
as a single URL-encoded `input` query parameter containing JSON, with no
request body. The daemon must JSON-decode `input` before validating the
request. Health has no query parameters.

For routes containing `:id`, the client URL-encodes `candidateId` or
`memoryId` from the request. The ID remains in the JSON request too;
the daemon must reject a mismatch between the decoded route ID and that
field. This keeps schemas aligned with existing service operation inputs.

Every project-scoped request requires an absolute `projectRoot`, with
optional `projectId`, absolute `storageDir`, and `storageBackend`
(`json` or `sqlite`). Path existence is the daemon's responsibility.
The client defaults `projectRoot` to the caller's cwd, forwards
`OPENMEMBRANE_PROJECT_ID` and `OPENMEMBRANE_STORAGE_BACKEND`, and resolves
`OPENMEMBRANE_HOME` relative to the caller's project root into `storageDir`.
Explicit per-call fields take precedence over environment defaults.
These fields must not be replaced by the daemon's cwd/environment.
The daemon rejects relative, nonexistent, and non-directory project
roots before opening stores. Requests sharing a storage directory are
serialized to protect JSON indexes; unrelated project stores can run
concurrently. Queue and store-cache keys use filesystem-canonical paths
so symlink and case-insensitive filesystem aliases share the same store.
Explicit backend selection participates in the store cache.

GitHub Team commands run as the same OS user with `cwd` set to the
request's project directory. The daemon neither reads nor stores GitHub
credentials; the user's existing `gh` authentication applies. Missing or
unauthenticated `gh` produces a safe error with a diagnostic ID without
stopping the daemon; diagnostics and candidate rejection remain usable.
Other publication failures retain durable retry state and the existing
publication result shapes. Eligible retries run after successful rules,
context, or search responses, with the existing backoff and no scheduled
timers. Shutdown also drains this post-response work.

## Shared per-user endpoint resolution

Both daemon and client must use `resolveDaemonPaths` and
`resolveDaemonEndpoint` from the protocol package:

| Platform | Run directory | Endpoint |
| --- | --- | --- |
| macOS/Linux | `$XDG_RUNTIME_DIR/openmembrane`, otherwise `~/.openmembrane/run` | `daemon.sock` Unix socket |
| Windows | `~\.openmembrane\run` | `endpoint.json` containing `{"transport":"tcp","host":"127.0.0.1","port":<ephemeral-port>}` |

The bearer token is read from `token` in the same run directory on each
authenticated request. `OPENMEMBRANE_HOME` controls project storage, not
daemon discovery. The daemon must create its socket, token, and run
directory with owner-only access. Windows endpoint files and explicit
client overrides accept only `127.0.0.1`, never a remote network address.

## Client usage

```ts
import { OpenMembraneClient, createDaemonAutoLaunch } from "@openmembrane/client";

const client = new OpenMembraneClient({
  // Optional: the daemon executable is supplied by the integrating surface.
  autoLaunch: createDaemonAutoLaunch(process.execPath, [daemonEntryPoint, "serve"]),
});
await client.remember({ content: "Use standalone Angular components.", type: "coding_rule" });
const context = await client.getRelevantContext({ query: "Angular components" });
```

Named methods mirror the endpoint map; `client.call(name, input)` also
provides typed access to every operation. Endpoint/path, environment,
project-root, and timeout options support embedding and tests.

With no auto-launch hook, unavailable endpoints raise
`OpenMembraneClientError` with code `E_DAEMON_NOT_RUNNING`.
An opt-in hook starts a detached process with ignored stdio; the client
polls unauthenticated `/v1/health`, re-resolves the endpoint, and retries
after readiness. Concurrent startup attempts on one client share a
promise; cross-process single-instance coordination belongs to the daemon.
Default startup timeout is 10 seconds, poll interval 100 ms, and request
timeout 30 seconds. Request bodies are not replayed after timeouts or
connection resets because a mutation might already have been applied.

Token failures, malformed responses, and transport failures have distinct
client error codes. Remote safe errors retain their code, safe message,
diagnostic ID, and HTTP failure `status`; they do not trigger auto-launch.
