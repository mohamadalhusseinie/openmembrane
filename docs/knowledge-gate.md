# Knowledge Gate Snapshot

The knowledge gate snapshot is the committed, reviewable set of project rules
that a pull-request knowledge gate may evaluate. It is distinct from the local
memory store and from [static exports](../README.md#static-fallback-files):
memories never enter the snapshot unless a person explicitly approves them.

This document defines snapshot schema version 1, the commands that read and
change it, and the core evaluation contract that judges a change against it.
The evaluation contract is a library API in `@openmembrane/core` (see
[Evaluating Changes](#evaluating-changes)), and `openmembrane check-pr` runs it
locally or as a [GitHub check](#github-check) (see
[Checking A Pull Request](#checking-a-pull-request)). People record wrong
findings and limited exceptions as [feedback](#feedback-and-exceptions).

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
  `gate validate` never contact a provider. `check-pr` contacts one only when
  you pass [`--review-with`](#optional-model-review).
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
| `assertion` | Optional verifiable check, selected by `kind`: `forbidden_regex`, `companion_change`, or `forbidden_import` (see [Typed Assertions](#typed-assertions)). Required for `enforceable` rules. |
| `approval` | `approvedAt`, plus `enforcementApprovedAt` only for enforceable rules. |
| `supersededBy` | Replacement rule ID in the same snapshot; present only on superseded rules. Chains must not cycle. |
| `history` | Ordered revision records: `revision`, `change` (`created`, `updated`, `superseded`, `revoked`), UTC `at`, optional `reason` (max 500 characters, required for revocation). |

Unknown fields are rejected at every level. The file is written
deterministically (rules sorted by ID, fixed key order, two-space indentation,
trailing newline) so revisions produce small, reviewable diffs.

## Typed Assertions

An assertion is the only thing a deterministic evaluator judges. Rule text is
never parsed into policy: a rule without an assertion stays advisory, cannot be
approved as enforceable, and is reported as `unable_to_evaluate`
(`no_evaluator`) rather than compliant. No evaluator runs project code or uses
the network.

| `kind` | Fields | Violation |
| --- | --- | --- |
| `forbidden_regex` | `pattern` (max 500 characters), optional `flags` from `imsu` | An added line matches the pattern. |
| `companion_change` | `companionPaths`: glob patterns | A file in the rule's `paths` changed and no companion file did. |
| `forbidden_import` | `modules`: module patterns | An added JavaScript or TypeScript import names a forbidden module. |

`companionPaths` and `modules` hold 1 to 50 unique, secret-free entries. Both
kinds require the rule to have non-empty `paths`. An unknown `kind`, or a field
that belongs to another kind, makes the snapshot invalid.

### `companion_change`

```json
{ "kind": "companion_change", "companionPaths": ["docs/**", "README.md"] }
```

The rule's `paths` select the files that need a companion; `companionPaths`
uses the same glob syntax and must differ from `paths`. A file matching both is
a companion, not a trigger.

- **Trigger:** a file with changed content, or one added to, deleted from,
  copied into, or renamed across the boundary of `paths`. Mode-only changes and
  pure renames within `paths` do not count, and generated files are excluded.
- **Companion:** any one companion file with changed content satisfies the
  rule, including a binary, oversized, or generated one. A deletion, mode-only
  change, or pure rename within `companionPaths` does not.
- **Finding:** one per triggering file, located at the file.
- **Skipped:** `no_triggering_changes`.
- **Unable to evaluate:** `ambiguous_companion_change` when the only candidate
  is an omitted patch, an empty new file, a pure copy, or an unchanged file
  moved into `companionPaths`; `ambiguous_triggering_change` when only an
  omitted patch might be a trigger.

The check proves that a companion file changed, not that the change is
relevant or correct.

### `forbidden_import`

```json
{ "kind": "forbidden_import", "modules": ["lodash", "./packages/storage"] }
```

The rule's `paths` select the importing files.

- A bare pattern such as `lodash` matches that specifier and its subpaths
  (`lodash/map`), not `lodash-es` or relative specifiers.
- A pattern starting with `./` is a path from the repository root. It matches
  relative specifiers that resolve to that path or below it. Omit the file
  extension and a trailing `/index`.
- Static imports (including type-only), `export … from`, `import x = require()`,
  `require()`, `require?.()`, and dynamic `import()` are recognized. Text inside strings and
  comments is not an import.
- Only a specifier on an *added* line counts, so existing and removed imports
  never violate the rule. The line-level finding names the matched pattern.
- **Skipped:** `no_added_lines`.
- **Unable to evaluate:** `ambiguous_import` when an added import has a computed
  or escaped name, the hunk may begin inside a comment or template literal, or
  a `/` before it could either divide or start a regular expression;
  `unsupported_file_type` for files other than JavaScript and TypeScript; and
  `unreadable_files`. Violations proven elsewhere in the change are still
  reported, with the remaining files in `unevaluatedPaths`.

Limitations: the check reads diff hunks, not whole files. It cannot see a
comment or template literal that both opens and closes outside the hunk, so
supply more diff context (for example `git diff -U50`) when a rule cannot be
evaluated. JSX text is not parsed. Path aliases and the `node:` prefix are
matched as written. `package.json`, `require.resolve`, `createRequire`, and an
aliased, parenthesized, or type-annotated `require` (`(require)("x")`,
`require!("x")`, `require<T>("x")`) are not inspected. It catches ordinary mistakes and is not a
defence against deliberate evasion.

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
openmembrane gate approve <memoryId> --paths "src/api/**" --companion-paths "docs/**,README.md" [--enforceable]
openmembrane gate approve <memoryId> --paths "apps/**" --forbidden-imports "lodash,./packages/storage" [--enforceable]
openmembrane gate revoke <ruleId> --reason "Obsolete after the migration"
openmembrane gate supersede <ruleId> --replacement-id <ruleId> [--reason <text>]
```

- Rules are **advisory by default**. Advisory rules may carry an assertion but
  never block a pull request.
- `--enforceable` is never inferred from memory type, content, or an assertion;
  it requires the flag plus exactly one explicit, valid assertion:
  `--forbidden-regex`, `--companion-paths`, or `--forbidden-imports`. The last
  two take comma-separated lists and also require `--paths`.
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

This command only validates the snapshot. To evaluate a change against it, use
[`check-pr`](#checking-a-pull-request), which can also publish a
[GitHub check](#github-check).

| Exit code | Status | Meaning |
| --- | --- | --- |
| `0` | `loaded` | The snapshot is valid; the report lists active, enforceable, and advisory rule counts. |
| `1` | `invalid` | Malformed JSON, schema violations, an unsupported `schemaVersion`, or an unreadable/unknown revision. Issues are printed with JSON paths. |
| `2` | `absent` | No snapshot exists at that revision or path. |

Invalid and absent are distinct non-passing outcomes: a gate must never treat
either as "no violations". Whether an absent snapshot skips or fails the gate
is the caller's decision.

## Checking A Pull Request

`openmembrane check-pr` evaluates a change against the approved snapshot. It
needs only git and the repository: no daemon, memory store, GitHub account,
network access, or external model. [Model review](#optional-model-review) and
publishing a [GitHub check](#github-check) are explicit opt-ins. It never writes files and never runs code from the change.

```sh
openmembrane check-pr --base origin/main                         # current branch
openmembrane check-pr --base "$BASE_SHA" --head "$HEAD_SHA" --output json
openmembrane check-pr --base origin/release/2.x --diff change.diff
openmembrane check-pr --diff change.diff --snapshot approved-gate.json
```

| Option | Meaning |
| --- | --- |
| `--base <git-rev>` | The target branch or commit. The snapshot is read from it. Required unless both `--diff` and `--snapshot` are given. |
| `--head <git-rev>` | The change to check (default `HEAD`). Not allowed with `--diff`. |
| `--diff <path>` | Check a saved `git diff` instead of computing one. |
| `--snapshot <path>` | Read the approved snapshot from this file instead of from `--base`. You vouch that it is the approved one: never pass a file from the change being checked. |
| `--output <format>` | `text` (default), `json`, or `markdown`. |
| `--review-with <provider>` | Opt in to [model review](#optional-model-review) by `openai` or `anthropic`. |
| `--review-model <name>` | The model to use. Required with `--review-with`. |
| `--review-base-url <url>` | Send the review to this endpoint instead of the provider's own, for example to a local model. |
| `--review-include-confidential` | Also send rules that the classifier considers confidential. |
| `--github-check <mode>` | Publish the result as a [GitHub check](#github-check), `advisory` or `required`. |

- The snapshot comes from the **tip** of `--base`, so a branch started from an
  old commit is still judged by the current rules. The change itself is
  compared from the merge base, so commits that only the base has are ignored.
- Only committed changes are checked. Uncommitted edits are not included.
- Both revisions and their merge base must be available locally. In CI, fetch
  the full history (for example `fetch-depth: 0` with `actions/checkout`).
- Create a `--diff` file with
  `git diff --unified=50 --output=change.diff <base>...<head>`. The wide context
  helps [`forbidden_import`](#forbidden_import). Avoid `>` in Windows
  PowerShell, which writes UTF-16 that cannot be parsed. An empty file is an
  error, because it usually means that `git diff` failed. A file cut off
  exactly between two files cannot be detected.
- Diffs are limited to 64 MiB and snapshots to 16 MiB, in addition to the
  evaluation limits below. Exceeding a limit is reported as
  `unable_to_evaluate`, with the limit in the report.

| Exit code | `status` | Meaning |
| --- | --- | --- |
| `0` | `clean` | Every applicable rule was evaluated without a finding. |
| `0` | `advisory` | Only findings that do not fail the check: advisory ones, and those [waived](#feedback-and-exceptions) by an approved exception. |
| `0` | `advisory_incomplete` | No findings, but some advisory rules could not be evaluated, for example because they have no assertion, or because a model review reported no concern. |
| `1` | none | Unexpected failure; nothing was evaluated. |
| `2` | none | Invalid usage or input: an unknown revision, no common ancestor, an unreadable file, or an empty diff file. |
| `5` | `unable_to_evaluate` | The snapshot is missing, invalid, or too large, the diff is malformed or too large, or an enforceable rule could not be evaluated. Never treat this as a pass. |
| `7` | `violation` | A deterministic check found a violation of an enforceable rule that no exception waives. |

The text report names each finding's ID, rule, revision, location, evidence, and
remediation, with at most 50 entries per list, and lists the rules that were
not fully evaluated. The JSON report on stdout is complete:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1`. Changes to existing fields raise it; new fields may be added without a new version. |
| `status`, `exitCode` | As in the table above. |
| `comparison` | `source` (`git` or `diff_file`), and when known `base` and `head` (`ref` and resolved `revision`) and `mergeBase`. |
| `baseline` | The same report as `gate validate`: `status`, `source`, and rule counts or issues. |
| `evaluation` | The evaluation [output](#output). Without `--base` or `--head`, its revisions are content digests such as `diff-sha256:<hex>`. |
| `feedback` | Only when the snapshot is read from `--base`: what the [feedback file](#feedback-and-exceptions) of that commit contributed. `status` (`absent`, `loaded`, or `invalid` with a `message`), `source`, `evaluatedOn`, and `activeExceptions`. |
| `metrics` | Counts without any content of the change: `findings`; `actionable`, those neither waived nor recorded as a false positive of this head revision; `waived`; `falsePositives`; and, among the rules that apply to the change, `evaluatedRules` with a complete result and `unavailableRules` without one. All are `0` when the whole change could not be evaluated; `status` says so. |
| `modelReview` | Only with `--review-with`: `provider`, `model`, `includeConfidentialRules`, `available` (false without an API key), and `reviews`, with the suggestions and their exact citations, or the [reason](#advisory-model-review) there are none, for each rule. |

Exit codes `1` and `2` leave stdout empty and write the error to stderr, as
`{"error":{"code","message","exitCode"}}` with `--output json`. Neither report
contains changed source lines (a model's explanation can still mention single
words or short fragments of a line, see
[Result](#advisory-model-review)), and the text report replaces control characters
so that a file name cannot forge log lines. Reports do contain file paths and
approved rule text.

### Optional Model Review

Advisory rules without an assertion, such as business rules, cannot be checked
deterministically. `--review-with` asks a model to look at them:

```sh
export OPENMEMBRANE_REVIEW_API_KEY=...
openmembrane check-pr --base origin/main --review-with anthropic --review-model <model>
# A local model with an OpenAI-compatible API and JSON mode; its key can be any text
openmembrane check-pr --base origin/main --review-with openai --review-model <model> \
  --review-base-url http://localhost:11434/v1
```

**This sends data to the provider you name**: the text of those rules, and the
paths and redacted diffs of the changed files they apply to. Redaction cannot
recognize every secret. [Advisory Model Review](#advisory-model-review) lists
exactly what is and is not sent.

- Only the flag enables it, for that one run. There is no setting or environment
  variable that turns it on. The key is read only from
  `OPENMEMBRANE_REVIEW_API_KEY`. The `OPENAI_*` and `ANTHROPIC_*` variables and
  the daemon's extraction settings are not used.
- Without the key nothing is sent. The report says so, and all other checks run.
- `--review-base-url` must use `https`, except for a model on this machine.
  `/chat/completions` (`openai`) or `/v1/messages` (`anthropic`) is appended to it.
- Suggestions are unverified. They appear as `[warning]` findings and never
  change the exit code; neither does a failed or empty review.
- At most 20 rules are reviewed per run, one after another, for up to 30 seconds
  each.
- In CI, the diff of a pull request is untrusted input. Do not make the key
  available to workflows that also run code from the pull request, and do not use
  `pull_request_target` with a checkout of its code to reach the key from forks.

### GitHub Check

`check-pr --github-check <mode>` publishes the result on the pull request as one
check named **OpenMembrane knowledge check**. It is opt-in, works on GitHub.com
only, and is meant for GitHub Actions. Add this workflow to the default branch.
In a **public** repository, GitHub's [default event policy](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target)
blocks `pull_request_target`, so the workflow never runs until an administrator
allows the event in the Actions policies.

```yaml
name: Knowledge check
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited]
    branches: [main]
permissions:
  contents: read
  checks: write
concurrency:
  group: knowledge-check-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  knowledge-check:
    runs-on: ubuntu-latest
    env:
      BASE_SHA: ${{ github.event.pull_request.base.sha }}
      HEAD_SHA: ${{ github.event.pull_request.head.sha }}
    steps:
      # The base commit. Never check out the pull request here.
      - uses: actions/checkout@v6
        with:
          ref: ${{ env.BASE_SHA }}
          fetch-depth: 0
      - uses: actions/setup-node@v6
        with:
          node-version: 22
      # Makes the change readable for git without placing any of its files on disk.
      - run: git fetch --no-tags origin "$HEAD_SHA"
      - run: npx --yes openmembrane@2 check-pr --base "$BASE_SHA" --head "$HEAD_SHA" --github-check advisory
        env:
          GITHUB_TOKEN: ${{ github.token }}
```

`--github-check` needs openmembrane 2.0.0 or later. If `npx` reports that no
matching version exists, that release is not published yet.

The job's exit code follows the mode too, and the **job** is what branch protection
should require; the published check is the readable report.

| Result | `advisory` | `required` |
| --- | --- | --- |
| `clean` | success | success |
| `advisory`, `advisory_incomplete` | neutral | neutral |
| `violation` | neutral | failure, and the job fails |
| `unable_to_evaluate`, including a missing or invalid snapshot | neutral | failure, and the job fails |

- **Findings.** A finding on an added line is annotated there. At most 50 are,
  violations first and waived findings, as notices, last. The summary holds the text report, with the base commit
  that supplied the rules and every finding's ID, and is cut off at 60,000 bytes. An ID stays
  the same as long as rule revision, location, and evidence do.
- **What is sent to GitHub.** Only what the text report contains: file paths, line numbers,
  and approved rule text, never changed source lines. Confidential memories
  cannot be in the snapshot. In the check and the text report, a file name or a
  message about an invalid snapshot that looks like it contains a credential is
  hidden. `--output json` shows them as they are. Anyone who can read the repository can read the
  check.
- **Reruns.** A rerun with the same result adds nothing. A different result is
  published as a new run of the same name, and GitHub shows the newest. New
  commits get their own check. No comments are posted.
- **Exit codes.** Once the check is published, `required` exits with the code of the
  [report](#checking-a-pull-request) and `advisory` with `0`. If GitHub refuses or cannot be reached, it prints the report, exits `1`,
  and the job fails. If the revisions cannot be read, it exits `2`. Nothing
  is retried; rerun the job.
- **Not combinable** with `--diff`, `--snapshot`, or `--review-with`.

**Why `pull_request_target` is safe here.** It takes the workflow from the
default branch, so a pull request cannot edit its own check, and its
token can publish checks for forks, which `pull_request` does not allow.
The token must therefore never be in reach of code from the pull request. The workflow
above checks out only the base commit and reads the change as data. Do not add
a checkout of the head, an install or build step for it, or other secrets to this job.

**Rollout**

1. Approve a few rules and merge `openmembrane/knowledge-gate.json`. Until it is
   on the base branch, every check says that it could not evaluate the change.
2. Run `--github-check advisory` for a [pilot period](#pilot-before-requiring-the-check).
   Nothing is blocked.
3. Mark rules that met the pilot criteria as `--enforceable` and switch to
   `--github-check required`.
4. Confirm that the job ran on a real pull request, including one from a fork if you
   accept those. A required job that never runs blocks every merge.
5. Only then require the job **knowledge-check** on the branch, together with
   "Require branches to be up to date before merging". Without the latter, a
   result from before a rule was approved still counts.

Do not require **OpenMembrane knowledge check** itself. GitHub may attach a check
created with the workflow token to an older workflow run and then [does not count
it](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#check-runs-created-with-github_token-stay-expected).

**Limits**

- The rules come from the base commit that the event names, and a rerun keeps
  it. After the base branch gets new rules, update the pull request's branch to
  check against them.
- "Require branches to be up to date" does not notice one case: a pull request
  that already contains the commit with the new rules, for example because it is stacked on
  the pull request that added them. It stays up to date with its old result.
  Close and reopen it to check it against the new base.
- A pull request can add a workflow with a job of the same name that always passes, and
  anyone with write access can publish a check of this name. Review changes under
  `.github/workflows/`; the check guards against mistakes, not against your own
  maintainers.
- Keep `branches` limited to protected branches. Results belong to the head commit, so a second
  pull request from it into a branch with weaker rules could supply a passing one.
- Merge queues are not supported, because they check a commit that has no result.

## Feedback And Exceptions

Rules and findings can be wrong, and a correct rule sometimes needs an
exception. Both are recorded in `openmembrane/knowledge-feedback.json`, a
second committed file next to the snapshot:

```sh
openmembrane gate feedback <ruleId> --rule-revision <n> --kind false_positive --finding <findingId> --head <headRevision> --reason "Only a comment"
openmembrane gate feedback <ruleId> --rule-revision <n> --kind exception --paths "src/legacy/**" --expires-on 2026-09-30 --reason "Until the migration is done"
openmembrane gate withdraw-feedback <feedbackId> --reason "The migration is done"
openmembrane gate feedback-summary [--ref <git-rev>] [--output json]
```

The rule ID, its revision, the finding ID, and the full head revision are in every report. The commands
write the file in the working tree only, so commit it and open a pull request.
`--preview` shows the result without writing it. `feedback-summary` only reads,
without the daemon, and exits with the codes of
[`gate validate`](#loading-the-baseline).

| `--kind` | Meaning | Effect on the check |
| --- | --- | --- |
| `confirmed_violation` | The finding is right. Requires `--finding` and `--head`. | None; counted. |
| `false_positive` | The finding is wrong. Requires `--finding` and `--head`. | Not counted as actionable, but it still fails the check until the rule is corrected or an exception is approved. |
| `knowledge_correction` | The rule itself is wrong or outdated. | None until the rule is changed. |
| `exception` | The rule is right, but not here and now. Requires `--paths` and `--expires-on`. | Findings in these files no longer fail the check. |

A verdict is about one finding in one checked revision, because the same finding ID can
mean different code in another change. After a new commit, a repeated finding counts as
actionable again; judge it once, in the revision you decide on. If parallel branches
recorded contradictory verdicts about one finding, `feedback-summary` lists them under
`conflictingVerdicts` and neither counts until the wrong one is withdrawn.

**Correcting a rule.** After `false_positive` and `knowledge_correction`, the
command prints how to propose a changed, replaced, or revoked rule. It never
changes one itself. `feedback-summary` lists the entries whose rule has not been
revised since as `openProposals`.

**Exceptions are narrow.**

- They name 1 to 20 path patterns, each starting with a literal file or
  directory name, so a rule cannot be switched off for the whole repository.
- They last at most 180 days, up to and including `--expires-on` (UTC). To renew one,
  record a new one.
- They apply to one revision of an active rule. Revising the rule ends them.
- When a finding is about a renamed file as a whole, one exception must cover both the
  old and the new path.
- A waived finding stays in the report, with the entry's ID and the last day. The reason
  stays in the file. A finding about the change as a whole cannot be waived.
- They only waive proven findings. A rule that could not be evaluated still
  results in `unable_to_evaluate`.

**Who approves.** `check-pr` reads the file only from the commit given as `--base`, never
from the change, so a pull request cannot waive its own findings. An exception therefore needs its own
pull request, and the review and merge of that is the approval. Then update the
branch that needs it. Protect `openmembrane/` with `CODEOWNERS` to decide whose
approval counts. With `--snapshot`, no exception applies. An invalid file never
breaks the check; it means that no exception applies, and the report says so.

**Reruns give the same answer.** Expiry is compared with the date of the base
commit, not with today's date. The same base and head therefore always have the
same result. In a repository without new commits on the base branch, an exception
outlasts its date until the next one.

**History.** Entries are withdrawn, never deleted, and keep both reasons and times. Who
recorded and approved them is in the git history. Reasons are single-line, at most 500
characters, and rejected if they contain a credential. People write them, and they are
committed and as visible as the repository, so do not paste source code or confidential
details into them. The file is limited to 4 MiB; remove old entries through a reviewed
change if it ever gets there.

### Pilot Before Requiring The Check

Model suggestions are always advisory and cannot be required. Before
[branch protection](#github-check) relies on the other rules, run the check in
`advisory` mode for **at least four weeks and 30 pull requests**, whichever
takes longer:

1. Keep the reports, for example by running `check-pr --output json` in the workflow and uploading
   the result as an artifact. OpenMembrane does not collect them.
2. Judge every finding as `confirmed_violation`, `false_positive`, or `exception`.
3. Correct rules as described above. A corrected rule starts again with its new revision.

Make a rule enforceable, and then require the check, when all of this holds:

| Criterion | Target | Source |
| --- | --- | --- |
| False positives among the rule's judged findings | at most 5%, and none in the last two weeks | `rules` in `feedback-summary`, for its current revision: `falsePositives`, `confirmedViolations`, and `lastFalsePositiveOn` |
| Judged findings of the rule | at least 5; otherwise keep it advisory or test it on past violations | as above |
| Coverage: `evaluatedRules / (evaluatedRules + unavailableRules)` over all pull requests, without rules that have no assertion | at least 95% | `metrics` and `evaluation.rules` of the reports |
| Pull requests with `unable_to_evaluate` | at most 2%, each one explained | `status` of the reports |
| Exceptions in force | each has an owner and a date | `activeExceptions` in `feedback-summary` for paths, date, and reason; `git blame openmembrane/knowledge-feedback.json` for who recorded it |

These are starting points, not measured guarantees; tighten them for your
project. Return to `advisory` if a required rule blocks correct changes more than once in a month.

## Evaluating Changes

`evaluateKnowledgeGate` in `@openmembrane/core` compares a change against a
loaded baseline. It is provider-neutral (no GitHub types or API calls),
read-only (it never touches the memory store, the snapshot file, or approved
memory, and never treats the change as new knowledge), and works without an
external model unless the caller opts in to
[advisory model review](#advisory-model-review).
[`check-pr`](#checking-a-pull-request) runs it locally and can publish the result as a [GitHub check](#github-check).

### Input

- `baseline` from `loadKnowledgeGateBaseline`, read from the base revision,
  and `baselineRevision`, the revision it was read from. It must equal the
  change set's `baseRevision`; otherwise the evaluation is
  `unable_to_evaluate` (`baseline_revision_mismatch`).
- `changeSet`: `baseRevision`, `headRevision`, and `files`. Each file has a
  repository-relative `path` (the old path for deletions), `status`
  (`added`, `modified`, `deleted`, `renamed`, `copied`), `previousPath` for
  renames and copies, optional `binary` and `generated` flags, an optional
  `noTextChanges` assertion, and `hunks` with numbered `added`, `removed`,
  and `context` lines. Set `noTextChanges: true` only when the file's
  content is known to be unchanged (mode-only change, pure rename or copy,
  or new empty file); a non-deleted text file with no hunks and no assertion
  is treated as an omitted patch. The change set is validated first;
  inconsistent hunk counts, line numbers, or coordinates (a start of `0` is
  only valid for an empty side, and the absent side of an added or deleted
  file must start at `0`), hunks without any added or removed line, and hunks
  that are out of order, overlap
  on either side, or leave unequal unchanged gaps between sides (including
  before the first hunk), are rejected, never repaired.
- `parseUnifiedDiff(text, { baseRevision, headRevision })` builds a change set
  from `git diff` output with the default `a/`/`b/` prefixes, including
  quoted paths, renames, copies, deletions, mode changes, and binary markers.
  It sets `noTextChanges` only from complete git metadata: a mode-only change
  (`old mode` and `new mode` without an `index` line), a 100% similar rename
  or copy (without an `index` line), or a new file pointing at the empty
  blob. Other diff formats, any content before the first `diff --git`
  header, and `---`/`+++` or rename/copy paths that disagree with the
  `diff --git` line (checked for quoted and unquoted renames alike) are
  rejected as unsupported.
- Optional `scopes` restricts scoped rules (rules scoped `global` or
  `unknown` always apply), `limits` overrides the bounds below, and
  `evaluators` replaces the default evaluator list.
- Optional `exceptions` are the [exceptions](#feedback-and-exceptions) in force.
  The caller reads them from the base revision and leaves out expired ones.

### Rule Selection And Evaluation

Only `active` rules are considered, in rule ID order. For each rule:

1. **Applicability.** A rule is skipped with a reason (`scope_excluded`,
   `no_matching_files`, `generated_files_only`, `no_content_changes`) when it
   does not apply. Path patterns are anchored to the whole repository path:
   `*` and `?` stay within one segment, `**` spans segments, and an empty
   `paths` list matches every file. Matching runs in time linear in the path
   and pattern lengths, so adversarial paths cannot stall selection. A renamed or copied file matches through
   either its new or previous path.
2. **Evaluator.** The first evaluator whose `supports(rule)` is true judges the
   rule against the readable applicable files' hunks: changed lines plus the
   bounded context the diff carries. Evaluators receive a deeply frozen copy
   of the rule and a frozen file list, so they cannot alter approved
   knowledge or the evaluated input. The default evaluators handle the three
   [typed assertions](#typed-assertions). An evaluator declares its `basis`:
   `content` (the default) receives only readable files, and `paths` (used by
   `companion_change`) also receives binary, oversized, and omitted files plus
   every changed file, and must report ambiguity itself. For
   `forbidden_regex`, an *added* line matching the pattern
   is a violation; removed lines never are, and a change with no added lines is
   skipped (`no_added_lines`). Matching runs in a separate V8 context with a
   one-second budget per rule; a pattern that exceeds it (for example through
   catastrophic backtracking) makes the rule `unable_to_evaluate`
   (`evaluation_timeout`).
3. **Outcome.** Each rule result reports `skipped`, `compliant`,
   `violations`, or `unable_to_evaluate`. Skipped rules are never reported as
   compliant. A relevant rule is `unable_to_evaluate` when no evaluator
   supports it (`no_evaluator`, for example an advisory rule without an
   assertion), the evaluator's `supports` or `evaluate` throws or `evaluate`
   returns a malformed result (`evaluator_error`), or an applicable file
   could not be assessed (`unreadable_files` for content-based evaluators,
   listed in `unevaluatedPaths`):
   binary, oversized, or omitted content, or a file renamed or copied into
   the rule's paths from outside them, whose unchanged content is not in the
   diff.

### File Handling

This table describes content-based checks. `companion_change` judges which files
changed, so it follows [its own rules](#companion_change) for deletions,
renames, binaries, and omitted patches.

| Case | Coverage | Behavior |
| --- | --- | --- |
| Text change within limits | `text` | Evaluated. |
| Deletion | `text` | Only removed lines exist, so added-content checks skip it. |
| Pure rename or copy (`noTextChanges`) | `no_text_changes` | Matched by both paths; content checks skip it when both paths are in scope. Moving into a rule's paths from outside them is `unable_to_evaluate`. |
| Mode-only change (`noTextChanges`) | `no_text_changes` | Does not make a rule applicable. |
| Text file without hunks and without `noTextChanges` | `unavailable` | Treated as an omitted patch; applicable rules become `unable_to_evaluate`. |
| Binary file | `binary` | Never evaluated; applicable rules become `unable_to_evaluate`. |
| Oversized file (over 5,000 changed lines or a line over 2,000 characters by default) | `oversized` | As binary. |
| Generated file (`generated: true`, set by the caller, including generated binaries) | `generated` | Excluded from evaluation and listed in `files`. |
| More than 1,000 files by default | — | The whole evaluation is `unable_to_evaluate` (`too_many_files`). |
| More than 100,000 hunk lines (added, removed, and context) by default | — | The whole evaluation is `unable_to_evaluate` (`too_many_lines`). |

Every changed file appears in the result's `files` list with its coverage,
so nothing is silently dropped.

### Output

`state` is:

- `findings` when any rule produced a finding (other rules may still be
  `unable_to_evaluate`; check `rules`);
- `unable_to_evaluate` when there are no findings but a relevant rule could
  not be assessed, or the whole input could not be evaluated (`reason`:
  `baseline_absent`, `baseline_invalid`, `baseline_revision_mismatch`,
  `unsupported_input` with `issues`, `too_many_files`, or `too_many_lines`);
- `passed` otherwise, including when no rule applies.

`enforcement` is the verdict for a required check. It considers only
`enforceable` rules, so an advisory rule can never fail or block it:

- `failed` when an enforceable rule produced an `error` finding without a
  `waiver`;
- `unable_to_evaluate` when no such finding exists but an enforceable rule
  could not be assessed, or the whole input could not be evaluated. A caller
  must not treat this as a pass;
- `passed` otherwise.

Each finding carries a stable `finding_` ID (derived from the rule ID and
revision, evaluator, location, and evidence), the rule ID, revision, source
memory ID, type, and level, `severity`, `evaluator`, `location`, a short
source-free `evidence` description, `rationale` (the approved rule text), and
`remediation`. A `line` location is used only when the line is an added line
in the diff; otherwise the finding is attached to the `file` or, without a
trustworthy file, the whole `change_set`. Findings never quote changed source
lines: evaluator-provided `evidence` and `remediation` text that repeats a
diff line (8 or more characters), matches the secret detector, or exceeds
500 characters is replaced with a generic message. Evaluator-provided
`reason` values in rule results are kept only when they are short
snake_case codes; anything else is reported as `unspecified`. `severity` is `error` only for an `enforceable` rule judged by a
deterministic evaluator and `warning` otherwise, and `waiver` names the
exception that waives the finding; mapping
`enforcement` to a check conclusion, and formatting findings for people, is
left to callers.

### Advisory Model Review

Business rules that no typed assertion can express can optionally be reviewed
by a model. It is off by default: the default evaluators never include it, and
[`check-pr --review-with`](#optional-model-review) is the only command that
enables it. No daemon endpoint, setting, or GitHub check does. In code:

```ts
const review = createAdvisoryReviewEvaluator({
  sendRulesAndDiffsToReviewer: true, // explicit consent; anything else disables it
  reviewer: new LlmInvariantReviewer({ apiKey, model }),
  onReview: (record) => { /* structured suggestions for one rule */ }
});
await evaluateKnowledgeGate({
  baseline, baselineRevision, changeSet,
  evaluators: [...defaultKnowledgeGateEvaluators, review]
});
```

`InvariantReviewer` is the provider-neutral boundary. `LlmInvariantReviewer`
(`@openmembrane/extractor-llm`, OpenAI or a compatible `baseUrl`) and
`AnthropicInvariantReviewer` (`@openmembrane/extractor-anthropic`) implement it;
`MockInvariantReviewer` works offline for tests. Reviewers take their own API
key and model: extraction configuration never enables or configures review.

**Scope.** Only applicable `advisory` rules without an assertion are reviewed,
with one request per rule. Enforceable rules and typed assertions are never sent
or judged by the model. To make a rule fail a required check, approve it as
`enforceable` with a typed assertion.

**Data sent.** Each request contains only fixed instructions, the model name,
and:

- the rule's ID, revision, and text;
- for each readable, non-generated file the rule applies to: its path, status,
  and the diff's added, removed, and context lines with line numbers.

Before sending, credentials the secret detector recognizes are replaced with
`[REDACTED:...]`, including private keys that span lines or are cut off by the
hunk, and long encoded lines. Detection is pattern-based, so an unrecognized
secret in the diff can still be sent. Not sent: files whose
current or previous path has a sensitive part (such as `.env*`, `*.pem`,
`.yarnrc.yml`, `.docker/`, `.aws/`, `*.tfvars`, or a file or folder name
containing `secret` or `credential`), other files and rules, source memory IDs,
path patterns, approval history, and commit revisions. Rules that contain a credential are never sent. Rules the
memory classifier considers confidential (for example security rules, or text
mentioning customers or tokens) are withheld unless `includeConfidentialRules`
(`--review-include-confidential`) is `true`. The snapshot does not record later sensitivity changes of the source
memory; revoke the rule if it must no longer be shared.

**Result.** The model must return JSON that names the rule ID and revision and,
for each suggestion, a path, side, line, rationale, and `low`, `medium`, or
`high` confidence. A response that deviates from the schema is rejected as a
whole. A suggestion is accepted only if it cites an added or removed line that
was sent without any redaction and its confidence is at least `medium`. A line
with even a partial redaction cannot be cited. Accepted
suggestions become `warning` findings from the `advisory_model_review`
evaluator; a removed-line citation is attached to the file, because findings
address only added lines. `onReview` receives the exact citation, confidence,
rule revision, and counts of discarded suggestions. A rationale that repeats
a changed line (from three characters, unless it is a single word), a longer
fragment, or at least eight characters of code such as
`input.amount` or `total ?? 0` from the diff,
resembles a credential, or contains a link or hidden characters is replaced.
This errs on the side of withholding, so prose that matches a code comment can
also be replaced; the citation always stays. Single identifiers, text that reads
like plain words such as `await refund` or `total-discount`, and shorter
expressions can remain. Treat remaining rationale text as untrusted and escape it when
rendering.

Diff text can try to manipulate the model. It is passed as JSON data separate
from the instructions, but the main safeguard is that model output is never
trusted: it cannot affect `enforcement`, and a review without accepted
suggestions is `unable_to_evaluate`, never `compliant`:

| `reason` | Meaning |
| --- | --- |
| `review_no_suggestions` | The model reported no concern. This is not verification. |
| `review_low_confidence`, `review_invalid_citation` | Every suggestion was discarded. |
| `review_invalid_output` | The response did not match the schema. |
| `review_not_enabled` | The evaluator was called without consent, or for an enforceable rule or typed assertion. |
| `review_provider_unavailable` | Review is enabled without a reviewer, in `check-pr` because the API key is missing. |
| `review_timeout`, `review_rate_limited`, `review_unsupported_capability`, `review_provider_error` | The request failed. |
| `review_rule_withheld`, `review_files_withheld` | Privacy rules prevented the request. |
| `review_input_too_large` | No file fits the size limit. |
| `review_budget_exhausted` | The request limit was reached. |

Defaults are a 30-second timeout, 60,000 serialized diff characters per
request, and 20 requests per evaluator instance; create one instance per
evaluation. Files that do not fit are omitted whole and, like withheld files,
listed in `unevaluatedPaths`. OpenMembrane does not store or log prompts, raw
responses, or provider error text. The reviewers call the endpoint directly
instead of through the provider SDKs, so no SDK environment variable can add
headers, credentials, logging, or tracing. They refuse redirects, so data only
reaches the configured endpoint, and connect to a local `http` model without any
proxy configured for Node. A failed request is not retried, and a response
above 1 MB counts as a failure. The provider's own retention policy
applies to what it receives.

## Migration

Version 1 is the first schema. Future versions will be introduced explicitly;
an older OpenMembrane that encounters a newer `schemaVersion` reports the
snapshot as invalid and asks you to upgrade rather than guessing at its meaning.
