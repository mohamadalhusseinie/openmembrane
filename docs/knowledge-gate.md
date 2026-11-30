# Knowledge Gate Snapshot

The knowledge gate snapshot is the committed, reviewable set of project rules
that a pull-request knowledge gate may evaluate. It is distinct from the local
memory store and from [static exports](../README.md#static-fallback-files):
memories never enter the snapshot unless a person explicitly approves them.

This document defines snapshot schema version 1 and the commands that read and
change it. Evaluating pull requests against the snapshot is planned work under
the PR knowledge gate epic and is not implemented yet.

## Source Of Truth

- The snapshot lives at `openmembrane/knowledge-gate.json` in the repository
  and is changed through normal commits and pull-request review.
- Only `openmembrane gate approve|revoke|supersede` (or the matching daemon
  endpoints) write it. `remember`, candidate approval, ingestion, GitHub Team
  sync, and `openmembrane export` never create or modify it.
- Every write is local: the daemon writes the file in the project directory
  and never commits or pushes it. Commit the change yourself so it is
  reviewed like any other change. In Local Private mode no provider is
  contacted. In [GitHub Team mode](deployment-modes.md#github-team),
  `gate approve` first refreshes shared memory from the team repository (the
  same pre-read refresh as retrieval) so it approves the current memory; it
  never writes the snapshot to that repository. `revoke`, `supersede`, and
  `gate validate` never contact a provider.
- A gate must load the snapshot from the pull request's **base revision**, not
  from the pull request head, so a change cannot approve the rules that judge
  it. Snapshot edits take effect only after they merge into the base branch.

## Schema Version 1

```json
{
  "schemaVersion": 1,
  "rules": [
    {
      "id": "rule_…",
      "revision": 1,
      "status": "active",
      "sourceMemoryId": "mem_…",
      "type": "forbidden_pattern",
      "content": "Do not call console.log in production code.",
      "scope": "frontend",
      "paths": ["src/**"],
      "level": "enforceable",
      "assertion": { "kind": "forbidden_regex", "pattern": "console\\.log\\(", "flags": "i" },
      "approval": {
        "approvedAt": "2026-05-08T00:00:00.000Z",
        "enforcementApprovedAt": "2026-05-08T00:00:00.000Z"
      },
      "history": [{ "revision": 1, "change": "created", "at": "2026-05-08T00:00:00.000Z" }]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Must be `1`. Any other version is rejected as unsupported. |
| `id` | Stable `rule_` identifier, unique within the snapshot. |
| `revision` | Increments on every update, supersession, or revocation; equals the last `history` entry. |
| `status` | `active`, `superseded`, or `revoked`. Only `active` rules are evaluated. |
| `sourceMemoryId` | ID of the approved memory. At most one active rule per memory. |
| `type` | `coding_rule`, `architecture_decision`, `known_gotcha`, `testing_rule`, `deployment_rule`, `security_rule`, `forbidden_pattern`, or `domain_knowledge`. Project facts and session summaries are not gate rules. |
| `content` | Approved rule text, copied from the memory. Must be non-empty, trimmed, within the memory content limit, and secret-free. Active rules must not duplicate each other's content. |
| `scope` | Memory scope (for example `global`, `frontend`). |
| `paths` | Sorted, unique repository-relative glob patterns using `/`; no absolute paths or empty, `.` or `..` segments. Empty means the whole repository. |
| `level` | `advisory` (default) or `enforceable`. |
| `assertion` | Optional verifiable check. Version 1 supports `forbidden_regex` with a `pattern` (max 500 characters) and optional `flags` from `imsu`. Required for `enforceable` rules. |
| `approval` | `approvedAt`, plus `enforcementApprovedAt` only for enforceable rules. |
| `supersededBy` | Replacement rule ID in the same snapshot; present only on superseded rules. Chains must not cycle. |
| `history` | Ordered revision records: `revision`, `change` (`created`, `updated`, `superseded`, `revoked`), UTC `at`, optional `reason` (max 500 characters, required for revocation). |

Unknown fields are rejected at every level. The file is written
deterministically (rules sorted by ID, fixed key order, two-space indentation,
trailing newline) so revisions produce small, reviewable diffs.

## Privacy

Approval copies only the fields above. Session IDs, source excerpts, content
hashes, confidence, tags, and timestamps from the memory store are never
written. Secret and confidential memories, superseded memories, and content
or reasons that contain credentials are rejected, so the committed file never
carries data that local exports would exclude by default.

## Approving And Revising Rules

```sh
openmembrane gate approve <memoryId> [--paths <a,b>] [--preview]
openmembrane gate approve <memoryId> --enforceable --forbidden-regex <pattern> [--regex-flags <imsu>]
openmembrane gate revoke <ruleId> --reason "Obsolete after the migration"
openmembrane gate supersede <ruleId> --replacement-id <ruleId> [--reason <text>]
```

- Rules are **advisory by default**. Advisory rules may carry an assertion but
  never block a pull request.
- `--enforceable` is never inferred from memory type, content, or an assertion;
  it requires the flag plus an explicit, valid `--forbidden-regex` assertion.
- Approving a memory that already has an active rule restates the whole rule
  and records an `updated` revision. Omitted options reset to defaults
  (advisory, unscoped, no assertion) instead of inheriting earlier values.
  Re-approving identical fields reports `unchanged` and writes nothing.
- `revoke` and `supersede` keep the rule and its history in the file with a new
  revision, so reviewers see what changed and why. Revoked or superseded rules
  cannot be revised; approve a new rule instead. To replace a rule whose memory
  was superseded, approve the replacement memory and then supersede the old rule.
- `--preview` returns the would-be file without writing it.
- If the existing file is invalid or uses an unsupported schema version, every
  mutation fails with `KNOWLEDGE_GATE_INVALID` and leaves the file untouched.

These commands run through the local daemon (see
[Daemon Protocol](daemon-protocol.md)); they read the memory from the project
store and write only `openmembrane/knowledge-gate.json`.

## Loading The Baseline

`openmembrane gate validate` reads the snapshot without the daemon or the
memory store, so it works in CI and in local-only setups:

```sh
openmembrane gate validate --ref "$BASE_SHA" --output json   # CI: pinned base revision
openmembrane gate validate                                    # working tree file
openmembrane gate validate --file path/to/knowledge-gate.json
```

`--ref` reads `openmembrane/knowledge-gate.json` from that commit's tree,
resolved from the repository root whatever the current subdirectory, and
ignores working-tree and pull-request-head edits. In CI, pass the pull request
base SHA and make sure that commit is fetched.

This release provides the base-revision loader only. No OpenMembrane CI
workflow or GitHub check calls it yet: pull-request evaluation and the
opt-in GitHub Actions integration are later stories of the PR knowledge gate
epic. Until then, a repository can run the command above in its own workflow.

| Exit code | Status | Meaning |
| --- | --- | --- |
| `0` | `loaded` | The snapshot is valid; the report lists active, enforceable, and advisory rule counts. |
| `1` | `invalid` | Malformed JSON, schema violations, an unsupported `schemaVersion`, or an unreadable/unknown revision. Issues are printed with JSON paths. |
| `2` | `absent` | No snapshot exists at that revision or path. |

Invalid and absent are distinct non-passing outcomes: a gate must never treat
either as "no violations". Whether an absent snapshot skips or fails the gate
is the caller's decision.

## Migration

Version 1 is the first schema. Future versions will be introduced explicitly;
an older OpenMembrane that encounters a newer `schemaVersion` reports the
snapshot as invalid and asks you to upgrade rather than guessing at its meaning.
