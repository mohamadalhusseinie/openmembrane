# OpenMembrane Architecture

OpenMembrane Core owns the memory engine. The daemon's in-process service owns
project-scoped operations and storage lifecycle; MCP, CLI, and the Review UI
are daemon-client access layers.

The current release runs in [Local Private mode](deployment-modes.md#local-private)
by default and also supports [GitHub Team mode](deployment-modes.md#github-team).
Self-Hosted Team and Managed Team are planned; their storage and sync mechanisms
are not part of the current architecture.

## Core Pipeline

```text
session transcript or summary
  -> pre-filter secrets and obvious unsafe content
  -> LLM-based memory candidate extraction
  -> rule-based validation
  -> sensitivity classification
  -> deduplication
  -> conflict detection
  -> auto-save / ask approval / reject
  -> local memory store
  -> MCP retrieval for future AI sessions
  -> optional static file export
```

## Current Package Layout

```text
apps/
  daemon/
  mcp-server/
  review-ui/

packages/
  core/
  storage/
  exporters/
  service/
  protocol/
  client/
  shared/
  adapter-hooks/
  adapter-opencode/
  adapter-claude-code/
  adapter-codex/
  adapter-vscode/
```

## Package Dependency Graph

```text
@openmembrane/shared        (no internal dependencies)
       ^
       |
@openmembrane/core          (depends on shared)
       ^
       |
  +----+----+
  |         |
storage   exporters         (both depend on core)
  ^         ^
  |         |
  +----+----+
       |
    service                 (owns project stores, operations and GitHub Team sync)
       |
  MCP / CLI / Review UI     (delegate business operations to service)
```

All packages are imported via path aliases: `@openmembrane/core`, `@openmembrane/storage`, `@openmembrane/exporters`, `@openmembrane/service`, `@openmembrane/shared`, `@openmembrane/extractor-llm`, and `@openmembrane/extractor-anthropic`.

`createOpenMembraneService()` provides `forProject({ projectRoot, projectId?, storageDir? })`
and `close()`. Project references use an explicit storage directory and ID first,
then `OPENMEMBRANE_HOME` / `OPENMEMBRANE_PROJECT_ID`, then
`<projectRoot>/.openmembrane` / the project directory name. Store sets are reused
by resolved storage directory and closed at shutdown. The service runs in-process;
it does not itself start a listener; the daemon hosts it.

## Daemon Architecture

```text
OpenCode / Claude Code / Codex / VS Code adapters, MCP clients, CLI, Review UI
                              |
                 @openmembrane/client (bearer token)
                              |
     Unix socket (macOS/Linux) or 127.0.0.1 TCP (Windows)
                              |
       apps/daemon -> packages/service -> packages/storage
```

- **Protocol:** versioned `/v1` HTTP contract in `@openmembrane/protocol`; see [Daemon Protocol](daemon-protocol.md).
- **Transport and auth:** owner-only Unix socket, or loopback TCP on Windows. Every request except the data-free health check carries a random per-startup bearer token from the private run directory. See [Security and Privacy](security-and-privacy.md).
- **Single writer:** only the daemon writes storage. Adapters, CLI, MCP and the review UI never open stores; storage imports are restricted to `packages/storage`, `packages/service`, `apps/daemon` and tests (`npm run check:storage-imports`).
- **Lifecycle:** `openmembrane serve|start|status|stop`; MCP and adapters auto-start it where documented.
- **Adapters** stay thin: they capture and retrieve; policy, redaction and extraction stay in the daemon.

## Package Responsibilities

`packages/core` owns:

- session ingestion
- memory extraction pipeline
- memory candidate classification
- policy checks
- redaction
- deduplication
- conflict detection
- recommendation logic
- approval and rejection logic
- diagnostics and typed errors

`packages/storage` owns:

- local memory persistence
- pending candidate persistence
- audit log persistence
- diagnostics log persistence
- JSON storage for the MVP

`packages/service` owns:

- project-scoped store construction and lifecycle
- memory ingestion, retrieval, review, approval, updates and exports
- GitHub Team collaboration and publication retries

`apps/mcp-server` owns:

- MCP tool registration
- tool input validation
- safe user-facing error responses
- delegation to the authenticated local daemon through `@openmembrane/client`
- lazy daemon auto-launch on the first MCP tool call and session nudges

`packages/exporters` owns:

- `AGENTS.md`
- `CLAUDE.md`
- `.github/copilot-instructions.md`
- `.cursor/rules/openmembrane.mdc`
- `docs/ai/project-memory.md`

`packages/shared` owns:

- IDs
- time helpers
- generic result types

## Extractor Boundary

LLM integration must stay behind an interface:

```ts
interface MemoryExtractor {
  extract(input: SessionInput): Promise<MemoryCandidate[]>;
}
```

Implementations:

- `MockMemoryExtractor` — deterministic regex-based extraction for testing
- `LlmMemoryExtractor` — production extractor supporting OpenAI and any compatible API endpoint (via `baseUrl`)
- `AnthropicMemoryExtractor` — extractor for Anthropic's Messages API

Future implementations:

- local model extractor
- enterprise/self-hosted extractor

The core must not hardwire a single LLM provider.

The extractor is used by CLI/daemon transcript ingestion and consented
repository bootstrapping. The primary `remember` tool bypasses extraction
entirely — the AI tool provides structured content directly.

Knowledge gate model review uses a separate boundary, `InvariantReviewer`, with
OpenAI-compatible and Anthropic implementations in the same provider packages.
It is opt-in, advisory, and not exposed to users yet; see
[Knowledge Gate](knowledge-gate.md#advisory-model-review).

### Repository bootstrap

The daemon-owned `RepositoryBootstrapService` previews a bounded set of eligible
files from the current working tree (the default) or, when explicitly chosen,
committed `HEAD` through `RepositoryScanner`. Working-tree discovery uses
`git ls-files` for tracked files and `--others --exclude-standard` for
untracked files, so nested `.gitignore`, `.git/info/exclude` and global
excludes apply; deleted or unreadable files are omitted. A custom OpenMembrane
storage directory inside the project root is excluded like `.openmembrane/`
(storage at the project root itself excludes every file, so nothing is scanned),
and untracked files are re-checked against current ignore rules immediately
before they are read for provider egress. Non-Git folders and
repositories without commits are reported as a `prerequisite` with guidance
and are never scanned. Evidence from modified or untracked files is marked
`uncommitted` with a content hash and no blame or PR attribution. The selected OpenMembrane project may be a repository root
or a nested monorepo component; Git snapshot paths are translated from the
component-relative preview paths without expanding the selected project scope.
Each plan binds the selected project-relative paths,
content hashes, source, snapshot, budget, project and extractor configuration
to a selection token. Acceptance requires both the current consent token and
the selection token. Working-tree content is re-read and hash-checked before
provider egress; changed selections must be previewed and confirmed again.
The service reuses the configured `MemoryExtractor`
with repository-specific prompts treating source as untrusted data and requiring
an exact, small supporting excerpt. The service validates that excerpt against
the redacted file. Repository chunking preserves original whitespace and
newlines rather than normalizing paragraph separators, so each chunk remains
an exact source substring. The service
resolves line coordinates itself, obtains Git blame metadata,
and optionally looks up associated merged PRs through `gh`. Provider-returned
paths, commit IDs, dates and PR guesses are never trusted.
Each finding must also classify its evidence as documented intent, observed
implementation, or inference. That classification is retained with provenance
and displayed during review; it describes the evidence, not stakeholder
agreement or verified requirements.

Candidates pass through `MemoryPipeline.processStructured` with `requireReview`.
This disables automatic saving and supersession without bypassing safety,
confidence or deduplication rules. Raw source and the transient excerpt are not
persisted. `source.repository` retains file/line coordinates, the scanned commit,
observation time, evidence-line commits/dates, merged PR references and explicit
history/lookup status. It also keeps an `evidenceHash` — a SHA-256 fingerprint
of the secret-redacted supporting lines — and `userEditedAt` once a user edits
the proposal or memory. Approval copies this provenance into the memory entry.
When candidates or memories are returned, `EvidenceFreshnessChecker` re-reads
the evidence file from the current project working tree (confined to the
canonical project root, refusing links, junctions, traversal and ineligible
files) and adds a response-only `evidenceFreshness` of `unchanged`, `changed`,
`missing` or `unavailable`. Freshness is never persisted. Both this checker and
the scanner's working-tree reads allocate at most the size cap plus one byte,
so a file growing after its size check cannot force an unbounded read.
User-rejected repository evidence has a durable disposition fingerprint over
the snapshot, location, evidence hash and content, so replaying the same
evidence does not resurrect it while changed file contents at the same
location are proposed again.
Proposals that contradict active memory need an explicit decision, like every
other candidate; see [Contradictions](#contradictions).

Each run receives a durable run ID, which lets the review UI filter its pending
proposals separately from the ordinary candidate queue. The service supports
explicit cancellation; an extractor's late result is discarded and completed
file results remain pending for review. A manual retry starts a new run over the
confirmed scope instead of resuming checkpoints; existing partial proposals
remain associated with the earlier run and pass through normal deduplication
and conflict checks. Users can also explicitly rerun a completed baseline;
successful reruns do not consume the bounded failure-retry allowance. Each provider response is capped
at 2,048 output tokens. Standard and explicitly confirmed expanded attempts
are bounded to 400/800 candidate outputs and 5/10 minutes, respectively, and
allow no more than three retries after failure. The UI polls durable file checkpoints
while extraction is active; a time or output limit leaves partial proposals
pending and reports the reason instead of implying a complete scan.

The local bootstrap state is keyed by project ID, canonical project root and
memory backend under `bootstrap/`. Root aliases share the same service instance,
consent and checkpoints; Windows path identities are case-normalized. JSON and
SQLite databases have separate scan lifecycles, so switching backends cannot
reuse another database's checkpoints or interrupt its scan. It persists consent,
snapshot, selected source and paths, content hashes, budget, processed-file
checkpoints and counts. Bounded run summaries (outcome, coverage and candidate
counts, limits, timestamps and a selection fingerprint, but no paths, source,
prompts or responses) are kept per project root in
`bootstrap/runs/<scope-hash>.json` for JSON or the `bootstrap_runs` table for
SQLite, pruned to the newest 50 runs. Provider failures are classified into
distinct outcomes (rate limit, timeout, unsupported capability, invalid output,
provider error) from sanitized error metadata. The request awaits the bounded
scan, but provider calls and the scan's Git reads run outside the daemon store queue.
Admission, restart reconciliation, candidate persistence, diagnostics and
checkpoints are serialized with other store operations so retrieval, status and
review remain available during extraction without concurrent JSON writes. Sanitized provider diagnostics are buffered and flushed
through that queue before successful or failed extraction returns.
After a crash, bootstrap restores the terminal outcome from the current record
if history still shows it as running. Runs without a terminal record become
`interrupted` and require explicit retry, never an automatic rescan.
Successful initial scans are not repeated; declined consent leaves
session capture unchanged. Limits, setup and attribution caveats are documented
in [Existing project bootstrap](../README.md#existing-project-bootstrap); the
end-to-end user workflow is in [Onboarding an Existing Project](repository-bootstrap.md).
In GitHub Team mode, `sharedMemory` drops the `source` provenance before
publication, so bootstrap evidence and run state remain in the local store.

## Memory Candidate Schema

Each extracted candidate should include:

- `id`
- `projectId`
- `type`
- `content`
- `scope`
- `confidence`
- `sensitivity`
- `source`
- `reason`
- `recommendedAction`
- `tags`
- `createdAt`
- `updatedAt`
- `rejectionReason` (optional) — set when the candidate is rejected; describes why
- `duplicateOf` (optional) — ID of the existing memory this candidate duplicates
- `conflictWith` (optional) — IDs of memories this candidate contradicted when it was queued. Review recomputes them

Memory types:

- `project_fact`
- `coding_rule`
- `architecture_decision`
- `known_gotcha`
- `testing_rule`
- `deployment_rule`
- `security_rule`
- `forbidden_pattern`
- `domain_knowledge`
- `session_summary`

Recommended actions:

- `auto_save`
- `ask_user`
- `reject`

Sensitivity values:

- `public`
- `internal`
- `confidential`
- `secret`

Confidence values:

- `low`
- `medium`
- `high`

Scopes:

- `global`
- `frontend`
- `backend`
- `database`
- `deployment`
- `testing`
- `security`
- `tooling`
- `unknown`

## Memory Source

The `source` field on candidates and entries uses the `MemorySource` interface:

- `kind`: `"session"` | `"manual"` | `"import"` | `"system"`
- `sessionId` (optional): source session identifier
- `tool` (optional): AI tool or adapter name that produced the session
- `excerpt` (optional): relevant excerpt from the source session
- `transcriptHash` (optional): hash of the source transcript for deduplication

## Memory Entry

A `MemoryEntry` is the persisted form of an approved memory. While `MemoryCandidate` is the pipeline's working type (extracted, classified, recommended), `MemoryEntry` is what gets saved to the memory store after approval.

Key differences from `MemoryCandidate`:

- `sensitivity` excludes `"secret"` — secrets can never be saved
- `status`: `"active"` | `"superseded"`
- `approvedAt`: timestamp when the candidate was approved
- `supersededBy` (optional): ID of the replacement memory
- `supersededAt` (optional): timestamp when this memory was superseded
- No `recommendedAction`, `rejectionReason`, `duplicateOf`, or `conflictWith` — these are pipeline-only fields

Conversion from candidate to entry is handled by `memoryEntryFromCandidate()` in `packages/core`.

## Decision Rules

Auto-save only low-risk, high-confidence facts such as:

- detected framework
- detected test command
- clear project convention explicitly stated by the user
- obvious non-sensitive project rule

Ask approval for:

- architecture decisions
- security rules
- workflow rules
- broad coding conventions
- memory that may affect many future AI outputs
- memory that contradicts existing memory (always, whatever its type or confidence)

Reject:

- secrets
- credentials
- private keys
- raw database URLs
- raw access tokens
- unverified guesses
- temporary logs
- temporary stack traces
- large raw code blocks
- generic advice
- emotional commentary
- failed attempts without durable lessons

## Memory Approval Service

`MemoryApprovalService` in `packages/core` handles the approve/reject workflow for pending candidates.

**Approve** (`approve(projectId, candidateId)`):

1. Finds the pending candidate by ID.
2. Blocks if the candidate is classified as `secret` sensitivity.
3. Runs `SecretDetector.containsSecret()` on the content as a safety net.
4. Checks for duplicates via `Deduplicator.findDuplicate()`.
5. Refuses with `MEMORY_CONFLICT` if the candidate contradicts an active memory.
6. Converts the candidate to a `MemoryEntry` via `memoryEntryFromCandidate()`.
7. Saves the entry, removes the candidate from pending, and logs a `memory_saved` audit event.

Approval never retires another memory. That needs a decision on the
contradiction.

**Reject** (`reject(projectId, candidateId, reason?)`):

1. Finds the pending candidate by ID.
2. Removes the candidate and logs a `candidate_rejected` audit event. Secrets in
   the reason are redacted first.

## Contradictions

`ConflictDetector` compares a text with the active memories of the project
that have the same scope, or where either side is `global`. It knows a few sets of
alternatives (Angular, React, Vue, and Svelte; npm, pnpm, Yarn, and Bun; tabs and
spaces; Docker and bare metal; runtime environment and compile time), different
Node.js versions, and a negated version of a similar statement. Other
contradictions are not recognized. A match is a reason to ask, not proof that one
side is wrong.

The pipeline queues a contradicting candidate for review even if its type and
confidence would allow saving it automatically or reject it, and it does not treat a nearly
identical text as a duplicate when it contradicts the saved one. The saved
memory stays active meanwhile.

`MemoryConflictService` lists these candidates and applies one decision:

| Resolution | New candidate | Contradicted memories |
| --- | --- | --- |
| `keep_existing` | Rejected, with an optional reason | Unchanged |
| `replace_existing` | Saved | Superseded |
| `merge` | Saved with the supplied `content` | Superseded |
| `keep_both` | Saved | Unchanged |

If an earlier decision saved the candidate but could
not finish, `keep_existing` is refused: repeat the earlier decision, then edit or
remove the saved memory if needed.

There is no operation for deferring: a candidate without a decision stays
pending and listed.

- **Decisions apply to what was shown.** Each listed contradiction carries a
  `conflictToken` over the candidate and the contradicted memories, including
  everything a reviewer can change, such as tags and reason. If either changed in the meantime, the decision is refused and has to be made again.
- **Safety checks still apply.** Candidates classified as secret can only be
  rejected. Merged text passes the same secret, policy, and duplicate checks as
  an edited proposal, keeps the highest sensitivity of all sides, and is refused
  if it contradicts yet another memory. An existing memory takes the place of the
  accepted text only if it says exactly the same and is at least as sensitive.
- **Bulk approval skips contradictions** and reports them.
- **Every decision is audited** as `conflict_resolved`, next to the usual
  `memory_saved`, `candidate_rejected`, and `memory_superseded` events. It is
  recorded before anything is saved, superseded, proposed to a team, or removed,
  so if recording fails, the decision can be repeated. The event also marks the
  original proposal as handled: processing the same session again does not bring
  it back after a merge.

If a merge is interrupted, the candidate stays pending with the merged text, and
stays listed until every memory it replaces is superseded, also if the candidate
is edited meanwhile. If the memory that an interrupted decision saved was edited
or superseded since, that change wins: repeating the decision is refused with `MEMORY_CONFLICT`.
Edit or supersede the saved memories directly, then reject the candidate.

Editing a saved memory (`updateMemory`) runs the same check. Contradictions that
were there before are asked about again only if the edit changes the text, or if
an interrupted replacement left them behind. Such an edit is refused with
`MEMORY_CONFLICT` unless it carries `replace_existing` or `keep_both` with the
token from `previewMemoryUpdate`. To keep the other memory, do not save the edit;
to merge, save different content.

In GitHub Team mode, accepted text becomes a pull request, and replaced memories
are proposed for removal in the same pull request. They stay active until it is
merged. Edits and removals apply only to the version you saw; see
[Proposals](github-team-reference.md#proposals). Listing contradictions reads
local state only; teammates' changes are imported by normal retrieval.

## Memory Policy

`MemoryPolicy` in `packages/core` defines configurable thresholds for the policy engine:

- `maxContentLength`: maximum allowed content length (default: `1000`)
- `maxRawCodeBlockLength`: maximum raw code block length before rejection (default: `500`)
- `autoSaveTypes`: memory types eligible for auto-save: `project_fact`, `coding_rule`, `testing_rule`
- `askUserTypes`: memory types that require user approval: `architecture_decision`, `known_gotcha`, `deployment_rule`, `security_rule`, `forbidden_pattern`, `domain_knowledge`, `session_summary`

The `PolicyEngine` combines `SecretDetector`, `NoiseFilter`, and `SafetyFilter` to produce a `PolicyCheck` with `allowed`, `sensitivity`, and `violations` fields.

## Audit And Diagnostic Schemas

Audit event types:

- `session_ingested`
- `candidate_extracted`
- `memory_saved`
- `candidate_queued`
- `candidate_rejected`
- `candidate_updated` (a pending repository proposal was edited before review)
- `memory_superseded`
- `conflict_resolved` (a decision on a contradiction: `resolution`, `conflicts`, `candidateId`, `memoryId`)
- `memory_updated`

Each `AuditEvent` includes `id`, `projectId`, `type`, `entityId` (optional), `createdAt`, and `details` (optional).

Diagnostic severity values:

- `debug`
- `info`
- `warning`
- `error`

Each `DiagnosticEvent` includes `id`, `projectId`, `severity`, `code`, `message`, `operation` (optional), `source` (optional: `"core"` | `"storage"` | `"mcp-server"` | `"exporter"` | `"adapter"`), `entityId` (optional), `createdAt`, and `details` (optional).

## MCP Tool Surface

Current tools:

- `remember` — save structured memory directly (primary path, no server LLM needed)
- `get_project_rules`
- `get_relevant_context`
- `search_memory`
- `list_memory_candidates`
- `approve_memory_candidate`
- `reject_memory_candidate`
- `list_memory_conflicts`
- `resolve_memory_conflict`

Exactly nine tools are registered. Maintenance and transcript ingestion stay
on daemon endpoints and the CLI/review UI, not in every AI session's tool
descriptions. See [MCP migration](mcp-migration.md) for replacements.

The `remember` tool uses `processStructured()` to bypass the extraction step and feed pre-structured candidates directly into the classification/policy/dedup/conflict pipeline.

Retrieval refreshes GitHub Team state when configured, then searches only active,
approved memories for the current project. Scope, type, and tag eligibility is
applied before relevance ranking; the requested limit is applied afterward.
`get_relevant_context` returns ranked grounding with conflict annotations and
the pending-candidate count, while `search_memory` returns a matching memory
array. Pending and superseded entries are never part of the retrieval set.
The connected AI client decides how to use this grounding when generating its
answer; stored memories cannot override system or user instructions. Retrieval
is local and deterministic without external model calls.

Candidate admission (`searchEntries()`) and reranking (`scoreEntry()`) share one
normalization in `packages/core/src/ranking/lexicalNormalization.ts`, used by
both the JSON and SQLite stores:

- Text is lowercased, NFC-normalized, and split into Unicode letter/number
  tokens. Runs in scripts written without spaces (Chinese, Japanese, Thai, and
  similar) become overlapping character pairs, so a single-character query in
  those scripts only matches a standalone character. A run joined to another
  word by `-` or `_` (`ci-テスト`) follows the compound rule below.
- English plural, `-ing`, and `-ed` endings are folded (`secrets` matches
  `secret`). Words without such an ending keep their spelling, so `stripe` does
  not match `strip`. Other languages and tokens containing digits are matched unfolded.
- `-` and `_` compounds match as a whole and by part: `commit` finds
  `pre-commit`, and `deployment` finds the `deployment_rule` type. A compound in
  the query needs the whole compound or all of its parts, not just one.
- Common English function words do not admit candidates unless the query
  contains nothing else. They still count toward ranking.

A query without any letters or digits matches every eligible memory. Exact
scope, type, and tag filters are not normalized. Synonyms and paraphrases remain
misses, measured in the [retrieval evaluation](retrieval-evaluation.md). Vector
search is not implemented; the
[vector search evaluation](design/vector-search-evaluation.md) allows optional
local embeddings only if a predefined, measurable adoption gate passes.

MCP is the main tool-facing access layer for the MVP, but it is not the entire product.

## Static Fallback Files

Static files exist for compatibility with tools that cannot use MCP. They are fallback outputs, not the main workflow.

Exporters exclude `confidential` memory by default because generated instruction files may be committed to source control.

Static exports are distinct from GitHub Team sync. They create local
files and do not implement the team mode's approved-memory-only, one-pull-request-per-memory workflow. See [Deployment Modes](deployment-modes.md).

## Future Adapters

Adapters should be thin and tool-specific:

- Codex adapter
- OpenCode plugin
- VS Code extension
- Cursor integration
- Claude Code integration

Adapters should collect session summaries or transcripts and send them to OpenMembrane Core. They should not contain memory policy logic.
