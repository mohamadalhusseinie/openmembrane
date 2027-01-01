# OpenMembrane Deployment Modes

OpenMembrane is designed around distinct deployment modes. They define where
memory is stored, who owns the storage, and what may leave a developer's local
project. The current release ships **Local Private** and **GitHub Team**.

## Local Private

**Status:** Current and default mode.

Local Private stores OpenMembrane data in `.openmembrane/` in the project
directory by default. That directory is git-ignored. Approved memories,
pending candidates, audit events, and diagnostics remain in the local store.

No account or cloud service is required. External LLM extraction is separate
from the deployment mode: it is off unless explicitly configured, and secrets
are redacted before a configured provider is called.

## GitHub Team

**Status:** Current. Initial release limitations apply.

GitHub Team lets a team manually select one dedicated private GitHub
repository for each OpenMembrane project. The repository is owned and accessed
through the user's own installed and authenticated `gh` CLI; OpenMembrane does
not manage GitHub credentials.

Only accepted memory syncs. Each accepted memory is proposed in its own pull
request. Only memories merged to the repository's default branch become shared
project knowledge; the merged default branch is authoritative.

GitHub Team is initially tested with GitHub.com. Its `gh` integration accepts a
repository host, but GitHub Enterprise Server is not formally supported. The
selected repository must be dedicated, private, and either empty or already
initialized by OpenMembrane.

OpenMembrane imports any valid memory on the default branch, so protect that
branch and review memory pull requests. See the
[GitHub Team Threat Model](github-team-threat-model.md) for trust assumptions,
controls, known gaps, and deployment guidance, and the
[GitHub Team Reference](github-team-reference.md) for the repository format,
proposal states, and `gh` operations.

Bulk approval skips `confidential` candidates in GitHub Team projects. Approve
each one individually to share it. `openmembrane team proposals` shows the state
and history of your proposals.

Before publishing, OpenMembrane confirms that the repository is still accessible
and private. Importing also stops when the repository is no longer private. If
its default branch changes, synchronization stops until you reconnect. A repository can hold up to 1,000 memories. When synchronization
stops for one of these reasons, existing local memories stay available and a
diagnostic explains what to do. See
[Synchronization limits](github-team-threat-model.md#synchronization-limits).

### Connecting a repository

The guided flow (`openmembrane team connect` in a terminal, or **Team
repository** in the Review UI) connects only GitHub.com repositories and never
creates repositories:

1. Prerequisites: `gh` and `git` must be installed. If `gh` is not signed in to
   github.com, the flow offers `gh auth login --hostname github.com --web`.
   The CLI runs it in the current terminal after consent; the Review UI opens
   it in a separate terminal window (or shows the command to run manually).
2. Selection: pick from your private repositories (archived and read-only
   ones are flagged; search filters the current page), or enter `owner/name`
   or a GitHub URL.
3. Validation: the repository must be reachable, private, not archived,
   writable, and either empty or initialized for the same OpenMembrane
   project ID. Names are matched case-insensitively and stored with GitHub's
   canonical owner and name.
4. Confirmation: the flow shows the authentication disclosures below. Switching
   from another connected repository (compared by host, owner, and name)
   requires explicit replacement confirmation and is refused while publication
   proposals remain unresolved. A replacement detaches memories imported from
   the previous repository and clears its sync checkpoint; local memories are
   kept. If that cleanup fails, the previous connection and checkout stay in
   place and retrying the replacement completes it. Pull requests recorded
   for the previous repository are never inspected or edited after a
   replacement; later publications open new pull requests in the new
   repository. Reconnecting the same
   repository refreshes its initialization state
   and default branch, and replaces a local checkout that is missing or refused
   as untrusted. Git hooks, including global ones, do not run in this checkout.
5. Status: the flow reports **Connected** only after a fresh status read
   confirms GitHub Team mode with the selected repository; otherwise it
   reports the connection as unverified and asks you to check
   `openmembrane team status` before retrying. It also reports whether `gh`
   is authenticated and the repository is initialized. An empty repository is
   initialized with the first accepted team memory. Connection and
   initialization do not mean shared memory exists yet: shared memories
   appear after the first memory proposal is merged into the default branch
   and are imported on the next retrieval, so availability is reported as
   pending or unverified.

Disclosures shown before connecting:

- `gh` authentication may grant access beyond the selected repository.
- `gh` may store credentials in plain text when no system keyring is available.
- OpenMembrane never reads, stores, or transmits the GitHub token.
- Cancelling does not revoke the `gh` login; run
  `gh auth logout --hostname github.com` to remove it.

`openmembrane team configure` remains the non-interactive alternative for
scripts and other hosts.

GitHub Team does not sync pending candidates, raw transcripts, source excerpts,
diagnostics, or credentials. It is not a replacement for the local store and
does not change Local Private's default behavior.

Repository bootstrap stays local in GitHub Team projects: consent, run history,
checkpoints, pending proposals and repository evidence are never synced.
Approving a bootstrap proposal publishes it like any other memory, and the
local-only repository provenance (paths, line ranges, evidence hashes, snapshot
commits and PR references) is stripped from the shared memory. See
[Onboarding an Existing Project](repository-bootstrap.md#github-team-projects).

## Self-Hosted Team

**Status:** Planned.

Self-Hosted Team will allow an organization to run its team memory service and
storage in infrastructure it controls. Its hosting location, identity,
policies, and model-provider configuration will be determined by the deploying
organization.

## Managed Team

**Status:** Planned.

Managed Team will provide an OpenMembrane-operated team service with shared
memory and administration features. Its data handling, locations, and controls
will be specified when the mode is designed and released.

## Residency Language

Local Private data remains on the developer's machine unless the developer
explicitly configures an external LLM provider. GitHub Team data is stored
in the manually selected GitHub repository and is subject to GitHub's service
and the repository owner's configuration. Self-Hosted Team location is chosen
by the deploying organization.

Do not describe GitHub Team or a planned mode as Swiss-, EU-, or otherwise
region-hosted, and do not make compliance or data-residency claims without
documented guarantees that support those claims.

## Static Exports

Static exports are not GitHub Team sync. The `openmembrane export` CLI command
creates local instruction files for AI tools that cannot retrieve memory over
MCP. Those files may be committed by a project, and exporters omit
`confidential` memories by default. They do not implement shared-memory sync,
GitHub pull requests, or the approved-memory boundary used by GitHub Team.
