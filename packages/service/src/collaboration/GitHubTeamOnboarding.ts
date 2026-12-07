import type { CollaborationProposal, CollaborationStore } from "@openmembrane/core";
import type { CommandResult, GitHubCli } from "./GitHubCli";
import { validateProjectFile } from "./GitHubRepository";

export const githubTeamHost = "github.com";
export const githubLoginCommand = `gh auth login --hostname ${githubTeamHost} --web`;
export const repositoryPageSize = 100;

export interface GitHubRepositoryReference {
  host: string;
  owner: string;
  name: string;
}

export interface GitHubTeamOnboardingStatus {
  host: string;
  projectId: string;
  gh: { available: boolean; version?: string };
  git: { available: boolean; version?: string };
  authenticated: boolean;
  account?: string;
  connection?: { repository: GitHubRepositoryReference & { defaultBranch: string }; repositoryInitialized: boolean };
  unresolvedProposals: number;
  loginCommand: string;
}

export interface GitHubRepositoryListItem {
  owner: string;
  name: string;
  archived: boolean;
  canPush: boolean;
}

export type GitHubRepositoryListResult =
  | { kind: "listed"; repositories: GitHubRepositoryListItem[]; page: number; nextPage?: number; complete: boolean }
  | { kind: "rejected"; code: GitHubOnboardingErrorCode; message: string };

export type GitHubOnboardingErrorCode =
  | "GITHUB_CLI_UNAVAILABLE"
  | "GITHUB_AUTH_REQUIRED"
  | "GITHUB_RATE_LIMITED"
  | "GITHUB_REPOSITORY_LIST_FAILED";

export type GitHubRepositoryValidationCode =
  | "GITHUB_REPOSITORY_REFERENCE_INVALID"
  | "GITHUB_REPOSITORY_UNAVAILABLE"
  | "GITHUB_REPOSITORY_NOT_PRIVATE"
  | "GITHUB_REPOSITORY_ARCHIVED"
  | "GITHUB_REPOSITORY_READ_ONLY"
  | "GITHUB_REPOSITORY_NOT_EMPTY"
  | "GITHUB_REPOSITORY_INCOMPATIBLE"
  | "GITHUB_PROJECT_ID_MISMATCH"
  | "GITHUB_RATE_LIMITED";

export type GitHubRepositoryValidation =
  | {
    kind: "valid";
    repository: GitHubRepositoryReference & { defaultBranch: string };
    state: "empty" | "initialized";
  }
  | {
    kind: "invalid";
    code: GitHubRepositoryValidationCode;
    message: string;
    localProjectId?: string;
    repositoryProjectId?: string;
  };

export const unresolvedProposalStates: ReadonlySet<CollaborationProposal["state"]> = new Set(["proposed", "sync_failed", "conflict"]);

const writablePermissions = new Set(["ADMIN", "MAINTAIN", "WRITE"]);
const repositoryPart = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/;

export function parseRepositoryReference(text: string): GitHubRepositoryReference | undefined {
  const trimmed = text.trim();
  let path = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== githubTeamHost || url.search || url.hash || url.username || url.port) {
      return undefined;
    }
    path = url.pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  }
  const parts = path.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, name] = parts as [string, string];
  if (!repositoryPart.test(owner) || !repositoryPart.test(name)) return undefined;
  return { host: githubTeamHost, owner, name };
}

export async function inspectGitHubTeamOnboarding(
  github: GitHubCli,
  collaborationStore: CollaborationStore,
  projectId: string,
): Promise<GitHubTeamOnboardingStatus> {
  const [ghVersion, gitVersion, config, proposals] = await Promise.all([
    github.version(),
    github.gitVersion(),
    collaborationStore.getProjectConfig(projectId),
    collaborationStore.listProposals(projectId),
  ]);
  const ghAvailable = succeeded(ghVersion);
  let authenticated = false;
  let account: string | undefined;
  if (ghAvailable) {
    authenticated = succeeded(await github.authStatus(githubTeamHost));
    if (authenticated) {
      const viewer = await github.viewer();
      const login = succeeded(viewer) ? viewer.stdout.trim() : "";
      if (repositoryPart.test(login)) account = login;
    }
  }
  return {
    host: githubTeamHost,
    projectId,
    gh: { available: ghAvailable, ...versionLine(ghVersion) },
    git: { available: succeeded(gitVersion), ...versionLine(gitVersion) },
    authenticated,
    ...(account === undefined ? {} : { account }),
    ...(config?.mode === "github_team"
      ? { connection: { repository: config.repository, repositoryInitialized: config.repositoryInitialized ?? false } }
      : {}),
    unresolvedProposals: proposals.filter((proposal) => unresolvedProposalStates.has(proposal.state)).length,
    loginCommand: githubLoginCommand,
  };
}

export async function listGitHubRepositories(
  github: GitHubCli,
  input: { query?: string; page?: number },
): Promise<GitHubRepositoryListResult> {
  const page = input.page ?? 1;
  const result = await github.listViewerRepositories(page, repositoryPageSize);
  if (!succeeded(result)) {
    if (result.errorCode === "ENOENT") {
      return { kind: "rejected", code: "GITHUB_CLI_UNAVAILABLE", message: "GitHub CLI is unavailable. Install GitHub CLI and try again." };
    }
    if (isRateLimited(result)) {
      return { kind: "rejected", code: "GITHUB_RATE_LIMITED", message: "GitHub rate limits were reached. Wait a few minutes, or enter the repository as owner/name." };
    }
    if (/HTTP 401|auth login|not logged in/i.test(result.stderr)) {
      return { kind: "rejected", code: "GITHUB_AUTH_REQUIRED", message: "GitHub CLI is not authenticated for github.com." };
    }
    return { kind: "rejected", code: "GITHUB_REPOSITORY_LIST_FAILED", message: "OpenMembrane could not list GitHub repositories. Enter the repository as owner/name instead." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed)) {
    return { kind: "rejected", code: "GITHUB_REPOSITORY_LIST_FAILED", message: "GitHub returned an unexpected repository list." };
  }
  const query = input.query?.trim().toLowerCase() ?? "";
  const repositories = parsed.flatMap((value): GitHubRepositoryListItem[] => {
    const item = record(value);
    const owner = record(item?.owner)?.login;
    if (!item || typeof owner !== "string" || typeof item.name !== "string" || item.private !== true) return [];
    if (query && !`${owner}/${item.name}`.toLowerCase().includes(query)) return [];
    return [{
      owner,
      name: item.name,
      archived: item.archived === true,
      canPush: record(item.permissions)?.push === true,
    }];
  });
  const complete = parsed.length < repositoryPageSize;
  return { kind: "listed", repositories, page, ...(complete ? {} : { nextPage: page + 1 }), complete };
}

export async function validateGitHubRepository(
  github: GitHubCli,
  projectId: string,
  repository: GitHubRepositoryReference,
): Promise<GitHubRepositoryValidation> {
  if (repository.host !== githubTeamHost || !repositoryPart.test(repository.owner) || !repositoryPart.test(repository.name)) {
    return invalid("GITHUB_REPOSITORY_REFERENCE_INVALID", "Enter an existing GitHub.com repository as owner/name or https://github.com/owner/name.");
  }
  const nameWithOwner = `${repository.owner}/${repository.name}`;
  const viewResult = await github.repositoryAccessView(`${githubTeamHost}/${nameWithOwner}`);
  if (!succeeded(viewResult)) {
    return isRateLimited(viewResult)
      ? invalid("GITHUB_RATE_LIMITED", "GitHub rate limits were reached. Wait a few minutes and try again.")
      : invalid("GITHUB_REPOSITORY_UNAVAILABLE", "The repository does not exist or this GitHub account cannot access it.");
  }
  const view = parseAccessView(viewResult.stdout, nameWithOwner);
  if (!view) return invalid("GITHUB_REPOSITORY_UNAVAILABLE", "GitHub returned unexpected repository details.");
  if (!view.isPrivate) return invalid("GITHUB_REPOSITORY_NOT_PRIVATE", "The repository is public. GitHub Team mode requires a private repository.");
  if (view.isArchived) return invalid("GITHUB_REPOSITORY_ARCHIVED", "The repository is archived and cannot accept memory proposals.");
  if (!writablePermissions.has(view.viewerPermission)) {
    return invalid("GITHUB_REPOSITORY_READ_ONLY", "This GitHub account cannot push to the repository. Ask for write access.");
  }
  const defaultBranch = view.defaultBranch ?? "main";
  const [owner, name] = view.nameWithOwner.split("/") as [string, string];
  const reference = { host: githubTeamHost, owner, name, defaultBranch };
  if (view.isEmpty) return { kind: "valid", repository: reference, state: "empty" };

  const file = await github.repositoryFile(view.nameWithOwner, ".openmembrane/project.json");
  if (!succeeded(file)) {
    if (isRateLimited(file)) return invalid("GITHUB_RATE_LIMITED", "GitHub rate limits were reached. Wait a few minutes and try again.");
    if (/HTTP 404|Not Found/i.test(file.stderr)) {
      return invalid("GITHUB_REPOSITORY_NOT_EMPTY", "The repository already has unrelated content. Choose an empty repository or one initialized by OpenMembrane.");
    }
    return invalid("GITHUB_REPOSITORY_UNAVAILABLE", "OpenMembrane could not read the repository metadata.");
  }
  const metadata = validateProjectFile(file.stdout, projectId);
  if (metadata.kind === "quarantined" && metadata.repositoryProjectId !== undefined) {
    return {
      kind: "invalid",
      code: "GITHUB_PROJECT_ID_MISMATCH",
      message: `The repository belongs to OpenMembrane project "${metadata.repositoryProjectId}", but this project is "${projectId}". ` +
        `Rerun with --project ${metadata.repositoryProjectId} or set OPENMEMBRANE_PROJECT_ID=${metadata.repositoryProjectId} if this is the same project.`,
      localProjectId: projectId,
      repositoryProjectId: metadata.repositoryProjectId,
    };
  }
  if (metadata.kind !== "valid" || metadata.value.defaultBranch !== defaultBranch) {
    return invalid("GITHUB_REPOSITORY_INCOMPATIBLE", "The repository has OpenMembrane metadata this version cannot use.");
  }
  return { kind: "valid", repository: reference, state: "initialized" };
}

function invalid(code: GitHubRepositoryValidationCode, message: string): GitHubRepositoryValidation {
  return { kind: "invalid", code, message };
}

function parseAccessView(stdout: string, nameWithOwner: string): {
  nameWithOwner: string; isPrivate: boolean; isArchived: boolean; isEmpty: boolean; viewerPermission: string; defaultBranch?: string;
} | undefined {
  let value: Record<string, unknown> | undefined;
  try {
    value = record(JSON.parse(stdout));
  } catch {
    return undefined;
  }
  if (!value || typeof value.nameWithOwner !== "string" || value.nameWithOwner.toLowerCase() !== nameWithOwner.toLowerCase() ||
    value.nameWithOwner.split("/").length !== 2 || typeof value.isPrivate !== "boolean" ||
    typeof value.isArchived !== "boolean" || typeof value.isEmpty !== "boolean" || typeof value.viewerPermission !== "string") {
    return undefined;
  }
  const branch = record(value.defaultBranchRef)?.name;
  return {
    nameWithOwner: value.nameWithOwner,
    isPrivate: value.isPrivate,
    isArchived: value.isArchived,
    isEmpty: value.isEmpty,
    viewerPermission: value.viewerPermission,
    ...(typeof branch === "string" && branch.trim() !== "" ? { defaultBranch: branch } : {}),
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function versionLine(result: CommandResult): { version?: string } {
  const line = succeeded(result) ? result.stdout.split("\n")[0]?.trim() : undefined;
  return line ? { version: line.slice(0, 200) } : {};
}

function isRateLimited(result: CommandResult): boolean {
  return /rate limit|HTTP 429/i.test(result.stderr);
}

function succeeded(result: CommandResult): boolean {
  return result.exitCode === 0;
}
