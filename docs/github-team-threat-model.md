# GitHub Team Threat Model

This document covers the local client and the shared repository used by
[GitHub Team mode](deployment-modes.md#github-team). It describes the current
implementation. Controls are listed separately from [known gaps](#known-gaps),
so a control is never implied where only a recommendation exists.

Self-Hosted Team, Managed Team, and the daemon's own transport security are out
of scope. See [Daemon Protocol](daemon-protocol.md) for the latter.

## Summary

- The merged default branch of one dedicated private repository is the only
  source of shared memory. Proposal branches are never imported.
- Imported files are untrusted input. They are checked for structure, project,
  integrity, and detected secrets before they are saved.
- Those checks do not establish that a memory is true or harmless. **Anyone who
  can change the default branch can influence every teammate's AI tools.**
  Branch protection and human review are required for a safe deployment.
- OpenMembrane never collects, stores, or handles a GitHub token.

## Assets

| Asset | Why it matters |
|---|---|
| Local memory store and pending candidates | May hold internal knowledge that was never approved for sharing |
| Shared memories on the default branch | Retrieved by every teammate's AI tools |
| Pull requests and proposal branches | Expose proposed content to everyone with repository access, before approval |
| Local collaboration state | Selects the repository and checkout; records proposals, events, and the sync checkpoint |
| The user's `gh` and `git` credentials | May grant access well beyond the selected repository |
| Files and processes on the developer machine | Reachable by any command run as that user |

## Actors

| Actor | Trust |
|---|---|
| Local user | Trusted to select the repository and approve memory |
| AI tool calling OpenMembrane | Partly trusted; its input goes through redaction and policy |
| Teammate with write access | Trusted; can propose, and can merge or push where GitHub permits |
| Teammate with read access | Can read all shared memory, proposals, and history |
| Repository or organization owner | Trusted; controls visibility, membership, and branch rules |
| Compromised teammate account | Untrusted, but indistinguishable from the teammate |
| Outsider without repository access | Untrusted; excluded by GitHub's access control |

## Trust Boundaries

```mermaid
flowchart LR
  AI[AI tool] -->|redaction and policy| Client[Local client]
  Client <--> Store[(Local store)]
  Client -->|validated arguments| CLI[User's gh and git]
  CLI -->|user's own credentials| PR[Proposal branch and pull request]
  PR -->|human review and merge| Main[Default branch]
  Main -->|fetch, validate, import| Client
```

1. **AI tool to client.** Submitted content is redacted and evaluated by policy.
2. **Client to `gh`/`git`.** OpenMembrane supplies arguments. The tools own
   authentication.
3. **Client to repository.** Published content leaves the machine and becomes
   visible to everyone with repository access, including through Git history.
4. **Pull request to default branch.** GitHub and the team's branch rules
   enforce this boundary, not OpenMembrane.
5. **Default branch to client.** Repository content is untrusted until validated.

## Assumptions

- The operating system account, the `gh` and `git` executables, and the user's
  Git configuration are not compromised.
- The project directory is trusted. Its `.openmembrane/` directory is local
  state that selects the repository and holds memories; it should never come
  from someone else. OpenMembrane limits what that state can do (see
  [Local state and checkout](#local-state-and-checkout)) but cannot tell who
  wrote it.
- Everyone with write access to the selected repository is trusted.
- GitHub enforces repository access, branch protection, and pull request state.
- The team protects the default branch and reviews memory pull requests.

If one of these does not hold, the controls below do not guarantee containment.

## Threats

### Repository mis-selection

*Memory is published to, or imported from, the wrong repository.*

Controls:

- The user selects the repository. OpenMembrane never creates or infers one.
- Host, owner, and name must match strict patterns. `gh` and `git` are started
  with argument arrays and no shell.
- `project.json` must contain the same project ID and default branch. A
  non-empty repository without valid OpenMembrane metadata is refused.
- Guided connection requires confirmation to replace a repository and refuses
  while proposals are unresolved. Replacement detaches memories imported from
  the previous repository, and its pull requests are never touched again.

Residual risk: an *empty* repository is accepted for any project, so choosing the
wrong empty private repository is not detected. Published content remains in Git
history after removal.

### Visibility and ownership mistakes

*The repository is readable by people who should not see the memory.*

Controls:

- Both connection paths require a private repository.
- Guided connection also requires write permission and a non-archived
  repository, and repeats its checks immediately before saving.
- Before each publication, OpenMembrane confirms that the repository is still
  accessible under the same owner and name, and still private. Otherwise it
  pushes nothing, records `GITHUB_REPOSITORY_UNAVAILABLE` or
  `GITHUB_REPOSITORY_NOT_PRIVATE`, and schedules a retry that repeats the check.
- Before each import, a repository that is no longer private stops
  synchronization. Nothing is imported, existing memories stay in use, and a
  `GITHUB_REPOSITORY_NOT_PRIVATE` diagnostic is recorded.

Residual risk: a repository made public between the check and the push still
receives that memory, and memory published earlier is exposed regardless.
If GitHub cannot be asked before an import, but the repository can still be
fetched, the import continues. New collaborators, and changes to write
permission or archived state, are not checked. "Private" also says nothing about how many people have access. The
non-interactive `team configure` command does not check archived state or write
permission.

### Malicious or malformed repository data

*A repository writer supplies data that corrupts the store or misleads tools.*

Controls are described under [Validation and safe failure](#validation-and-safe-failure).

Residual risk:

- **Misleading content.** A well-formed memory containing false guidance or
  instructions aimed at an AI tool passes validation. Human review is the
  control.
- **Direct pushes.** OpenMembrane imports what is on the default branch and does
  not verify that it arrived through a pull request.
- **Hostile writers.** Memory IDs, paths, and checkout contents are restricted
  so that shared data stays inside OpenMembrane's storage. This reduces the harm
  a hostile writer can do, but validation is not a sandbox.
- **Resource use.** A repository with more than 1,000 memories, or a manifest
  larger than 1 MiB, is not synchronized, and each `gh` and `git` command has a
  time limit (see [Synchronization limits](#synchronization-limits)). The size
  of the Git history that is downloaded is not limited.

### Changed default branch

*The authoritative branch is renamed, replaced, or rewritten.*

Controls:

- The default branch is recorded when connecting and must match both
  `project.json` and `manifest.json`.
- Before each import and publication, the recorded branch is compared with the
  default branch on GitHub. If they differ, nothing is imported or published, the
  last imported memories stay in use, and a `GITHUB_DEFAULT_BRANCH_CHANGED`
  diagnostic asks the user to reconnect.
- If the recorded branch no longer exists, fetching fails and the last imported
  memories stay in use.

Reconnecting succeeds only when `project.json` and `manifest.json` name the new
default branch, so update them first.

Residual risk: if GitHub cannot be asked during an import, but the repository can
still be fetched, the recorded branch is used. A branch replaced under the same
name is not detected, and a force-push is processed like any other change.

### Compromised local `gh` context

*The `gh` login, configuration, or executable is wrong or attacker-controlled.*

Controls:

- `gh` authentication is checked for the target host when connecting. Guided API
  calls are pinned to `github.com`.
- The daemon removes GitHub credential variables from every `gh` and `git` call,
  so it uses the stored login rather than an inherited token.
- Guided connection discloses that the login may reach other repositories.

Residual risk: OpenMembrane cannot limit what the login can do or detect a
replaced executable. `git` uses its own credential configuration and may act as
a different account from `gh`. The user's own Git configuration still applies,
except for the settings listed below. `gh` runs in the project directory.

### Local state and checkout

*Stored state or the memory checkout makes the client act outside its storage.*

Controls:

- The stored checkout path is not trusted. The checkout is always located inside
  local storage, and only a directory name that OpenMembrane generates is
  accepted from the configuration.
- Before each Git command in the checkout, its configuration must contain only
  known, harmless settings. Before each command that does more than read
  committed files, the checkout must also not contain another repository. An
  unexpected checkout is not used: refresh records a
  `GITHUB_CHECKOUT_UNTRUSTED` diagnostic and keeps existing memories, and
  publication fails.
- Git commands in the checkout run without hooks, file-system monitors,
  symlinks, or submodules. **This includes the user's global hooks**, so a
  machine-wide commit or push scanner does not check memory publications.
- Files are never written through a symlink in the checkout. A committed symlink
  at a path OpenMembrane writes is published as a regular file.
- Identifiers read from local state are validated before they are used in a file
  path or as a command argument.

Reconnecting the same repository replaces an unusable checkout. A checkout that
was customized by hand or by a Git template can be refused for the same reason;
reconnecting also resolves that.

Residual risk: local state still chooses which repository receives and supplies
memory. The controls cover the checkout, not every file under `.openmembrane/`.

## Validation and Safe Failure

| Input | Validation | On failure |
|---|---|---|
| `project.json` | Known keys only, schema version, project ID, default branch | Connection is refused |
| `manifest.json` | Known keys only, schema version, project ID, default branch | Nothing is imported |
| `memories/<id>.json` | Known keys only, valid field values, project ID, ID usable as a plain file name, path matches ID, no `secret` sensitivity, no detected secret | That record is quarantined |
| Content hash | SHA-256 must equal the manifest entry | That record is quarantined |
| Duplicate manifest IDs | Each ID must be unique | All records with that ID are quarantined |

Failure behavior:

- Quarantined records are not saved. Valid records in the same snapshot are
  still imported, and local events record the quarantine.
- An incomplete import does not advance the checkpoint, so it is retried.
- The manifest alone decides removals. A memory it no longer lists is removed
  even if another record is quarantined. A manifest with duplicate or
  malformed IDs removes nothing. A listed but quarantined record keeps
  its previously imported version.
- Failed fetches leave existing memories available. Retrieval continues with
  possibly stale data.
- A shared memory that differs from active local content with the same ID
  becomes a `conflict`. The local content is not overwritten. A new memory that
  only waits for its review is not in use, so the merged version is imported even
  when reviewers edited it.
- If the closure or merge of a pull request cannot be saved, refresh records
  `GITHUB_REVIEW_STATE_NOT_SAVED`, existing memories stay available, and the
  next refresh tries again.
- A publication is refused if the current default-branch snapshot is invalid.
  Failures are stored as `sync_failed` with a safe diagnostic and retried with
  exponential backoff from one minute to one hour.

- An open pull request that conflicts with the default branch is updated only if
  no change of a reviewer or teammate can be lost. Otherwise the branch stays
  unchanged and a person has to decide. See
  [Conflicting pull requests](github-team-reference.md#conflicting-pull-requests).
- An update of an open pull request is not pushed if it would undo a reviewer's
  decision on the branch, including after a lost answer or a rewritten branch.
  The commits OpenMembrane pushed are recorded locally by hash. Commit subjects
  can be imitated, so they only identify commits of proposals from versions that
  recorded no hashes. See [Proposals](github-team-reference.md#proposals).
- Each publication first discards uncommitted files in its managed checkout.
  Files left by an interrupted publication cannot become part of another pull
  request.

### Synchronization limits

| Limit | Value | When reached |
|---|---|---|
| `gh` command, or local `git` command | 30 seconds | The command is stopped and treated as failed |
| `git` fetch, push, or remote listing | 60 seconds | The command is stopped and treated as failed |
| `git` clone | 2 minutes | Connection fails |
| Reading all memories for one refresh or publication | 60 seconds in total | Nothing is imported or published |
| Memories in one repository | 1,000 | Nothing is imported or added |
| Size of `manifest.json` | 1 MiB | Nothing is imported or published |

Exceeding the memory or manifest limit records `GITHUB_MEMORY_LIMIT_EXCEEDED`.
Existing memories stay in use, and removals are not processed. At exactly 1,000
memories, existing ones can still be updated or removed. Above the limit, remove
memories on the default branch directly. The limits cannot be configured.

Reading also stops as soon as one memory read times out. A stopped read records
`GITHUB_SYNC_TIMED_OUT`. Retrieval continues with the existing memories, and the
next refresh or publication retry reads the memories again. After a pull request
check times out, the remaining checks wait for the next refresh.

An accepted memory is recorded as a proposal first and then saved locally as not in
use, both before the first GitHub request. If the daemon stops at any point, the
memory stays unused until it is reviewed, and the next retry publishes it. If the
approval of a candidate stopped halfway, rejecting or editing the candidate
withdraws the queued proposal. Once its content may be on GitHub, this is refused,
because only the pull request can decide then, and a bulk rejection changes nothing.

A push that reaches its time limit may already have been accepted by GitHub. The
proposal stays `sync_failed` until a push is confirmed, even when its pull request
is already open. The proposal and its branch are saved before the push. The retry
looks for an open, closed, or merged pull request of that branch before it creates
one, and waits if GitHub cannot answer. Diagnostics for stopped imports are recorded once until the daemon
restarts or the repository is reconnected.

The content hash detects inconsistency or corruption. It is not a signature: a
writer who can change a memory can also change the manifest.

## Redaction and Policy

**Before publication**

1. Submitted content is redacted, then evaluated for secrets, size, raw code,
   noise, and unsafe content.
2. High-confidence facts, coding rules, and testing rules can be accepted
   automatically and are then proposed without a separate local approval.
   Other accepted types wait for the user. Secret candidates cannot be approved.
3. Content edits are evaluated again before an update is proposed.
4. Local source and evidence metadata is removed. The complete shared record is
   validated and scanned for secrets.
5. The pull request description contains the memory ID, type, scope, sensitivity,
   and kind of change. The content itself is in the changed file.

**After import**

Imported records receive the validation above. The noise, safety, and size
policies are *not* applied again. This is deliberate: the reviewed default branch
decides, and every client must import the same memories. Filters that differ
between client versions would give teammates different knowledge.

Secret detection is pattern-based and can miss secrets. The import scan examines
both the stored JSON text and the decoded values. Reviewers must check proposals
for secrets: a secret pushed to a proposal branch is exposed even if the pull
request is never merged, and must be rotated.

`confidential` memories are never accepted automatically. In GitHub Team projects,
bulk approval skips them, so each one needs its own approval before it is
published. They can be shared because this label also covers ordinary security
rules. Later edits of an approved memory are published without another question.
This differs from static exports, which
omit them by default, and the knowledge gate, which never accepts them.

**Local configuration**

The collaboration configuration is stored under `.openmembrane/`, which must
stay out of the project's version control. It contains the repository address,
checkout path, and initialization state, and no credential. Its only protection
is the project directory's own file permissions; there is no integrity check.
The checkout path is therefore not relied on; see
[Local state and checkout](#local-state-and-checkout).

## Retrieval Eligibility

| Content | Shared with teammates by import | Retrieved locally |
|---|---|---|
| Pending candidate | No | No |
| Proposed, `sync_failed`, or `conflict` proposal | No | Not the proposal; an existing active version stays available |
| Closed without merging | No | No; an existing active version stays available |
| Merged to the default branch and valid | Yes | Only if imported without conflict and `active` |
| Quarantined | No | No; a previously imported version stays available |

Enforcement:

- Import reads only the recorded default branch.
- Proposals are kept in a separate store that retrieval does not query.
- Retrieval returns only memories with `active` status.
- A proposal becomes `active` only when GitHub reports it merged **and** the
  merged content was imported, or its removal was applied. A merge that happens
  after the default branch was fetched waits for the next refresh.

There is one local exception. An accepted memory is saved as active on the
author's machine before its first publication attempt and is set aside when the
attempt ends. It can be visible to that user in between, or for longer if the
process stops at that point. Teammates are not affected.

## Credential Boundary

- OpenMembrane does not ask for, read, store, log, or transmit GitHub tokens.
- Login is delegated to `gh auth login`, in the user's own terminal.
- `gh` and `git` use credentials they manage themselves. `gh` may store them in
  plain text when no system keyring is available.
- Cancelling a connection does not revoke the login. Use
  `gh auth logout --hostname github.com`.

See [Security and Privacy](security-and-privacy.md#secret-and-sensitive-data-handling)
for the environment variables that the daemon removes.

## Supported Environments

GitHub Team is tested with **GitHub.com only**. Guided connection accepts only
GitHub.com. Repository addresses and the non-interactive command accept another
host where the `gh` contract permits, but **GitHub Enterprise Server is not
supported**, and this model makes no security claim about it.

## Deployment Guidance

Repository owners should:

- use a repository dedicated to one OpenMembrane project;
- grant access only to people who may read all of its memory and history;
- after initialization, require reviewed pull requests on the default branch,
  and block force-pushes and direct pushes, including by administrators;
- review memory as instructions that AI tools will follow, not as notes;
- reconnect clients after renaming or replacing the default branch, and update
  the OpenMembrane metadata to match;
- check visibility and collaborators periodically.

Initialization pushes `project.json` directly to the default branch. Enable
branch protection after the first memory has been proposed.

Users should:

- use GitHub Team only in project directories they trust, and delete any
  `.openmembrane/` directory that arrives with a cloned or downloaded project;
- confirm the repository owner and name before connecting;
- use a `gh` login with the least access that works;
- rotate any secret that reaches a proposal, then remove it from history.

## Known Gaps

These are limitations of the current implementation, not planned guarantees.

| Gap | Current mitigation |
|---|---|
| Collaborator changes are not detected | Owner reviews repository settings |
| Direct pushes are imported like merged pull requests | Branch protection |
| Noise, safety, and size policies are not applied to imported content, by design | Pull request review |
| Individually approved `confidential` memories are published | User declines approval; reviewers see the sensitivity |
| Offline clients keep serving removed memories | Restore connectivity |
| The size of downloaded Git history is not limited | Clone and fetch time limits |
| Local project state selects the repository without an integrity check | Use trusted project directories |
| Global Git hooks do not run on memory publications | Pull request review |

## Verification

Automated tests cover the main controls:

| Area | Tests |
|---|---|
| Format validation, publication, import, removals, quarantine, conflicts, retries | `tests/unit/GitHubTeamService.test.ts`, `tests/GitHubProposalConflicts.test.ts` |
| Individual approval of `confidential` memories | `tests/serviceOperations.test.ts` |
| Repository eligibility and replacement | `tests/unit/GitHubTeamOnboarding.test.ts` |
| Local configuration and proposal persistence | `tests/unit/CollaborationStore.test.ts` |
| Repository recheck, default branch changes, memory limit | `tests/unit/GitHubTeamService.test.ts` |
| Command time limits | `tests/unit/GitHubCheckoutSafety.test.ts`, `tests/unit/GitHubTeamService.test.ts` |
| Checkout trust and Git hardening | `tests/unit/GitHubCheckoutSafety.test.ts`, `tests/unit/GitHubTeamService.test.ts` |
| Memory ID and secret validation | `tests/unit/GitHubRepository.test.ts` |
| Storage path containment | `tests/unit/directoryStore.test.ts`, `tests/unit/CollaborationStore.test.ts` |
| Daemon credential filtering | `tests/integration/daemon/github.test.ts` |

Update this document when a change affects repository validation, publication,
import, retrieval eligibility, or how `gh` and `git` are invoked.
