# Onboarding an Existing Project

This guide walks through the complete repository bootstrap workflow: turning
an existing project's code and documentation into reviewed OpenMembrane
memories. The reference details (every CLI flag, outcome and exit code) live in
[Existing project bootstrap](../README.md#existing-project-bootstrap); design
and privacy details live in [Architecture](architecture.md#repository-bootstrap)
and [Security and Privacy](security-and-privacy.md#consented-repository-extraction).

Bootstrap only ever creates **pending proposals**. Nothing becomes project
memory until you approve it, and nothing is scanned until you consent.

## 1. Prerequisites

- The OpenMembrane daemon is running (`openmembrane start`).
- An LLM extractor is explicitly configured and enabled in the daemon
  (`OPENMEMBRANE_EXTRACTION_PROVIDER`, `OPENMEMBRANE_EXTRACTION_ENABLED=true`,
  and optionally `OPENMEMBRANE_EXTRACTION_BASE_URL`). A local
  OpenAI-compatible model works; the deterministic fallback cannot analyse
  code. Restart the daemon after changing extraction configuration.
- The project folder is inside a Git repository with at least one commit. Git
  supplies the ignore rules; OpenMembrane never falls back to scanning every
  file in a non-Git folder. Status reports a `prerequisite` with guidance
  instead.

Open the project in either surface: the review UI's **Overview > Understand the
existing project** section, or the CLI from the repository root or a monorepo
component directory. Both surfaces talk to the same daemon and show the same
state, tokens, runs and proposals.

## 2. Check status and the extraction destination

```sh
openmembrane bootstrap status --output json
```

Status shows whether a scan is possible, the **extraction destination** that
selected files will be sent to, the current snapshot commit, the latest run
outcome, and how much repository knowledge already exists. Do not consent if
the destination is not allowed to receive your code. The first MCP
rules/context retrieval also invites a scan once; the AI tool should surface
that invitation, never accept it for you.

## 3. Choose the source, budget and files

- **Source:** the working tree is the default: tracked files including
  uncommitted edits, plus untracked, non-ignored files that you select
  explicitly. Choose `--source snapshot` (UI: *Committed snapshot*) to analyse
  `HEAD` instead.
- **Budget:** standard is 100 files, 64 KiB per file, 1 MiB total, 400
  candidate outputs and 5 minutes per attempt. Expanded is 200 files, 128 KiB,
  4 MiB, 800 outputs and 10 minutes, and requires explicit confirmation
  (`--budget expanded --confirm-expanded-budget`).
- **Always excluded:** ignored untracked files, known secret filenames,
  dependencies, generated output, lockfiles, OpenMembrane data, binaries,
  symlinks and submodules. Git only ignores files it does not already track:
  a tracked file that also matches an ignore pattern (for example a committed
  `config/local.json` under a `config/local*` rule) is still listed and eligible from both
  the working tree and the snapshot. Leave such files out of your selection if
  they should not be sent, or remove them from Git tracking.
- **Monorepos:** run from (or open) the component directory; selection and
  paths stay relative to that project and never widen to the whole repository.

```sh
openmembrane bootstrap plan --files README.md,src/rules.ts
```

The plan previews the exact files, source bytes and an input-token estimate,
and returns a selection token bound to that content.

## 4. Consent and scan

```sh
openmembrane bootstrap accept --consent-token <from-status> --selection-token <from-plan> --files README.md,src/rules.ts
```

Pass `accept` the same `--files`, `--source` and `--budget` you used for
`plan`, and repeat `--confirm-expanded-budget` for an expanded budget; for
example `bootstrap accept ... --source snapshot --budget expanded
--confirm-expanded-budget` after a snapshot plan with the expanded budget. A
mismatch invalidates the selection token and nothing is scanned. Missing
consent, selection or expanded-budget confirmation fails with
`BOOTSTRAP_CONSENT_REQUIRED` on both surfaces (CLI exit code `3`).

In the UI, choose **Preview selected scope** and then **Allow scan and extract
proposals**. GitHub merged-PR lookup is a separate opt-in
(`--lookup-pull-requests`). Selected files are secret-redacted before they are
sent. If a selected working-tree file changes after the preview, the scan
stops as `changed_files` and must be previewed again. Choosing **Do not scan**
(`bootstrap decline`) is persisted and does not affect ordinary session memory.

While a scan runs, status and the UI report processed files and candidate
outputs against the budget. A scan started from either surface is visible to
the other with the same run ID. Cancel with `openmembrane bootstrap cancel
--run-id <id>` or **Cancel this scan**; proposals already extracted stay
pending. The cancel command exits `0`; the `accept` or `retry` command whose
scan was cancelled exits `6`.

## 5. Read the outcome and run history

```sh
openmembrane bootstrap runs --limit 10
```

Each run records a distinct outcome (for example `findings`, `no_findings`,
`partial`, `rate_limited`, `cancelled` or `interrupted`), file coverage and
candidate counts, but never paths, source, prompts or provider responses. The
newest 50 runs per project root and database survive daemon restarts. A run
interrupted by a crash is marked `interrupted` and is never rescanned
automatically.

## 6. Review the proposals

Use **Review proposals from this scan** in the UI, or
`openmembrane candidates list --run-id <id>`, to see only this run's proposals.
Each proposal shows its file and line evidence, whether the evidence is
documented intent, observed implementation or an inference, and whether it
came from uncommitted working-tree content. Evidence freshness (`unchanged`,
`changed`, `missing` or `unavailable`) is recomputed from the current working
tree whenever proposals or memories are listed.

Edit, approve or reject proposals individually, or approve a whole run with
`openmembrane candidates approve-all --run-id <id>`. Proposals that
contradict a saved memory need an explicit
[decision](architecture.md#contradictions) in the review UI or with
`openmembrane candidates resolve`; bulk approval skips and reports them (CLI
exit code `5`).

## 7. Retry or rerun

After a failure, cancellation or decline, use `bootstrap retry` (UI: **Allow
scan retry**) with fresh consent and selection tokens. Up to three retries are
allowed after failure; each one is a new, bounded run over the confirmed scope
that deduplicates against pending and active knowledge. A successful scan is
never repeated automatically; **Start another scan** reruns it explicitly
without using the retry allowance.

## Automation and exit codes

Bootstrap CLI commands never prompt, open a browser or start the daemon, so
they are safe in CI. Use `--output json`; errors go to stderr as
`{"error":{"code","message","diagnosticId","exitCode"}}`.

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Unexpected failure or timeout; check status before retrying |
| `2` | Invalid usage, invalid request, or refused by policy |
| `3` | Consent or expanded-budget confirmation required |
| `4` | Prerequisite unavailable (daemon, Git snapshot, or extractor) |
| `5` | Partial completion; results are still printed |
| `6` | The scan was cancelled; partial proposals remain pending |

## GitHub Team projects

In [GitHub Team mode](deployment-modes.md#github-team), bootstrap stays local:

- Pending proposals, consent, run history, checkpoints and evidence never sync.
- Approving a proposal follows the normal per-memory publication rules: one
  proposal pull request per memory.
- Local-only repository provenance (file paths, line ranges, evidence hashes,
  snapshot commits, PR references and absolute paths) is stripped from the
  shared memory. Teammates see the memory content, not your scan evidence.
- Only active memory can enter the [knowledge gate](knowledge-gate.md). A
  bootstrap proposal must be approved first, and in Team mode its pull request
  must be merged. The gate snapshot copies the rule text, never the repository
  provenance, and is never written to the team repository.

## Review UI accessibility

The bootstrap section is a labelled region with keyboard-operable controls.
File choices are grouped in a labelled fieldset. Scan progress uses a native
progress bar, and progress is announced only at 25%, 50% and 75% milestones.
State changes such as *running*, *finished*, *failed* and *cancelled* are
announced once through a polite status region rather than on every refresh.
Keyboard focus stays on the same control across refreshes, including the
*Scan history* and *Files included* disclosures, which also keep their open
state; it moves to the section heading when that control disappears or a
refresh fails. Notifications are announced through text-only regions
(assertive for errors, polite otherwise), separate from the visible toasts and
their Dismiss buttons. Repository paths and findings are always rendered as
escaped text.

## Limits

- Model findings are interpretations; verifying the evidence location does not
  verify the conclusion. Review every proposal.
- Secret redaction covers detected patterns, not every sensitive value.
- The scan does not fetch history, follow symlinks or submodules, or execute
  repository scripts.
- Uncommitted evidence has no Git blame, commit or PR attribution.
- Scans cover at most the selected budget; larger repositories need several
  focused selections.
