# GitHub Team Reference

This document defines the shared repository format, the setup checks, and the
`gh` and `git` operations of GitHub Team mode. See
[Deployment Modes](deployment-modes.md#github-team) for the user guide and the
[GitHub Team Threat Model](github-team-threat-model.md) for risks and controls.

## Repository Format

One private repository holds the accepted memory of one OpenMembrane project.
Static exports are not part of this format.

```text
.openmembrane/project.json         Identifies the project
.openmembrane/manifest.json        Lists every accepted memory and its hash
.openmembrane/memories/<id>.json   One file per accepted memory
```

All files are UTF-8 JSON, indented by two spaces, with a final newline.
OpenMembrane does not read other files.

### `project.json`

| Key | Value |
|---|---|
| `schemaVersion` | `1` |
| `projectId` | OpenMembrane project ID |
| `defaultBranch` | Name of the authoritative branch |

### `manifest.json`

It has the same three keys, and:

| Key | Value |
|---|---|
| `generatedAt` | Time the first manifest was written. Later proposals keep it, so that they do not conflict with each other. Not used for decisions |
| `memories` | `{ "id", "contentHash" }` for each accepted memory, sorted by ID |

`contentHash` is the SHA-256 of the memory file as OpenMembrane writes it, in
lowercase hexadecimal.

### `memories/<id>.json`

| Key | Value |
|---|---|
| `id` | Stable identity of the memory. It never changes when the memory is edited |
| `projectId` | Must match `project.json` |
| `type`, `scope`, `confidence`, `sensitivity`, `status` | One of the values defined by OpenMembrane. `secret` sensitivity is not allowed |
| `content`, `reason`, `tags` | The memory itself |
| `createdAt`, `updatedAt` | ISO 8601 times |
| `approvedAt`, `supersededBy`, `supersededAt` | Optional |

An ID has 1 to 128 letters, digits, dots, underscores, or hyphens, starts with a
letter or digit, and is not a reserved Windows device name. Local source and
evidence data is never written.

### What counts as accepted

- Only the default branch is authoritative. A memory is shared when the manifest
  on that branch lists it and its file is valid.
- A memory that the manifest no longer lists is removed from every client at its
  next refresh.
- Pending, proposed, and rejected memories never appear on the default branch, so
  the format has no field for them.

### Compatibility

- Readers accept exactly the keys above. Unknown keys and other schema versions
  are invalid.
- An invalid `manifest.json` stops imports and publications. `project.json` is
  checked when connecting. An invalid memory file is skipped and quarantined.
  Existing local memories stay in use. See [Validation and Safe Failure](github-team-threat-model.md#validation-and-safe-failure).
- Changing the format requires a new schema version. Older clients then stop
  synchronizing instead of misreading the data.

## Proposals

Each memory is proposed in its own pull request. An edit updates the pull request
that is still open for the same memory, or opens a new one. Approving a memory
that replaces others also removes those in the same pull request, but only in the
version you decided about. If the default branch has a newer version by then, that
memory stays, the description says so, and `GITHUB_REMOVAL_SKIPPED` is recorded.
If only that description cannot be saved, a later retry adds it without touching
the branch.

Before OpenMembrane updates an open pull request, it compares the branch with the
version it published last. Nothing is pushed, and `GITHUB_PROPOSAL_CONFLICT` is
recorded, if your change would undo something a reviewer decided there, such as

- an edit of the proposed memory or of another one,
- keeping a memory that the proposal removes, or
- adding or removing a memory in the manifest.

The same applies if a teammate already has an open pull request on the branch.

Merge or close the pull request first. Repeat your change afterwards if it is
still needed and was not proposed again. Merging the default branch into the
proposal branch is not such a change, nor is an edit that already matches yours.
OpenMembrane recognizes its own commits by the hashes that it stores with the
proposal, not by their subject.

Editing or superseding a shared memory works the same way: if the default branch
has a newer version than the local copy you changed, nothing is published and
`GITHUB_MEMORY_CHANGED` is recorded. Retrieval imports the newer version; review
it and repeat the change. If the team removed the memory meanwhile, the change is
not published either and ends as `rejected`, unless its pull request is still open.
An edit form that stays open during such an import is
not detected: its text is published as a change of the imported version.
**Pull requests are the shared history**, including rejections. The repository
files contain no proposal data.

- New memory: branch `openmembrane/memory/<id>`.
- Later change: branch `openmembrane/memory-update/<id>/<timestamp>`.
- The description starts with `<!-- openmembrane:memory=<id> -->`, which is how a
  client finds its open pull request again. Keep this line.
- OpenMembrane only rewrites the part of the description from that line to
  `<!-- /openmembrane:memory -->`. Write your own notes before or after it.

### Conflicting pull requests

Every proposal changes `manifest.json`, so merging one pull request can make
another conflict. The client that opened the other one notices this when memories
are retrieved, and then merges the default branch into the proposal branch. It
adds a commit to the version it read and pushes nothing if the branch changed or was
deleted meanwhile. Each retrieval updates at most one pull request, so several
conflicts take several retrievals. Publications that are due for a retry and
conflicts take turns. Edits that reviewers made to the proposed
memory are kept. GitHub can require a new approval after this commit, depending on
the repository's branch rules.

OpenMembrane does not touch the branch and records `GITHUB_PROPOSAL_CONFLICT` if
the result needs a decision:

- the default branch also changed or removed the same memory,
- the proposal branch contains other changes than its own memory,
- a reviewer took back a removal that the proposal contained, or
- the proposed memory on the branch is invalid.

Resolve such a conflict on GitHub, or close the pull request and propose the
memory again. Other failures record `GITHUB_PROPOSAL_CONFLICT_NOT_RESOLVED` and are
tried again with increasing delay.

### Local proposal states

Each client also records the proposals it created, in its local store:

| State | Meaning | Next step |
|---|---|---|
| `proposed` | The pull request is open | Merge or close it |
| `sync_failed` | Publishing failed. Reviewers may not have the latest version | Retried automatically with increasing delay, on the same branch. An edit accepted during the delay replaces the pending content. If the earlier push did arrive, only the description is updated. If the pull request was closed after you last accepted the content, it becomes `rejected` instead; if it was closed at least five minutes before that, the newer content gets a new pull request. With less time between them the order is uncertain, because your clock and GitHub's may differ, and it becomes `rejected`. If it was merged and the default branch has the pending content, or the merged pull request lists a commit with it (reviewers may have edited it afterwards), it becomes `proposed` and the next import makes it `active`; otherwise the pending content gets a new pull request. While GitHub cannot report the pull request, nothing is published |
| `active` | The pull request was merged and the default branch was imported | None |
| `rejected` | The pull request was closed without merging, the candidate was rejected or edited locally before anything was sent, or the team removed the memory before an edit of it was published | Never proposed again automatically. Repeat the edit, or save a new memory again, to open a new pull request |
| `conflict` | The default branch has other content than an active local memory | Compare both, then edit the memory |

Only default-branch content is active for the team. Proposals are never
retrieved.

`openmembrane team proposals` lists each proposal with its content, state, pull
request, merge or closing time, who closed it, retry status, and events. The
closing person is known only if GitHub reports it. Each review event names its
pull request, so earlier attempts stay visible. Events recorded by older versions
have no pull request. OpenMembrane does not read
pull request comments, so the reason for a rejection is found in the pull
request. States are updated when memories are retrieved.

Event types: `proposal_created`, `review_created`, `review_updated`,
`review_changes_requested`, `review_merged`, `review_closed`, `retry_scheduled`,
`memory_imported`, `memory_removed`, `memory_quarantined`, and
`memory_conflicted`. Publishing errors are also listed by
`openmembrane diagnostics`.

## Setup

Local Private stays the default until a user connects a repository. A project
has one repository, which the user selects explicitly. OpenMembrane never
creates or chooses one.

| Check | Guided `team connect` | `team configure` |
|---|---|---|
| `gh` is installed and signed in to the host | Yes | Yes |
| The repository is reachable and private | Yes | Yes |
| It is empty or initialized for the same project ID | Yes | Yes |
| It is not archived and the account can write to it | Yes | No |
| The host is GitHub.com | Yes | No |
| Replacing another repository needs confirmation and no unresolved proposals (`proposed`, `sync_failed`, or `conflict`) | Yes | No |

A failed check returns a stable code and a safe message, changes nothing, and
never includes command output.

After setup, OpenMembrane stores only the project ID, mode, repository host,
owner, name and default branch, checkout path, initialization state, and
timestamps. It stores no credential.

## `gh` and `git` Operations

Commands run without a shell, with separate arguments. OpenMembrane never asks
for, reads, or passes a GitHub token. `gh` must support the options listed here;
no minimum version is enforced.

| Purpose | Command | Used result |
|---|---|---|
| Availability | `gh --version`, `git --version` | Exit code, version text |
| Sign-in check | `gh auth status --hostname <host>` | Exit code |
| Repository check | `gh repo view <repository> --json …` | Name, visibility, default branch. Guided setup also reads archived, empty, and permission |
| Repository list (guided) | `gh api user/repos` | Private repositories, one page at a time |
| Account name (guided) | `gh api user --jq .login` | Login |
| Metadata before cloning (guided) | `gh api repos/<repository>/contents/<path>` | File content |
| Find an open proposal | `gh pr list --head <branch> --state open --json number,url,body` | Matching pull request |
| Create or update a proposal | `gh pr create`, `gh pr edit` | Pull request URL, exit code |
| Proposal state | `gh pr view <number> --json …` | State, merge commit, times, review decision |
| Who closed it | `gh api repos/<repository>/issues/<number> --jq .closed_by.login` | Login, optional |
| Checkout | `git clone`, `git remote get-url`, `git ls-remote` | Exit code, branches |
| Read the default branch | `git fetch`, `rev-parse`, `show`, `diff --name-status`, `merge-base --is-ancestor` | Commit, files, changes |
| Publish | `git checkout`, `add -- .openmembrane`, `commit`, `push` | Exit code |

Connecting and retrieving use only reading operations on GitHub. Only publishing
an accepted memory pushes branches or changes pull requests. The first
publication to an empty repository also pushes the initial metadata to its
default branch. OpenMembrane never merges, closes, or force-pushes.

Each command has a time limit; see
[Synchronization limits](github-team-threat-model.md#synchronization-limits). A
command that fails, times out, or returns unexpected output counts as failed:
setup reports an error, retrieval continues with existing memories, and
publishing is retried later.

### Tested environments

The supported host is GitHub.com. Automated tests replace `gh` with fixed
responses and use real local Git repositories, on Windows, macOS, and Linux.
They do not contact GitHub. Before a release, run a manual test with a
disposable private repository: connect, propose, merge, retrieve, and close one
proposal without merging.

The commands accept another host, but GitHub Enterprise Server is not supported.
