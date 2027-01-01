# OpenMembrane

OpenMembrane is the intelligent membrane for AI coding memory. It autonomously reads and learns from your coding sessions — you never have to tell it what to save. It selectively absorbs project knowledge, blocks secrets, filters noise, catches contradictions, and persists only what matters.

No manual effort. No data leaves your machine unless you choose it. Safe, private, and trustworthy by design.

## Table of Contents

- [Installation](#installation)
- [Configuring Your AI Tool](#configuring-your-ai-tool)
  - [Claude Desktop](#claude-desktop)
  - [Claude Code](#claude-code)
  - [Codex](#codex)
  - [VS Code / GitHub Copilot](#vs-code--github-copilot)
  - [Cursor](#cursor)
  - [OpenCode](#opencode)
- [Automatic Memory Capture](#automatic-memory-capture)
- [Deployment Modes](#deployment-modes)
- [Environment Variables](#environment-variables)
- [MCP Tools](#mcp-tools)
- [Architecture](#architecture)
- [Diagnostics And Errors](#diagnostics-and-errors)
- [Static Fallback Files](#static-fallback-files)
- [Development](#development)
- [Documentation](#documentation)

- **Zero-effort** — learns from sessions automatically, no commands or prompts needed
- **Secure by default** — secrets are detected and rejected before they ever reach storage
- **Self-managing** — deduplicates, finds contradictions, and filters noise on its own; you decide which side of a contradiction is right
- **Local Private by default** — memory is stored locally in git-ignored `.openmembrane/`
- **Tool-agnostic** — dedicated adapters for OpenCode, Claude Code, Codex and VS Code/Copilot, plus MCP for Cursor, Claude Desktop and others

## Installation

Install and run the MCP server with npx (requires Node.js >= 18):

```sh
npx openmembrane
```

Or install globally:

```sh
npm install -g openmembrane
openmembrane
```

No cloud account is required for the default Local Private mode, which stores
memory locally in git-ignored `.openmembrane/`.

The local daemon has explicit lifecycle commands:

```sh
openmembrane serve   # foreground
openmembrane start   # detached
openmembrane status
openmembrane stop
```

Bare `openmembrane` and `openmembrane mcp` both launch MCP stdio.
CLI data commands and the review UI use the authenticated local daemon.
Run `openmembrane start` first; these surfaces report an error if the daemon
is unavailable and never fall back to opening stores themselves. MCP uses
the same client and auto-starts the daemon on the first tool call, then
reuses it across calls and sessions. Listing tools does not start it. See
[Daemon Protocol](docs/daemon-protocol.md) for transport, authentication,
and per-project request settings.

### CLI and local review

Run these commands from your project directory. `--project <id>` overrides
`OPENMEMBRANE_PROJECT_ID`; `OPENMEMBRANE_HOME` selects project storage, not
the per-user daemon endpoint.

```sh
openmembrane ingest --file session.txt --tool codex
openmembrane ingest --stdin --tool claude-code --session-id session-123
openmembrane context --query "deployment rules" --output markdown
openmembrane candidates list --output json
openmembrane candidates approve <id>
openmembrane candidates reject <id> --reason "Obsolete"
openmembrane candidates approve-all
openmembrane candidates reject-all
openmembrane candidates conflicts --output json
openmembrane candidates resolve <id> --resolution replace_existing --conflict-token <token>
openmembrane memory update <id> --content "Updated project rule" --preview
openmembrane memory update <id> --content "Updated project rule"
openmembrane memory supersede <id> --reason "Replaced" --replacement-id <new-id>
openmembrane memory stale --stale-after-months 6
openmembrane export --targets agents,claude --preview
openmembrane export --targets agents,claude --output-dir generated
openmembrane diagnostics --severity warning --limit 100
openmembrane audit --limit 100
openmembrane team connect
openmembrane team configure --owner my-team --repo private-memory
openmembrane team status
openmembrane team proposals
openmembrane gate approve <memory-id> --paths "src/**"
openmembrane gate approve <memory-id> --enforceable --paths "src/**" --companion-paths "docs/**"
openmembrane gate revoke <rule-id> --reason "Obsolete"
openmembrane gate validate --ref <base-sha>
openmembrane check-pr --base origin/main
```

`openmembrane team connect` is an interactive, guided GitHub.com setup. It
checks that `gh` and `git` are installed, offers to run
`gh auth login --hostname github.com --web` (only with your consent), lists
your private repositories with search and paging (or accepts `owner/name` or a
GitHub URL with `--repo`), validates the selection, shows what `gh`
authentication implies, and connects only after confirmation. Replacing an
existing team repository needs a second confirmation and detaches memories
imported from the previous repository. It reports **Connected** only after a
fresh status check confirms the selected repository, and reports shared memory
as pending until a memory proposal is merged. It refuses to run
without a terminal; scripts should keep using `team configure`. The Review
UI's **Team repository** view offers the same flow, opening `gh auth login`
in a separate terminal window so OpenMembrane never handles the credentials.

All data commands support `--output text|json|markdown`. Ingest defaults to
JSON for compatibility; the others default to text. `openmembrane --help`
lists command-specific filters and options. Bulk approval skips candidates
that cannot be approved, including secrets, and reports each skipped ID.
GitHub Team mutations report publication/retry state rather than implying
that an unmerged proposal is already active.

`gate` commands manage the committed PR knowledge gate snapshot
(`openmembrane/knowledge-gate.json`). Memories enter it only through explicit
`gate approve`; rules are advisory unless approved with `--enforceable` and a
verifiable assertion (forbidden text, a required companion change, or a
forbidden import). `gate validate` reads the snapshot (optionally from a
pinned git revision) without the daemon and exits `0` when valid, `1` when
invalid, and `2` when absent. `check-pr` evaluates the current branch against
the snapshot approved on the base branch, also without the daemon, a GitHub
account, or an external model. It exits `0` when no enforceable rule is
violated (advisory findings never fail it), `7` on a violation, and `5` when it
could not evaluate the change. `--review-with` opts in to unverified model
suggestions for advisory rules, which sends those rules and redacted diffs to the
provider you name. `--github-check` opts in to publishing the result as a check on
the pull request from GitHub Actions. `gate feedback` records wrong findings and
limited, expiring exceptions. See [Knowledge Gate](docs/knowledge-gate.md).

From this repository, `npm run review-ui -- --no-open` starts the loopback
review UI. The **Overview** identifies the current project and shows proposals
awaiting review and active memories not updated in six months. Unavailable data
is reported separately from an empty queue; use **Try again** or **Refresh view**
to retry. Overview and Review queue share the navigation badge; only the latest
queue request may update its count or unavailable state, including after a review
decision. A memory edit, retirement, or graph review that finishes while Overview
is visible also refreshes its attention counts.

Open the **Review queue** to read each proposal, its explanation (when available),
sensitivity, and suggested action. Approve useful knowledge or reject a proposal
with an optional reason. Secret proposals cannot be approved. **Bulk review
actions** apply to the entire queue and ask for confirmation; bulk approval skips
ineligible proposals. GitHub Team approval can still require publication and merge
before the knowledge becomes active.
Approval results distinguish locally saved memories, published team proposals,
scheduled/deferred publication retries, and terminal publication failures.
Publication failures remain visible until dismissed; terminal failures include
the rejection reason and explicitly state that no retry is scheduled. After
bulk approval, expand **Bulk review result** for every memory outcome and
skipped-proposal reason. Terminal publication failures do not count as approved.

**Saved memories** shows full memory text with search and type/scope filters
(up to 200 matches). Select **Review or edit** to change a memory; expand
**Retire this memory** to supersede it and optionally identify its replacement.
**Older memories** defaults to six months and lets you change that interval;
age is a review prompt, not proof that a memory is incorrect.
**Knowledge graph**, **Activity history**, and **Diagnostics** retain exploration
and troubleshooting tools. The graph provides 2D and list views with optional 3D
exploration; all modes share graph data, filters, selection, and inspector state.
Activity and diagnostics show the latest 100 matching records. **Export files**
supports preview and write; preview never writes files, and confidential memories
are excluded unless you explicitly opt in.
Refreshing Activity history, Diagnostics, or Older memories ignores responses
from older requests, including obsolete errors, so the latest request wins.

To preview the graph without connecting a daemon or project memory store, run
`npm run preview:graph -- 61327` and open `http://127.0.0.1:61327/`. This
loopback-only fixture contains 500 synthetic nodes and 1,000 relationships;
graph mutations are disabled.

## Configuring Your AI Tool

Pick the integration for your tool. OpenCode, Claude Code and Codex adapters
capture sessions through the local daemon; retrieval and stored-memory egress
to the model provider require the opt-ins described in each guide (Claude Code
and Codex also need separate MCP setup for retrieval). VS Code cannot capture
ordinary Copilot chats automatically: use explicit export capture, or opt-in
auto-save for the extension's own participant exchanges. MCP is the fallback for
tools without an adapter. The CLI is required for every integration except VS
Code, whose extension bundles it (`npm install -g openmembrane`).

| Tool | Integration | Setup guide |
|------|-------------|-------------|
| OpenCode | `@openmembrane/adapter-opencode` plugin | [OpenCode setup](docs/setup/opencode.md) |
| Claude Code | `@openmembrane/adapter-claude-code` hooks | [Claude Code setup](docs/setup/claude-code.md) |
| VS Code / GitHub Copilot | VS Code extension | [VS Code setup](docs/setup/vscode-copilot.md) |
| Codex | `@openmembrane/adapter-codex` hooks | [Codex setup](docs/setup/codex.md) |
| Cursor | MCP config (fallback) | [Cursor setup](docs/setup/cursor.md) |
| Claude Desktop | MCP config (fallback) | [below](#claude-desktop) |

The MCP server runs over stdio and auto-starts the daemon on its first tool
call. Add it to your AI tool's MCP configuration:

### Claude Desktop

Edit `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "openmembrane": {
      "command": "npx",
      "args": ["openmembrane"]
    }
  }
}
```

### Claude Code

```sh
claude mcp add openmembrane -- npx openmembrane
```

### Codex

For automatic session capture with native hooks and startup retrieval
instructions, follow [Codex setup](docs/setup/codex.md):

```sh
npm install -g openmembrane
npx @openmembrane/adapter-codex install
```

Restart Codex and review/trust the hook with `/hooks`. MCP retrieval is
configured separately and requires explicit permission for stored-memory egress.

### VS Code / GitHub Copilot

The [VS Code extension](packages/adapter-vscode/README.md) bundles the CLI,
starts the local daemon and registers MCP retrieval without manual configuration.
It also adds `@openmembrane /rules`, `/recall`, `/review`, candidate review,
export and diagnostics commands, and explicit chat export capture. Stable
VS Code APIs do not expose all Copilot sessions; opt-in auto-save covers only
the extension's own participant exchanges.
See [VS Code setup](docs/setup/vscode-copilot.md) for VSIX installation.

Alternatively, add to `.vscode/mcp.json` in your project:

```json
{
  "servers": {
    "openmembrane": {
      "command": "npx",
      "args": ["openmembrane"]
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` in your project:

```json
{
  "mcpServers": {
    "openmembrane": {
      "command": "npx",
      "args": ["openmembrane"]
    }
  }
}
```

### OpenCode

For automatic session capture and opt-in context injection, follow
[OpenCode plugin setup](docs/setup/opencode.md). It covers installation,
explicit consent to send stored memory to OpenCode's model provider, extraction
configuration, and uninstall instructions.

For optional MCP tools, add to `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "openmembrane": {
      "type": "local",
      "command": ["npx", "-y", "openmembrane"]
    }
  }
}
```

See [`.opencode/INSTALL.md`](.opencode/INSTALL.md) for detailed setup including
global instructions and development-from-source configuration.

## Automatic Memory Capture

Adding the MCP server gives your AI tool access to OpenMembrane's tools. To
ensure the AI uses them automatically — loading project memory at session start
and saving durable knowledge as it's discovered — add a global instruction file.

Create `~/.config/openmembrane/instructions.md` with instructions for the AI to:

- Call `get_project_rules`, `get_relevant_context`, and `list_memory_candidates`
  at the start of each session.
- Use `approve_memory_candidate` or `reject_memory_candidate` after the
  developer decides what to retain. If a candidate contradicts a saved memory,
  show both sides from `list_memory_conflicts` and apply the developer's choice
  with `resolve_memory_conflict`.
- Call `remember` proactively when durable knowledge is discovered, providing
  structured content and a type (e.g., `coding_rule`, `known_gotcha`,
  `architecture_decision`). No API key needed.

Then wire the file into your tool's global configuration:

| Platform | Global instruction mechanism |
|----------|------------------------------|
| **OpenCode** | `"instructions": ["~/.config/openmembrane/instructions.md"]` in `~/.config/opencode/opencode.json` |
| **Claude Code** | Append to `~/.claude/CLAUDE.md` |
| **Codex** | Adapter-managed section in `~/.codex/AGENTS.md` |
| **Cursor** | Add to Rules for AI in Cursor Settings |
| **VS Code / Copilot** | Create `~/.copilot/instructions/openmembrane.instructions.md` with `applyTo: "**"` |

See the platform-specific setup guides in [`docs/setup/`](docs/setup/) for
detailed instructions.

Alternatively, run `openmembrane export` from any project to generate
per-project instruction files (AGENTS.md, CLAUDE.md, etc.) that include both
usage instructions and stored memories.

## Existing project bootstrap

For a step-by-step walkthrough of the full onboarding workflow, including
GitHub Team boundaries and Review UI accessibility, see
[Onboarding an Existing Project](docs/repository-bootstrap.md). This section is
the reference for setup, flags, outcomes and exit codes.

OpenMembrane can propose knowledge from an existing project's committed code
and documentation, including implemented business constraints, architecture,
and explicit conventions. The first MCP rules/context retrieval includes a
scan invitation until you accept or decline. The AI should surface this once,
not consent on your behalf. In the review UI, open **Overview > Understand the
existing project** to see the extraction destination and allow or decline
the scan. Declining is persisted and does not disable ordinary session memory.

Bootstrap requires an explicitly configured, enabled LLM extractor in the
daemon. A local OpenAI-compatible model is supported; the deterministic fallback
cannot analyze arbitrary code. An already-running daemon must be restarted to
adopt extraction configuration changes. Scan consent is separate from configuring
a provider: allowing it authorizes sending selected, redacted files to the
displayed destination. Scans read the current working tree by default: eligible
tracked files with any uncommitted edits, plus non-ignored untracked files that
are listed but only scanned when you explicitly select them. Committed `HEAD`
content is an explicit opt-in (`--source snapshot`). A content-bound preview
shows the paths and size/token estimate before scanning. GitHub PR lookup is a
separate, optional opt-in.

Bootstrap requires the project folder to be inside a Git repository with at
least one commit, because Git applies the ignore rules. For a non-Git folder or
a repository without commits, status reports `canScan: false`, a `prerequisite`
(`git_repository` or `initial_commit`) and guidance such as running `git init`
and committing the files to analyse; nothing is discovered or scanned, and
OpenMembrane never falls back to scanning every file in the folder.

Run the CLI from the Git repository root or from a component subdirectory in a
monorepo; selection and file previews stay relative to that project directory:

```sh
openmembrane start
openmembrane bootstrap status --output json
openmembrane bootstrap plan --files README.md,src/rules.ts
openmembrane bootstrap accept --consent-token <token-from-status> --selection-token <token-from-plan> --files README.md,src/rules.ts
# Optionally add --lookup-pull-requests for GitHub commit/PR metadata.
openmembrane candidates list --output json
```

Add `--source snapshot` to `status`, `plan` and `accept` to analyse committed
`HEAD` instead; consent and selection tokens are bound to the chosen source.
Evidence from modified or untracked working-tree files is marked as
uncommitted and identified by its SHA-256 content hash; no Git blame, commit or
PR attribution is claimed for it. Unmodified tracked files keep their Git
history. The standard budget is 100 files, 64 KiB per file and
1 MiB total, up to 400 candidate outputs and 5 minutes per attempt;
`--budget expanded --confirm-expanded-budget` opts into limits of 200 files,
128 KiB per file, 4 MiB total, 800 candidate outputs and 10 minutes per attempt.
Each provider response is capped at 2,048 output tokens. Up to three explicit
retries are allowed after failure, and partial proposals remain reviewable when
a time or candidate limit is reached. Successful manual reruns do not use that
retry allowance. After acceptance, use
`openmembrane bootstrap status` to read the run ID and then
`openmembrane bootstrap cancel --run-id <run-id>` to cancel an active scan.
Bootstrap proposals stay pending until reviewed; the review UI offers a link
to the current run's proposals without mixing them with the rest of the queue.

`bootstrap decline` persists a refusal. After a failure, previous decline, or
completed run, use `bootstrap retry` with fresh consent and selection tokens
from status and plan to start a new, bounded run. A retry reprocesses the confirmed scope and
deduplicates against existing pending and active knowledge; partial proposals
from the previous run remain reviewable under their original run ID. Tokens
bind consent to the current commit and
extraction destination and bind the selected source/files to their preview.
A successful initial scan is not repeated automatically. A client timeout does
not itself cancel daemon work; explicitly cancel with the run ID when needed.

`openmembrane bootstrap runs [--limit <n>] [--run-id <id>]` lists recent scan
runs, newest first. Each run reports a distinct outcome (for example
`findings`, `no_findings`, `all_filtered`, `partial`, `missing_provider`,
`unsupported_capability`, `consent_refused`, `no_eligible_files`,
`unreadable_files`, `changed_files`, `invalid_provider_output`, `rate_limited`, `timeout`,
`provider_error`, `budget_exhausted`, `cancelled` or `interrupted`), file
coverage (planned, analysed, skipped, failed, excluded with reason counts) and
candidate counts (extracted, pending, conflicts, duplicates, filtered). Status
also reports the latest outcome and how much repository knowledge already
exists, so you can tell whether a project has a baseline before rescanning.
If none of the selected files can be read, the run fails as `unreadable_files`.
If some are unreadable but others are analysed, the run completes as `partial`.
A confirmed change to selected working-tree content stops the scan as `changed_files`.
Run history survives daemon restarts, keeps the newest 50 runs per project
root and database, and never stores file paths, source, prompts or provider
responses. The review UI shows the same outcome and scan history.

Bootstrap commands are non-interactive and safe in CI, editor tasks, and other
shells without a TTY: they never prompt, open a browser, or start the daemon.
Consent and expanded budgets are given only through flags; when one is missing
the command exits with code `3` and an actionable message before anything is
scanned or sent. Use `--output json` for scripting: `status` returns
`state`, `canScan`, `consentToken` and `extractionDestination`; `plan` returns
`selectionToken`, the selected files and budget; `accept`/`retry` return the
run status with `runId` and `state`. Errors are written to stderr as
`{"error":{"code","message","diagnosticId","exitCode"}}`.

| Exit code | Meaning |
| --- | --- |
| `0` | Success (including `status`, `decline`, and `cancel`) |
| `1` | Unexpected failure, including a request timeout; check status before retrying |
| `2` | Invalid usage, invalid request, or a request refused by policy |
| `3` | Consent or confirmation required (missing/stale token or unconfirmed expanded budget) |
| `4` | Prerequisite unavailable (daemon not running, no committed Git snapshot, no enabled extractor) |
| `5` | Partial completion: the scan reached a time or output limit, completed with `skippedFiles` above zero, or `candidates approve-all` skipped candidates; results are still printed |
| `6` | The repository scan was cancelled; partial proposals remain pending |

Snapshot scans read a fixed `HEAD` without modifying working files, fetching
history, or traversing submodules. Working-tree scans include only selected
tracked or non-ignored untracked files; deleted tracked files are omitted.
Untracked files are filtered with Git's standard exclusions (`.gitignore` files
at every directory level, `.git/info/exclude` and the configured global
`core.excludesFile`). The standard budget examines up to 100
eligible source, configuration, and documentation files, at most 64 KiB each
and 1 MiB total, 400 candidate outputs and 5 minutes per attempt. Expanded
limits require explicit confirmation and allow 200 files, 128 KiB each,
4 MiB total, 800 candidate outputs and 10 minutes per attempt. Each provider
response is capped at 2,048 output tokens, and three explicit retries are
allowed. The Git tree listing has a separate 16 MiB
metadata limit; exceeding it fails the scan explicitly rather than reporting a
partial listing as complete. Recognized secret filenames, lockfiles, common
generated/vendor directories, symlinks, binaries, ignored untracked files and
out-of-root paths are excluded; tracked files that match ignore patterns remain
eligible, so leave them out of the selection if they must not be sent. Detected
secrets are redacted before extraction. Selected
working-tree contents are hash-checked again immediately before provider egress.
Skipped counts make these limits visible.
This is a bounded initial assessment, not an exhaustive repository audit.

Every retained fact is a **pending proposal**, not active context. Safety and
deduplication checks still apply, and the scan cannot supersede existing memory.
BAs and developers can inspect proposals in the local **Review queue**, read
their code evidence/history, and approve or reject them with a reason.
Each proposal distinguishes documented intent, observed implementation, or
inference; this classification and its source provenance are preserved in saved
memory and do not imply stakeholder approval.
A proposal that contradicts active memory cannot simply be approved; see
[Contradicting memories](#contradicting-memories). Bulk approval skips it and
still applies to the rest of the review queue.

Each proposal records a repository-relative file and line range, snapshot
commit, observation time, and commits/dates attributed by Git blame to the
supporting lines. Optional GitHub lookup records associated **merged** PRs.
These are evidence-line changes, **not proof of when a business requirement or
fact was first introduced**. Shallow/missing history and failed or unauthorized
PR lookups are explicit; OpenMembrane never invents an introduction date or PR.
Without PR lookup, the scan is Git-local apart from the configured extractor.
Raw source and source excerpts are not persisted. Pending proposals and local
provenance do not sync to the GitHub Team repository.

Proposals also keep a fingerprint of their redacted evidence lines. The review
UI, CLI (`candidates list`, `candidates approve`, `memory update`,
`memory stale`) and daemon responses show **evidence freshness** against the
current working tree: `unchanged`, `changed`, `missing` (file deleted), or
`unavailable` (older proposals without a fingerprint, or a file that cannot be
read safely inside the project). Changed or missing evidence is labelled as
unverified, including on approved memories, and proposals or memories edited
by a user are marked as edited.

## Deployment Modes

OpenMembrane ships [Local Private mode](docs/deployment-modes.md#local-private)
by default and [GitHub Team mode](docs/deployment-modes.md#github-team) for
shared memory through a dedicated private repository. Self-Hosted Team and
Managed Team are planned. Static exported files are separate from team sync;
see [Deployment Modes](docs/deployment-modes.md) for the approved-memory
boundary and GitHub pull-request workflow.

## Environment Variables

By default, local memory is stored in `.openmembrane` under the current working directory. Override this with:

- `OPENMEMBRANE_HOME`: directory for local JSON memory stores.
- `OPENMEMBRANE_PROJECT_ID`: default project id when a tool call does not pass `projectId`.

## Contradicting memories

When new knowledge contradicts a saved memory ("Use npm" against "Use pnpm"),
OpenMembrane does not pick a side. The new text waits in the review queue, the
saved memory stays in use, and you decide:

| Decision | Result |
| --- | --- |
| `keep_existing` | The new proposal is rejected |
| `replace_existing` | The proposal is saved and the contradicted memories are retired |
| `merge` | Your own wording is saved and the contradicted memories are retired |
| `keep_both` | The proposal is saved next to them, for example because they apply to different areas |
| Do nothing | The proposal stays in the queue until you decide |

The review UI shows both sides with these choices. In the CLI,
`openmembrane candidates conflicts --output json` lists them with the
`conflictToken` that `candidates resolve` needs. AI tools use
`list_memory_conflicts` and `resolve_memory_conflict`, and should carry out only
what you decided. Editing a saved memory runs the same check. Detection uses
simple text rules, so it does not find every contradiction; see
[Contradictions](docs/architecture.md#contradictions).

## MCP Tools

- `remember` — save structured memory directly. Provide content, type, and optional scope/tags. No API key needed. Supports single and batch mode.
- `get_project_rules` — retrieve project rules and conventions for the current scope.
- `get_relevant_context` — find memories relevant to a natural language query.
- `search_memory` — search saved memories by query, scope, type, or tags.
- `list_memory_candidates` — list pending memory candidates awaiting approval.
- `approve_memory_candidate` — approve a pending candidate to save it as memory.
- `reject_memory_candidate` — reject a pending candidate with an optional reason.
- `list_memory_conflicts` — list pending candidates that contradict saved memories, with both sides.
- `resolve_memory_conflict` — carry out the developer's decision on one contradiction.

These are the nine mid-session MCP tools. Transcript ingestion, bulk review,
memory maintenance, export, diagnostics, audit, and team configuration are
user operations available through the [CLI and review UI](#cli-and-local-review).
See [MCP migration](docs/mcp-migration.md) for each removed tool's replacement.

## Architecture

OpenMembrane supports two paths for saving memory:

1. **`remember` (primary):** The AI tool calls `remember` directly with structured content and type. No server-side LLM needed. Memories go through the full pipeline (secret detection, policy filtering, deduplication) and are auto-saved.

2. **`openmembrane ingest` (secondary):** An adapter submits a full session transcript through the CLI or daemon ingestion endpoint for server-side LLM extraction. Requires an explicitly configured daemon extractor (OpenAI or compatible provider).

```text
remember tool                          CLI / daemon ingestion
  |                                      |
  v                                      v
processStructured()                    SessionIngestor
  |                                      -> SecretDetector redaction
  v                                      -> MemoryExtractor interface
MemoryClassifier                         -> MemoryClassifier
  -> PolicyEngine                        -> PolicyEngine
  -> Deduplicator                        -> Deduplicator
  -> ConflictDetector                    -> ConflictDetector
  -> ActionRecommender                   -> ActionRecommender
  -> MemoryStore or PendingCandidateStore
```

Package responsibilities:

- `packages/core`: domain types, extraction interface, policy checks, classification, deduplication, conflict detection, and pipeline orchestration.
- `packages/storage`: local JSON persistence for saved memory, pending approvals, and audit events.
- `packages/service`: project-scoped operations, storage lifecycle, and GitHub Team synchronization owned by the daemon.
- `packages/protocol`: versioned daemon HTTP schemas and shared endpoint resolution.
- `packages/client`: authenticated local-daemon client used by MCP, CLI, review UI, and adapters.
- `packages/exporters`: static fallback file generation for AI tools that read project instruction files.
- `packages/shared`: small runtime helpers for IDs, time, and result types.
- `apps/mcp-server`: local MCP server exposing saved memory and approval workflows to AI tools.
- `apps/daemon`: authenticated per-user HTTP daemon with project-scoped stores and CLI lifecycle management.

Provider-specific LLM calls are intentionally kept out of the core. The boundary is:

```ts
interface MemoryExtractor {
  extract(input: SessionInput): Promise<MemoryCandidate[]>;
}
```

The `MockMemoryExtractor` is used for deterministic testing. The `LlmMemoryExtractor` supports OpenAI and any compatible API endpoint (via `baseUrl`).

## Diagnostics And Errors

OpenMembrane distinguishes audit history from diagnostics:

- Audit events describe normal memory activity, such as session ingestion, candidate extraction, saved memory, queued candidates, and rejected candidates.
- Diagnostics describe operational problems, such as validation errors, missing candidates, invalid local JSON stores, unsafe approval attempts, and export failures.

MCP tools return safe user-facing error payloads with a `diagnosticId`, preserving
the daemon's ID and safe message. Inspect project diagnostics with
`openmembrane diagnostics` or the review UI, and daemon failures in the local
daemon log. Client-side failures are correlated on MCP stderr, never stdout.

## Static Fallback Files

Static exporters can generate:

- `AGENTS.md`
- `CLAUDE.md`
- `.github/copilot-instructions.md`
- `.cursor/rules/openmembrane.mdc`
- `docs/ai/project-memory.md`

These files are compatibility fallbacks for tools that cannot retrieve memory through MCP. By default, exporters omit `confidential` memories because these files may be committed to source control. Callers must explicitly opt in to include confidential memory.

## Development

```sh
git clone https://github.com/mohamadalhusseinie/openmembrane.git
cd openmembrane
npm install
```

Run the MCP server locally (from source via tsx):

```sh
npm run mcp:stdio
```

Run tests and type checking:

```sh
npm test          # vitest
npm run typecheck # tsc --noEmit
npm run check     # both
```

Build the publishable bundle:

```sh
npm run build
```

## Documentation

- [Setup guides](docs/setup/) — per-tool installation for OpenCode, Claude Code, Codex, VS Code/Copilot and Cursor
- [Daemon Protocol](docs/daemon-protocol.md) — transport, authentication and lifecycle
- [Onboarding an Existing Project](docs/repository-bootstrap.md) — complete repository bootstrap workflow, limits and Team boundaries
- [Knowledge Gate](docs/knowledge-gate.md) — committed PR-gate snapshot schema, approval, base-revision loading, the local `check-pr` command, and the core change-evaluation contract
- [Architecture](docs/architecture.md) — pipeline design, type schemas, MCP tool surface, package dependencies
- [Security and Privacy](docs/security-and-privacy.md) — secret handling, data storage rules, LLM usage policy
- [GitHub Team Reference](docs/github-team-reference.md) — repository format, proposal states, setup checks, and `gh` operations
- [GitHub Team Threat Model](docs/github-team-threat-model.md) — trust boundaries, controls, known gaps, and deployment guidance
- [Product Vision](docs/product-vision.md) — product thesis, UX workflow, memory quality criteria
- [Deployment Modes](docs/deployment-modes.md) — current Local Private and GitHub Team modes, plus planned team modes
- [Roadmap](docs/roadmap.md) — phased delivery plan for Local Private, GitHub Team, and planned team modes
- [Contributing](CONTRIBUTING.md) — setup, development workflow, PR guidelines
