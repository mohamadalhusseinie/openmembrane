import { lstat, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type {
  CollaborationEvent,
  CollaborationProjectConfig,
  CollaborationProposal,
  CollaborationReview,
  CollaborationStore,
  DiagnosticsLogStore,
  MemoryEntry,
  MemoryStore,
  Relationship,
  SharedMemoryEntry,
} from "@openmembrane/core";
import { normalizeOpenMembraneError, OpenMembraneError } from "@openmembrane/core";
import { createId, nowIso } from "@openmembrane/shared";
import { readBoundedFile } from "../boundedFileRead";
import { ensureRealDirectory, replaceFile } from "./checkoutSafety";
import {
  createManifestFile,
  createMemoryFile,
  createProjectFile,
  isSafeMemoryId,
  manifestFilePath,
  memoryFilePath,
  sharedMemoryContentHash,
  validateManifestFile,
  validateMemoryFiles,
  validateProjectFile,
} from "./GitHubRepository";
import {
  commandTimedOutErrorCode,
  GitHubCli,
  githubCommandTimeoutsMs,
  untrustedCheckoutErrorCode,
  type CommandResult,
  type GitHubPullRequestView,
  type GitHubRepositoryView,
} from "./GitHubCli";
import {
  githubTeamHost,
  inspectGitHubTeamOnboarding,
  listGitHubRepositories,
  unresolvedProposalStates,
  validateGitHubRepository,
  type GitHubRepositoryListResult,
  type GitHubRepositoryReference,
  type GitHubRepositoryValidation,
  type GitHubRepositoryValidationCode,
  type GitHubTeamOnboardingStatus,
} from "./GitHubTeamOnboarding";

export interface ConfigureGitHubTeamInput {
  projectId: string;
  repository: {
    host: string;
    owner: string;
    name: string;
  };
}

export type ConfigureGitHubTeamResult =
  | { kind: "configured"; config: CollaborationProjectConfig }
  | { kind: "rejected"; code: GitHubTeamConfigurationErrorCode; message: string };

type GitHubTeamUnavailableResult = Extract<ConfigureGitHubTeamResult, { kind: "rejected" }>;

export type GitHubTeamConfigurationErrorCode =
  | "GITHUB_CONFIGURATION_INVALID"
  | "GITHUB_CLI_UNAVAILABLE"
  | "GITHUB_AUTH_REQUIRED"
  | "GITHUB_REPOSITORY_UNAVAILABLE"
  | "GITHUB_REPOSITORY_NOT_PRIVATE"
  | "GITHUB_REPOSITORY_NOT_INITIALIZED"
  | "GITHUB_CHECKOUT_FAILED";

export interface ConnectGitHubTeamInput extends ConfigureGitHubTeamInput {
  confirmReplace?: boolean;
}

export type ConnectGitHubTeamErrorCode =
  | GitHubTeamConfigurationErrorCode
  | GitHubRepositoryValidationCode
  | "GITHUB_REPLACE_CONFIRMATION_REQUIRED"
  | "GITHUB_UNRESOLVED_PROPOSALS";

export type ConnectGitHubTeamResult =
  | { kind: "connected" | "unchanged"; config: CollaborationProjectConfig }
  | { kind: "rejected"; code: ConnectGitHubTeamErrorCode; message: string };

export type PublishAcceptedMemoryResult =
  | { kind: "published"; proposal: CollaborationProposal }
  | { kind: "retry_scheduled"; code: "GITHUB_PUBLICATION_FAILED"; nextAttemptAt: string }
  | { kind: "retry_deferred"; nextAttemptAt: string }
  | { kind: "rejected"; code: "GITHUB_TEAM_NOT_CONFIGURED" | "GITHUB_MEMORY_INVALID" | "GITHUB_PROPOSAL_REJECTED"; message: string };

/** The most memories one repository can share. Each one is read with separate Git processes. */
export const maxSharedMemories = 1_000;
const maxConcurrentFileReads = 8;
/** The most time spent reading the memories of one repository, because retrieval waits for it. */
export const sharedFilesTimeoutMs = 60_000;
const outputTooLargeErrorCode = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

interface SyncProblem {
  code: string;
  message: string;
}

/** Stops a publication for a reason the user can act on. */
class PublicationBlockedError extends Error {
  constructor(readonly problem: SyncProblem) {
    super(problem.message);
  }
}

const publicationFailed: SyncProblem = {
  code: "GITHUB_PUBLICATION_FAILED",
  message: "OpenMembrane could not publish the memory proposal; a retry has been scheduled.",
};

function proposalConflict(review: CollaborationReview): SyncProblem {
  return {
    code: "GITHUB_PROPOSAL_CONFLICT",
    message: `The pull request ${review.url} conflicts with the default branch in a way that needs a decision. ` +
      "Resolve the conflict on GitHub, or close the pull request and propose the memory again.",
  };
}

function reviewerChanges(review: CollaborationReview): SyncProblem {
  return {
    code: "GITHUB_PROPOSAL_CONFLICT",
    message: `The pull request ${review.url} contains changes by someone else that your change would overwrite, so nothing was pushed. ` +
      "Merge or close the pull request first. If your change is still needed afterwards and was not proposed again, repeat it.",
  };
}

const proposalConflictNotResolved: SyncProblem = {
  code: "GITHUB_PROPOSAL_CONFLICT_NOT_RESOLVED",
  message: "An open pull request conflicts with the default branch and could not be updated. OpenMembrane tries again after a later retrieval.",
};

/** What the user decided, bound to the versions that the decision was made for. */
type ProposalDecision = Pick<CollaborationProposal, "removalMemoryIds" | "removalHashes" | "skippedRemovalIds" | "baseHashes" | "baseShared">;

const sharedVersionChanged: SyncProblem = {
  code: "GITHUB_MEMORY_CHANGED",
  message: "The shared version of the memory changed after you last saw it, so your change was not published. " +
    "Review the current version after the next refresh and repeat the change.",
};

const sharedVersionRemoved: SyncProblem = {
  code: "GITHUB_MEMORY_CHANGED",
  message: "The memory was removed from the shared repository after you last saw it, so your change was not published. " +
    "Save it as a new memory if the team should have it again.",
};

function removalsSkipped(memoryIds: readonly string[]): SyncProblem {
  return {
    code: "GITHUB_REMOVAL_SKIPPED",
    message: `The proposal does not remove ${memoryIds.join(", ")}, because the shared version changed after you decided to replace it. ` +
      "Compare the memories after the next refresh.",
  };
}

const reviewStateNotSaved: SyncProblem = {
  code: "GITHUB_REVIEW_STATE_NOT_SAVED",
  message: "OpenMembrane could not save the review state of a memory proposal; the next refresh tries again.",
};

const memoryLimitExceeded: SyncProblem = {
  code: "GITHUB_MEMORY_LIMIT_EXCEEDED",
  message: `The shared repository has more than ${maxSharedMemories} memories, so synchronization stopped and existing memories stay in use. ` +
    "Remove memories from the default branch to resume synchronization.",
};

const sharedFilesTimedOut: SyncProblem = {
  code: "GITHUB_SYNC_TIMED_OUT",
  message: "Reading the shared memories took too long, so synchronization stopped and existing memories stay in use. " +
    "OpenMembrane will try again.",
};

const checkoutUntrusted: SyncProblem = {
  code: "GITHUB_CHECKOUT_UNTRUSTED",
  message: "The shared-memory checkout contains unexpected Git settings or files and was not used. Reconnect GitHub Team to create a new checkout.",
};

const retryBaseDelayMs = 60_000;
const retryMaxDelayMs = 3_600_000;

export interface GitHubTeamServiceOptions {
  collaborationStore: CollaborationStore;
  memoryStore: MemoryStore;
  diagnosticsLogStore: DiagnosticsLogStore;
  github: GitHubCli;
  storageDir: string;
  refreshInferredRelationships?: (projectId: string) => Promise<Relationship[]>;
  now?: () => string;
}

export class GitHubTeamService {
  private readonly collaborationStore: CollaborationStore;
  private readonly memoryStore: MemoryStore;
  private readonly diagnosticsLogStore: DiagnosticsLogStore;
  private readonly github: GitHubCli;
  private readonly storageDir: string;
  private readonly refreshInferredRelationships: ((projectId: string) => Promise<Relationship[]>) | undefined;
  private readonly now: () => string;
  private readonly projectOperations = new Map<string, Promise<void>>();
  /** Problem codes already reported per project, because refresh runs before every retrieval. */
  private readonly reportedRefreshProblems = new Map<string, Set<string>>();
  /** Open pull requests that GitHub reported as conflicting, by project and memory. Every refresh finds them again. */
  private readonly conflictingProposals = new Map<string, Map<string, TrackedConflict>>();
  /** Projects whose last retry pass published something, so that conflicts go first in the next one. */
  private readonly conflictsGoFirst = new Set<string>();

  constructor(options: GitHubTeamServiceOptions) {
    this.collaborationStore = options.collaborationStore;
    this.memoryStore = options.memoryStore;
    this.diagnosticsLogStore = options.diagnosticsLogStore;
    this.github = options.github;
    this.storageDir = options.storageDir;
    this.refreshInferredRelationships = options.refreshInferredRelationships;
    this.now = options.now ?? nowIso;
  }

  async configure(input: ConfigureGitHubTeamInput): Promise<ConfigureGitHubTeamResult> {
    return this.runProjectOperation(input.projectId, () => this.configureProject(input));
  }

  async connect(input: ConnectGitHubTeamInput): Promise<ConnectGitHubTeamResult> {
    return this.runProjectOperation(input.projectId, () => this.connectProject(input));
  }

  inspectOnboarding(projectId: string): Promise<GitHubTeamOnboardingStatus> {
    return inspectGitHubTeamOnboarding(this.github, this.collaborationStore, projectId);
  }

  listRepositories(input: { query?: string; page?: number }): Promise<GitHubRepositoryListResult> {
    return listGitHubRepositories(this.github, input);
  }

  validateRepository(projectId: string, repository: GitHubRepositoryReference): Promise<GitHubRepositoryValidation> {
    return validateGitHubRepository(this.github, projectId, repository);
  }

  private async connectProject(input: ConnectGitHubTeamInput): Promise<ConnectGitHubTeamResult> {
    const operation = "connect_github_team";
    const { projectId } = input;
    const invalidInput = validateConfigureInput(input);
    if (invalidInput !== undefined) return this.reject(projectId, "GITHUB_CONFIGURATION_INVALID", invalidInput, operation);
    if (input.repository.host !== githubTeamHost) {
      return this.reject(projectId, "GITHUB_CONFIGURATION_INVALID", "Guided connection supports GitHub.com repositories only.", operation);
    }
    const unavailable = await this.checkAvailability(projectId, githubTeamHost, operation);
    if (unavailable) return unavailable;

    // Re-validate immediately before saving: the repository may have changed since the user picked it.
    const validation = await validateGitHubRepository(this.github, projectId, input.repository);
    if (validation.kind === "invalid") return this.reject(projectId, validation.code, validation.message, operation);

    const connected = await this.connectedProjectConfig(projectId);
    const selected = validation.repository;
    if (connected && sameRepository(connected.repository, selected)) {
      const initialized = validation.state === "initialized";
      const usable = await this.hasMatchingCheckout(connected.checkoutPath, repositoryUrl(connected.repository));
      if (usable && connected.repositoryInitialized === initialized && connected.repository.defaultBranch === selected.defaultBranch) {
        return { kind: "unchanged", config: connected };
      }
      const checkoutPath = usable ? connected.checkoutPath : await this.availableCheckoutPath(projectId, repositoryUrl(selected));
      // A teammate may have initialized the repository (or changed its default branch) since it was connected.
      if (usable && initialized) await this.github.fetchDefaultBranch(checkoutPath, selected.defaultBranch);
      const refreshed = await this.prepareProject(
        { projectId, repository: { host: githubTeamHost, owner: selected.owner, name: selected.name } },
        checkoutPath,
        operation,
      );
      if (refreshed.kind === "rejected") {
        if (checkoutPath !== connected.checkoutPath && checkoutPath !== collaborationCheckoutPath(this.storageDir, projectId)) {
          await this.removeCheckout(projectId, checkoutPath);
        }
        return refreshed;
      }
      const config = await this.collaborationStore.saveProjectConfig({ ...refreshed.config, createdAt: connected.createdAt });
      this.forgetRefreshState(projectId);
      if (connected.checkoutPath !== checkoutPath) await this.removeCheckout(projectId, connected.checkoutPath);
      return { kind: "unchanged", config };
    }
    if (connected) {
      if (input.confirmReplace !== true) {
        return this.reject(
          projectId,
          "GITHUB_REPLACE_CONFIRMATION_REQUIRED",
          `This project is connected to ${connected.repository.owner}/${connected.repository.name}. Confirm the replacement to switch repositories.`,
          operation,
        );
      }
      const proposals = await this.collaborationStore.listProposals(projectId);
      if (proposals.some((proposal) => unresolvedProposalStates.has(proposal.state))) {
        return this.reject(
          projectId,
          "GITHUB_UNRESOLVED_PROPOSALS",
          "Resolve proposed, failed, or conflicting memory proposals before switching repositories.",
          operation,
        );
      }
    }

    const checkoutPath = await this.availableCheckoutPath(projectId, repositoryUrl(selected));
    const result = await this.prepareProject(
      { projectId, repository: { host: githubTeamHost, owner: selected.owner, name: selected.name } },
      checkoutPath,
      operation,
    );
    if (result.kind === "rejected") {
      if (checkoutPath !== connected?.checkoutPath && checkoutPath !== collaborationCheckoutPath(this.storageDir, projectId)) {
        await this.removeCheckout(projectId, checkoutPath);
      }
      return result;
    }
    // Replacement order keeps every failure retryable: the previous connection stays saved until its imported
    // memories are detached (idempotent), and its checkout is removed only after the new configuration is saved.
    if (connected) await this.detachImportedMemories(projectId);
    const config = await this.collaborationStore.saveProjectConfig(result.config);
    this.forgetRefreshState(projectId);
    if (connected && connected.checkoutPath !== checkoutPath) {
      await this.removeCheckout(projectId, connected.checkoutPath);
    }
    return { kind: "connected", config };
  }

  // The stored checkout path arrives with the project directory, so only its name is used, and only if it is one that
  // OpenMembrane generates. This also keeps a moved project working.
  private async connectedProjectConfig(projectId: string): Promise<CollaborationProjectConfig | undefined> {
    const config = await this.collaborationStore.getProjectConfig(projectId);
    if (config?.mode !== "github_team") return undefined;
    const defaultPath = collaborationCheckoutPath(this.storageDir, projectId);
    const name = basename(config.checkoutPath);
    const generated = name.startsWith(`${basename(defaultPath)}.`) &&
      /^checkout_[A-Za-z0-9-]+$/.test(name.slice(basename(defaultPath).length + 1));
    return { ...config, checkoutPath: generated ? join(dirname(defaultPath), name) : defaultPath };
  }

  private async removeCheckout(projectId: string, checkoutPath: string): Promise<void> {
    try {
      // A symlinked parent would move the recursive removal outside local storage.
      for (let parent = dirname(collaborationCheckoutPath(this.storageDir, projectId)); parent !== resolve(this.storageDir); parent = dirname(parent)) {
        if (!(await lstat(parent)).isDirectory() || parent === dirname(parent)) return;
      }
      await rm(checkoutPath, { recursive: true, force: true });
    } catch {
      // A leftover checkout is unused and harmless.
    }
  }

  // Memories imported from the previous repository must not keep serving retrieval after a replacement.
  private async detachImportedMemories(projectId: string): Promise<void> {
    await this.collaborationStore.deleteCheckpoint(projectId);
    for (const memory of await this.memoryStore.list(projectId)) {
      if (memory.source.kind !== "import" || memory.source.tool !== "github") continue;
      await this.memoryStore.supersede(projectId, memory.id);
      await this.appendEvent(projectId, memory.id, "memory_removed");
    }
  }

  private async availableCheckoutPath(projectId: string, url: string): Promise<string> {
    const defaultPath = collaborationCheckoutPath(this.storageDir, projectId);
    if (!await pathExists(defaultPath) || await this.hasMatchingCheckout(defaultPath, url)) return defaultPath;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = `${defaultPath}.${createId("checkout")}`;
      if (!await pathExists(candidate)) return candidate;
    }
    return `${defaultPath}.${createId("checkout")}`;
  }

  async checkAvailability(
    projectId: string,
    host?: string,
    operation = "check_github_availability",
  ): Promise<GitHubTeamUnavailableResult | undefined> {
    if (host === undefined) {
      const config = await this.collaborationStore.getProjectConfig(projectId);
      if (config?.mode !== "github_team") return undefined;
      host = config.repository.host;
    }
    const ghVersion = await this.github.version();
    if (!succeeded(ghVersion)) {
      return this.reject(projectId, "GITHUB_CLI_UNAVAILABLE", "GitHub CLI is unavailable. Install GitHub CLI and try again.", operation);
    }
    const authStatus = await this.github.authStatus(host);
    if (!succeeded(authStatus)) {
      return this.reject(projectId, "GITHUB_AUTH_REQUIRED", "GitHub CLI is not authenticated for the selected host.", operation);
    }
    return undefined;
  }

  // Validates the repository and readies its checkout without persisting the configuration.
  private async prepareProject(
    input: ConfigureGitHubTeamInput,
    checkoutPath: string,
    operation: string,
  ): Promise<ConfigureGitHubTeamResult> {
    const validation = validateConfigureInput(input);
    if (validation !== undefined) {
      return this.reject(input.projectId, "GITHUB_CONFIGURATION_INVALID", validation, operation);
    }

    const unavailable = await this.checkAvailability(input.projectId, input.repository.host, operation);
    if (unavailable) return unavailable;

    const repository = repositoryAddress(input.repository);
    const viewResult = await this.github.repositoryView(repository);
    const view = parseRepositoryView(viewResult, `${input.repository.owner}/${input.repository.name}`);
    if (view === undefined) {
      return this.reject(
        input.projectId,
        "GITHUB_REPOSITORY_UNAVAILABLE",
        "The selected GitHub repository is unavailable or cannot be accessed.",
        operation,
      );
    }
    if (!view.isPrivate) {
      return this.reject(input.projectId, "GITHUB_REPOSITORY_NOT_PRIVATE", "The selected repository must be private.", operation);
    }

    const defaultBranch = view.defaultBranchRef?.name ?? "main";
    await mkdir(resolve(checkoutPath, ".."), { recursive: true });
    if (!await this.hasMatchingCheckout(checkoutPath, repositoryUrl(input.repository))) {
      const clone = await this.github.clone(repositoryUrl(input.repository), checkoutPath);
      if (!succeeded(clone)) {
        return this.reject(input.projectId, "GITHUB_CHECKOUT_FAILED", "OpenMembrane could not create the repository checkout.", operation);
      }
    }

    const remoteRefs = await this.github.remoteRefs(checkoutPath);
    if (!succeeded(remoteRefs)) {
      return this.reject(input.projectId, "GITHUB_CHECKOUT_FAILED", "OpenMembrane could not inspect the repository checkout.", operation);
    }

    if (remoteRefs.stdout.trim() !== "") {
      const projectFile = await this.github.showRemoteFile(checkoutPath, defaultBranch, ".openmembrane/project.json");
      const projectMetadata = succeeded(projectFile) ? validateProjectFile(projectFile.stdout, input.projectId) : undefined;
      if (projectMetadata?.kind !== "valid" || projectMetadata.value.defaultBranch !== defaultBranch) {
        return this.reject(
          input.projectId,
          "GITHUB_REPOSITORY_NOT_INITIALIZED",
          "The selected repository is not empty or initialized for this OpenMembrane project.",
          operation,
        );
      }
    }

    const timestamp = this.now();
    const config: CollaborationProjectConfig = {
      projectId: input.projectId,
      mode: "github_team",
      repository: {
        host: input.repository.host,
        owner: input.repository.owner,
        name: input.repository.name,
        defaultBranch,
      },
      checkoutPath,
      repositoryInitialized: remoteRefs.stdout.trim() !== "",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    return { kind: "configured", config };
  }

  private async configureProject(
    input: ConfigureGitHubTeamInput,
    checkoutPath = collaborationCheckoutPath(this.storageDir, input.projectId),
    operation = "configure_github_team",
  ): Promise<ConfigureGitHubTeamResult> {
    const result = await this.prepareProject(input, checkoutPath, operation);
    if (result.kind === "configured") {
      await this.collaborationStore.saveProjectConfig(result.config);
      this.forgetRefreshState(input.projectId);
    }
    return result;
  }

  private async hasMatchingCheckout(checkoutPath: string, repositoryUrl: string): Promise<boolean> {
    try {
      if (!(await stat(checkoutPath)).isDirectory()) return false;
    } catch {
      return false;
    }
    const remoteUrl = await this.github.remoteUrl(checkoutPath);
    return succeeded(remoteUrl) && remoteUrl.stdout.trim() === repositoryUrl;
  }

  async publishAcceptedMemory(
    entry: MemoryEntry,
    removalMemoryIds: string[] = [],
    recorded = false,
  ): Promise<PublishAcceptedMemoryResult> {
    const decision = await this.removalsOf(entry.projectId, removalMemoryIds);
    return this.runProjectOperation(entry.projectId, () =>
      this.publishProjectMemory(entry.projectId, entry.id, entry, "upsert", decision, false, recorded));
  }

  /**
   * Saves a proposal that a later retry publishes if the first attempt never finishes. Makes no GitHub request. Runs before
   * the local copy is staged, which may be one in use that the accepted candidate repeats.
   */
  async recordAcceptedMemory(entry: MemoryEntry, removalMemoryIds: string[] = []): Promise<boolean> {
    const current = await this.memoryStore.findById(entry.projectId, entry.id);
    const decision: ProposalDecision = {
      ...await this.removalsOf(entry.projectId, removalMemoryIds),
      ...(current?.status === "active" ? basedOn(current) : {}),
    };
    return this.runProjectOperation(entry.projectId, () => this.recordNewProposal(entry, decision));
  }

  private async recordNewProposal(entry: MemoryEntry, decision: ProposalDecision): Promise<boolean> {
    let memory: SharedMemoryEntry;
    try {
      memory = sharedMemory(entry);
      createMemoryFile(memory);
    } catch {
      return false;
    }
    if (await this.connectedProjectConfig(entry.projectId) === undefined) return false;
    const existing = await this.collaborationStore.getProposal(entry.projectId, entry.id);
    // Accepting the candidate of a finished or withdrawn proposal again starts over, and so does a new decision before any commit.
    const unpublished = existing?.state === "sync_failed" && existing.review === undefined && existing.retry.commits === undefined;
    if (existing !== undefined && existing.state !== "rejected" && existing.state !== "active" && !unpublished) return false;
    const timestamp = this.now();
    const proposal = acceptedAt(onBranch(
      this.proposalForAttempt(undefined, memory, timestamp, false, "upsert", decision),
      proposalBranch(entry.id, timestamp, existing !== undefined),
    ), timestamp);
    await this.collaborationStore.saveProposal(this.failedProposal(proposal, timestamp, publicationFailed.code));
    return true;
  }

  /**
   * Withdraws publications that were queued for candidates whose approval did not finish. If the content of one may already
   * be on GitHub, where only the pull request can decide, returns its ID and withdraws none.
   */
  async withdrawQueuedProposals(projectId: string, memoryIds: readonly string[]): Promise<string | undefined> {
    return this.runProjectOperation(projectId, async () => {
      const queued: CollaborationProposal[] = [];
      for (const memoryId of memoryIds) {
        const proposal = await this.collaborationStore.getProposal(projectId, memoryId);
        if (proposal === undefined || proposal.state === "rejected") continue;
        if (proposal.state !== "sync_failed" || proposal.review !== undefined || proposal.retry.commits !== undefined) return memoryId;
        queued.push(proposal);
      }
      for (const proposal of queued) {
        await this.collaborationStore.saveProposal({
          ...proposal, state: "rejected", retry: { status: "not_scheduled", attempts: 0 }, updatedAt: this.now(),
        });
      }
      return undefined;
    });
  }

  /** `existing` is the version that the edit was made from. */
  async updateProposal(existing: MemoryEntry, entry: MemoryEntry, removalMemoryIds: string[] = []): Promise<PublishAcceptedMemoryResult> {
    if (entry.id !== existing.id) {
      return { kind: "rejected", code: "GITHUB_MEMORY_INVALID", message: "The memory ID does not match the update request." };
    }
    return this.publish(existing, entry, "upsert", removalMemoryIds);
  }

  async supersedeMemory(entry: MemoryEntry): Promise<PublishAcceptedMemoryResult> {
    return this.publish(entry, entry, "remove");
  }

  async refreshBeforeRetrieval(projectId: string): Promise<void> {
    await this.runProjectOperation(projectId, () => this.refreshProjectBeforeRetrieval(projectId));
  }

  private async refreshProjectBeforeRetrieval(projectId: string): Promise<void> {
    const config = await this.connectedProjectConfig(projectId);
    if (config === undefined) return;

    const proposals = await this.collaborationStore.listProposals(projectId);

    const [view, fetched] = await Promise.all([
      this.repositoryView(config.repository),
      this.github.fetchDefaultBranch(config.checkoutPath, config.repository.defaultBranch),
    ]);
    // Without an answer from GitHub, refresh continues with the recorded branch so that an outage does not block it.
    const viewProblem = view === undefined ? undefined
      : view.isPrivate ? defaultBranchProblem(view, config.repository) : repositoryNotPrivate;
    if (viewProblem !== undefined) {
      await this.recordRefreshProblem(projectId, viewProblem);
      return;
    }
    if (!succeeded(fetched)) {
      if (fetched.errorCode === untrustedCheckoutErrorCode) await this.recordRefreshProblem(projectId, checkoutUntrusted);
      return;
    }
    const commitResult = await this.github.defaultBranchCommit(config.checkoutPath, config.repository.defaultBranch);
    const commit = parseCommit(commitResult);
    if (commit === undefined) return;

    const storedCheckpoint = await this.collaborationStore.getCheckpoint(projectId);
    // The stored commit becomes a Git argument, so anything else (such as an option) forces a full import instead.
    const checkpoint = isCommit(storedCheckpoint?.defaultBranchCommit) ? storedCheckpoint : undefined;
    if (checkpoint?.defaultBranchCommit === commit) {
      await this.refreshProposalReviews(config, proposals, commit);
      return;
    }

    const changed = checkpoint === undefined
      ? undefined
      : parseChangedFiles(await this.github.changedFiles(config.checkoutPath, checkpoint.defaultBranchCommit, commit));
    const snapshot = await this.importDefaultBranch(config, changed?.manifestChanged ? undefined : changed?.memoryPaths);
    let relationshipsRefreshed = true;
    try {
      await this.refreshInferredRelationships?.(projectId);
    } catch (error) {
      if (!(error instanceof OpenMembraneError) || error.code !== "STORAGE_INVALID_JSON") throw error;
      relationshipsRefreshed = false;
      try {
        await this.diagnosticsLogStore.append({
          id: createId("diag"),
          projectId,
          severity: "warning",
          code: error.code,
          message: error.safeMessage,
          operation: "relationship_refresh",
          source: "core",
          createdAt: this.now(),
        });
      } catch (diagnosticError) {
        const diagnosticFailure = normalizeOpenMembraneError(diagnosticError);
        console.error(`Failed to persist relationship-refresh diagnostic [${diagnosticFailure.code}].`);
      }
    }
    if (!snapshot.complete || !relationshipsRefreshed) return;
    await this.refreshProposalReviews(config, proposals, commit);
    await this.collaborationStore.saveCheckpoint({ projectId, defaultBranchCommit: commit, syncedAt: this.now() });
  }

  async retryEligiblePublications(projectId: string): Promise<void> {
    await this.runProjectOperation(projectId, () => this.retryProjectPublications(projectId));
  }

  private async retryProjectPublications(projectId: string): Promise<void> {
    if (await this.connectedProjectConfig(projectId) === undefined) return;

    // The next retrieval waits until this is finished, so publications and conflicts take turns when both are due.
    if (this.conflictsGoFirst.delete(projectId) && await this.resolveNextProposalConflict(projectId)) return;
    const now = this.now();
    const proposals = await this.collaborationStore.listProposals(projectId);
    for (const proposal of proposals) {
      if (proposal.state !== "sync_failed" || proposal.retry.nextAttemptAt === undefined || proposal.retry.nextAttemptAt > now) continue;
      this.conflictsGoFirst.add(projectId);
      await this.publishProjectMemory(
        projectId,
        proposal.memory.id,
        { ...proposal.memory, source: { kind: "manual" } },
        proposal.operation ?? "upsert",
        proposal,
        true,
      );
    }
    if (!this.conflictsGoFirst.has(projectId)) await this.resolveNextProposalConflict(projectId);
  }

  /**
   * Every proposal changes the manifest, so merging one pull request can make the others conflict. They are brought up to
   * date after retrieval, unless only a person can decide what the result should be. Only one is handled at a time, because
   * the next retrieval waits until this is finished. Returns whether one was due.
   */
  private async resolveNextProposalConflict(projectId: string): Promise<boolean> {
    const conflicting = this.conflictingProposals.get(projectId);
    if (conflicting === undefined) return false;
    for (const [memoryId, { attempts, nextAttemptAt, reportedCodes }] of [...conflicting]) {
      const now = this.now();
      if (nextAttemptAt > now) continue;
      const config = await this.connectedProjectConfig(projectId);
      const proposal = await this.collaborationStore.getProposal(projectId, memoryId);
      const review = proposal?.review;
      if (config === undefined || proposal?.state !== "proposed" || review === undefined || !reviewBelongsTo(review, config.repository)) {
        conflicting.delete(memoryId);
        continue;
      }
      const problem = await this.resolveProposalConflict(config, proposal, review);
      if (problem === undefined) {
        conflicting.delete(memoryId);
        return true;
      }
      // Goes to the end, so that a conflict nobody decides does not keep the others waiting.
      conflicting.delete(memoryId);
      conflicting.set(memoryId, {
        attempts: attempts + 1,
        nextAttemptAt: new Date(Date.parse(now) + retryDelayMs(attempts + 1)).toISOString(),
        reportedCodes: [...reportedCodes, problem.code],
      });
      if (!reportedCodes.includes(problem.code)) await this.recordSyncProblem(projectId, problem, "resolve_github_proposal_conflict");
      return true;
    }
    return false;
  }

  private async resolveProposalConflict(
    config: CollaborationProjectConfig,
    proposal: CollaborationProposal,
    review: CollaborationReview,
  ): Promise<SyncProblem | undefined> {
    try {
      const repositoryProblem = await this.repositoryProblem(config.repository);
      if (repositoryProblem !== undefined) return repositoryProblem;
      // The last refresh may have failed, and a finished pull request must not receive another commit.
      const view = parsePullRequestView(await this.github.inspectPullRequest(repositoryAddress(config.repository), review.id));
      if (view === undefined) return proposalConflictNotResolved;
      if (view.state !== "OPEN") return undefined;
      const { checkoutPath, repository: { defaultBranch } } = config;
      await this.runPublicationCommand(this.github.fetchDefaultBranch(checkoutPath, defaultBranch));
      await this.runPublicationCommand(this.github.fetchBranch(checkoutPath, review.branch));
      const operation = proposal.operation ?? "upsert";
      const relation = await this.proposalBranchRelation(config, review.branch, proposal);
      if (relation === "current") return undefined;
      if (relation === "blocked") return proposalConflict(review);

      // Reviewers may have edited the proposal, so the branch decides its content.
      const path = memoryFilePath(proposal.memory.id);
      const file = await this.github.showRemoteFile(checkoutPath, review.branch, path);
      if (file.errorCode !== undefined) throw new Error("The proposed memory could not be read.");
      const proposed = succeeded(file) ? validateMemoryFiles([{ path, content: file.stdout }], config.projectId).valid[0] : undefined;
      if (operation === "remove" ? succeeded(file) : proposed === undefined) return proposalConflict(review);

      await this.checkoutProposalBranch(config, review.branch, `origin/${review.branch}`);
      const reviewedCommit = parseCommit(await this.github.headCommit(checkoutPath));
      if (reviewedCommit === undefined) throw new Error("The proposal branch has no readable commit.");
      await this.startMergeOfDefaultBranch(config);
      // The relation already proves that the default branch has no other version of this memory.
      const { baseHashes: _checked, baseShared: _shared, ...content } = proposal;
      // This commit may contain a reviewer's edit, so it is not recorded as one with only our content.
      await this.writeProposalFiles(config, { ...content, memory: proposed ?? proposal.memory });
      await this.runPublicationCommand(this.github.addOpenMembraneFiles(checkoutPath));
      await this.runPublicationCommand(this.github.commit(checkoutPath, resolveCommitSubject(proposal.memory.id)));
      await this.runPublicationCommand(this.github.pushBranchFrom(checkoutPath, review.branch, reviewedCommit));
      await this.appendEvent(config.projectId, proposal.memory.id, "review_updated", { reviewUrl: review.url });
      return undefined;
    } catch (error) {
      return error instanceof PublicationBlockedError ? error.problem : proposalConflictNotResolved;
    }
  }

  /**
   * `behind` means that the default branch can be merged without losing anything: the proposal branch changes only its own
   * memory as proposed, and the default branch left that memory alone. In every other case a person has to decide.
   */
  private async proposalBranchRelation(
    config: CollaborationProjectConfig,
    branch: string,
    proposal: CollaborationProposal,
  ): Promise<"current" | "behind" | "blocked"> {
    const { checkoutPath } = config;
    const head = `origin/${branch}`;
    const base = `origin/${config.repository.defaultBranch}`;
    const ancestry = await this.github.isAncestor(checkoutPath, base, head);
    if (succeeded(ancestry)) return "current";
    if (ancestry.errorCode !== undefined) throw new Error("The proposal branch could not be compared.");
    const ownIds = new Set([proposal.memory.id, ...proposal.removalMemoryIds ?? []]);
    const ownPaths = new Set([...ownIds].map(memoryFilePath));
    const mergeBaseResult = await this.github.mergeBase(checkoutPath, base, head);
    if (mergeBaseResult.errorCode !== undefined) throw new Error("The proposal branch could not be compared.");
    const mergeBase = parseCommit(mergeBaseResult);
    if (mergeBase === undefined) return "blocked";
    const [proposed, shared] = await Promise.all([head, base].map((revision) => this.changedPaths(config, mergeBase, revision)));
    if (proposed!.some((path) => path !== manifestFilePath && !ownPaths.has(path)) || shared!.some((path) => ownPaths.has(path))) return "blocked";
    // The manifest decides which memories are active, so either side can also add or remove one there without touching its file.
    const [before, after, current] = await Promise.all([mergeBase, head, base].map((revision) => this.manifestHashes(config, revision)));
    if (before === "invalid" || after === "invalid" || after === undefined) return "blocked";
    if (current === "invalid") throw new Error("Default branch manifest is invalid.");
    const changedOther = [...before?.keys() ?? [], ...after.keys()].some((id) => !ownIds.has(id) && before?.get(id) !== after.get(id));
    const changedOnDefaultBranch = [...ownIds].some((id) => before?.get(id) !== current?.get(id));
    const removedIds = [...ownIds].filter((id) => id !== proposal.memory.id || proposal.operation === "remove");
    const files = await Promise.all(removedIds.map((id) => this.github.showFile(checkoutPath, head, memoryFilePath(id))));
    if (files.some((file) => file.errorCode !== undefined)) throw new Error("The proposal branch could not be read.");
    const reviewerDecidedOtherwise = [...ownIds].some((id) => after.has(id) === removedIds.includes(id)) || files.some(succeeded);
    return changedOther || changedOnDefaultBranch || reviewerDecidedOtherwise ? "blocked" : "behind";
  }

  private async changedPaths(config: CollaborationProjectConfig, from: string, to: string): Promise<string[]> {
    const result = await this.github.changedPaths(config.checkoutPath, from, to);
    if (!succeeded(result)) throw new Error("The proposal branch could not be compared.");
    return result.stdout.split("\0").filter((path) => path !== "");
  }

  /** Returns undefined if the revision has no manifest. */
  private async manifestHashes(
    config: CollaborationProjectConfig,
    revision: string,
  ): Promise<Map<string, string> | "invalid" | undefined> {
    const result = await this.github.showFile(config.checkoutPath, revision, manifestFilePath);
    if (result.errorCode !== undefined) throw new Error("A manifest could not be read.");
    if (!succeeded(result)) return undefined;
    const manifest = validateManifestFile(result.stdout, config.projectId);
    if (manifest.kind !== "valid" || manifest.value.defaultBranch !== config.repository.defaultBranch) return "invalid";
    const hashes = new Map(manifest.value.memories.map(({ id, contentHash }) => [id, contentHash]));
    return hashes.size === manifest.value.memories.length ? hashes : "invalid";
  }

  private async checkoutProposalBranch(config: CollaborationProjectConfig, branch: string, startPoint: string): Promise<void> {
    await this.runPublicationCommand(this.github.checkoutBranch(config.checkoutPath, branch, startPoint));
    // A file left by an interrupted publication would otherwise become part of this pull request.
    await this.runPublicationCommand(this.github.removeUntrackedOpenMembraneFiles(config.checkoutPath));
  }

  /** The commit that follows gets both branches as parents, so updating the pull request needs no force push. */
  private async startMergeOfDefaultBranch(config: CollaborationProjectConfig): Promise<void> {
    await this.runPublicationCommand(this.github.startMerge(config.checkoutPath, config.repository.defaultBranch));
    await this.runPublicationCommand(this.github.takeRemoteFiles(config.checkoutPath, config.repository.defaultBranch));
  }

  private trackConflict(projectId: string, memoryId: string, conflicts: boolean): void {
    const conflicting = this.conflictingProposals.get(projectId) ?? new Map<string, TrackedConflict>();
    this.conflictingProposals.set(projectId, conflicting);
    if (!conflicts) conflicting.delete(memoryId);
    else if (!conflicting.has(memoryId)) conflicting.set(memoryId, { attempts: 0, nextAttemptAt: "", reportedCodes: [] });
  }

  private async refreshProposalReviews(
    config: CollaborationProjectConfig,
    proposals: readonly CollaborationProposal[],
    syncedCommit: string,
  ): Promise<void> {
    let timedOut = false;
    for (const proposal of proposals) {
      // After a timeout the rest waits for the next refresh.
      if (timedOut) break;
      if (proposal.review === undefined || proposal.state === "active" || proposal.state === "rejected" || proposal.state === "conflict") continue;
      if (!reviewBelongsTo(proposal.review, config.repository)) continue;
      const result = await this.github.inspectPullRequest(repositoryAddress(config.repository), proposal.review.id);
      if (result.errorCode === commandTimedOutErrorCode) timedOut = true;
      const view = parsePullRequestView(result);
      if (view === undefined) continue;
      // GitHub needs a moment to compute this after a merge. Until then it reports neither value, and the last one stays.
      if (view.conflicts !== undefined) this.trackConflict(config.projectId, proposal.memory.id, view.state === "OPEN" && view.conflicts);
      try {
        const timestamp = this.now();
        if (view.state === "MERGED") {
          const current = await this.collaborationStore.getProposal(config.projectId, proposal.memory.id);
          if (current === undefined || current.state !== "proposed" || current.review === undefined) continue;
          const applied = await this.isMergeApplied(config, current, view.mergeCommit, syncedCommit);
          if (applied === "timed_out") timedOut = true;
          if (applied !== true) continue;
          // Written first: once the proposal is finished, no later refresh would add a missing event.
          await this.appendEvent(config.projectId, proposal.memory.id, "review_merged", { reviewUrl: current.review.url });
          await this.collaborationStore.saveProposal({
            ...current,
            state: "active",
            review: mergedReview(current.review, view),
            updatedAt: timestamp,
          });
        } else if (view.state === "CLOSED") {
          const current = await this.collaborationStore.getProposal(config.projectId, proposal.memory.id);
          if (current === undefined || (current.state !== "proposed" && current.state !== "sync_failed") || current.review === undefined) continue;
          // The next publication retry records the rejection and proposes the content that was accepted afterwards.
          if (current.state === "sync_failed" && acceptedAfter(current, view.closedAt)) continue;
          if (await this.rejectProposal(config, current, current.review, view.closedAt) === "timed_out") timedOut = true;
        } else if (view.reviewDecision === "CHANGES_REQUESTED") {
          await this.appendEvent(config.projectId, proposal.memory.id, "review_changes_requested", { reviewUrl: proposal.review.url });
        }
      } catch {
        // The proposal keeps its state, so the next refresh tries again. Local memories must stay available meanwhile.
        await this.recordRefreshProblem(config.projectId, reviewStateNotSaved);
      }
    }
  }

  private async rejectProposal(
    config: CollaborationProjectConfig,
    proposal: CollaborationProposal,
    review: NonNullable<CollaborationProposal["review"]>,
    closedAt: string | undefined,
  ): Promise<"rejected" | "timed_out"> {
    const { closedBy, timedOut } = await this.pullRequestClosedBy(config, review);
    // Written first: once the proposal is rejected, no later refresh would add a missing event.
    await this.appendReviewClosed(config.projectId, proposal.memory.id, review, closedBy);
    await this.collaborationStore.saveProposal({
      ...proposal,
      state: "rejected",
      review: {
        ...review,
        ...(closedAt === undefined ? {} : { closedAt }),
        ...(closedBy === undefined ? {} : { closedBy }),
      },
      retry: { status: "not_scheduled", attempts: 0 },
      updatedAt: this.now(),
    });
    return timedOut ? "timed_out" : "rejected";
  }

  /** Optional detail: a failed lookup must not keep a closed proposal from being rejected. */
  private async pullRequestClosedBy(
    config: CollaborationProjectConfig,
    review: NonNullable<CollaborationProposal["review"]>,
  ): Promise<{ closedBy: string | undefined; timedOut: boolean }> {
    const closer = await this.github.pullRequestCloser(config.repository.host, `${config.repository.owner}/${config.repository.name}`, review.id);
    return { closedBy: parseLogin(closer), timedOut: closer.errorCode === commandTimedOutErrorCode };
  }

  private async appendReviewClosed(
    projectId: string,
    memoryId: string,
    review: NonNullable<CollaborationProposal["review"]>,
    closedBy: string | undefined,
  ): Promise<void> {
    await this.appendEvent(projectId, memoryId, "review_closed", { reviewUrl: review.url, ...(closedBy === undefined ? {} : { closedBy }) });
  }

  /** A pull request can merge after the default branch was fetched, so local memories must already reflect the merge. */
  private async isMergeApplied(
    config: CollaborationProjectConfig,
    proposal: CollaborationProposal,
    mergeCommit: string | undefined,
    syncedCommit: string,
  ): Promise<boolean | "timed_out"> {
    const stored = await this.memoryStore.findById(config.projectId, proposal.memory.id);
    if (proposal.operation === "remove") return stored === undefined || stored.status !== "active";
    if (stored === undefined) return false;
    if (sameSharedMemory(stored, proposal.memory)) return true;
    // Reviewers can edit a proposal before merging it. The default branch then decides the content, and the proposal is finished.
    if (!isCommit(mergeCommit)) return false;
    const ancestry = await this.github.isAncestor(config.checkoutPath, mergeCommit, syncedCommit);
    return ancestry.errorCode === commandTimedOutErrorCode ? "timed_out" : succeeded(ancestry);
  }

  private async importDefaultBranch(
    config: CollaborationProjectConfig,
    changedFiles: Set<string> | undefined,
  ): Promise<SnapshotImportResult> {
    const manifestResult = await this.github.showRemoteFile(config.checkoutPath, config.repository.defaultBranch, ".openmembrane/manifest.json");
    if (!succeeded(manifestResult)) {
      if (manifestResult.errorCode === outputTooLargeErrorCode) await this.recordRefreshProblem(config.projectId, memoryLimitExceeded);
      return incompleteSnapshot();
    }
    const manifest = validateManifestFile(manifestResult.stdout, config.projectId);
    if (manifest.kind === "quarantined" || manifest.value.defaultBranch !== config.repository.defaultBranch) {
      await this.appendEvent(config.projectId, undefined, "memory_quarantined");
      return incompleteSnapshot();
    }
    if (manifest.value.memories.length > maxSharedMemories) {
      await this.recordRefreshProblem(config.projectId, memoryLimitExceeded);
      return incompleteSnapshot();
    }

    const duplicateIds = duplicateManifestIds(manifest.value.memories.map((memory) => memory.id));
    for (const id of duplicateIds) {
      await this.appendEvent(config.projectId, id, "memory_quarantined");
    }
    const authoritativeIds = new Set(manifest.value.memories.map((memory) => memory.id));
    const filesToRead = changedFiles === undefined
      ? manifest.value.memories.filter((memory) => !duplicateIds.has(memory.id)).map((memory) => `.openmembrane/memories/${memory.id}.json`)
      : [...changedFiles].filter((path) => authoritativeIds.has(memoryIdFromPath(path)) && !duplicateIds.has(memoryIdFromPath(path)));
    const remoteFiles = await this.readSharedFiles(config, filesToRead);
    if (remoteFiles === undefined) {
      await this.recordRefreshProblem(config.projectId, sharedFilesTimedOut);
      return incompleteSnapshot();
    }
    const validation = validateMemoryFiles(remoteFiles, config.projectId);
    for (const quarantined of validation.quarantined) {
      await this.appendEvent(config.projectId, memoryIdFromPath(quarantined.path), "memory_quarantined");
    }
    const manifestHashes = new Map(manifest.value.memories.map((memory) => [memory.id, memory.contentHash]));
    const valid: SharedMemoryEntry[] = [];
    for (const memory of validation.valid) {
      if (manifestHashes.get(memory.id) === sharedMemoryContentHash(memory)) {
        valid.push(memory);
      } else {
        await this.appendEvent(config.projectId, memory.id, "memory_quarantined");
      }
    }
    for (const memory of valid) {
      await this.importMemory(config.projectId, memory);
    }

    const complete = duplicateIds.size === 0 && validation.quarantined.length === 0 && valid.length === remoteFiles.length;
    // The manifest alone decides removals, so one unreadable record does not keep removed memories in use.
    // Duplicate or malformed IDs may stand for a lost entry, so such a manifest removes nothing.
    if (duplicateIds.size === 0 && [...authoritativeIds].every(isSafeMemoryId) && changedFiles === undefined) {
      const current = await this.memoryStore.list(config.projectId);
      for (const memory of current) {
        if (memory.source.kind === "import" && memory.source.tool === "github" && !authoritativeIds.has(memory.id)) {
          await this.memoryStore.supersede(config.projectId, memory.id);
          await this.appendEvent(config.projectId, memory.id, "memory_removed");
        }
      }
    }
    return { complete };
  }

  private async importMemory(projectId: string, memory: SharedMemoryEntry): Promise<void> {
    const current = await this.memoryStore.findById(projectId, memory.id);
    if (current !== undefined && sameSharedMemory(current, memory)) return;
    if (current !== undefined && current.source.kind !== "import") {
      const existing = await this.collaborationStore.getProposal(projectId, memory.id);
      if (!isSupersededProposalStaging(current, existing)) {
        const timestamp = this.now();
        await this.collaborationStore.saveProposal({
          ...(existing ?? {
            projectId,
            memory,
            retry: { status: "not_scheduled" as const, attempts: 0 },
            createdAt: timestamp,
          }),
          state: "conflict",
          updatedAt: timestamp,
        });
        await this.appendEvent(projectId, memory.id, "memory_conflicted");
        return;
      }
    }
    // Repository provenance is never in the shared payload. Keep it only while the content still matches what the evidence supports.
    const repository = current?.content === memory.content ? current.source.repository : undefined;
    await this.memoryStore.save({ ...memory, source: { kind: "import", tool: "github", ...(repository ? { repository } : {}) } });
    await this.appendEvent(projectId, memory.id, "memory_imported");
  }

  private async appendEvent(
    projectId: string,
    memoryId: string | undefined,
    type: CollaborationEvent["type"],
    details: Pick<CollaborationEvent, "reviewUrl" | "closedBy"> = {},
  ): Promise<void> {
    await this.collaborationStore.appendEvent({
      id: createId("collab_evt"),
      projectId,
      ...(memoryId === undefined ? {} : { memoryId }),
      type,
      ...details,
      createdAt: this.now(),
    });
  }

  private async publish(
    existing: MemoryEntry,
    entry: MemoryEntry,
    operation: "upsert" | "remove",
    removalMemoryIds: string[] = [],
  ): Promise<PublishAcceptedMemoryResult> {
    const { projectId, id } = existing;
    const decision: ProposalDecision = {
      ...await this.removalsOf(projectId, removalMemoryIds),
      ...basedOn(existing),
      ...(operation === "upsert" && existing.source.kind === "import" && existing.source.tool === "github" ? { baseShared: true } : {}),
    };
    return this.runProjectOperation(projectId, () => this.publishProjectMemory(projectId, id, entry, operation, decision));
  }

  private async publishProjectMemory(
    projectId: string,
    memoryId: string,
    entry: MemoryEntry,
    operation: "upsert" | "remove",
    decided: ProposalDecision,
    automaticRetry = false,
    recorded = false,
  ): Promise<PublishAcceptedMemoryResult> {
    let memory: SharedMemoryEntry;
    try {
      memory = sharedMemory(entry);
      createMemoryFile(memory);
    } catch {
      return { kind: "rejected", code: "GITHUB_MEMORY_INVALID", message: "The accepted memory cannot be published safely." };
    }

    const config = await this.connectedProjectConfig(projectId);
    if (config === undefined) {
      return { kind: "rejected", code: "GITHUB_TEAM_NOT_CONFIGURED", message: "GitHub Team mode is not configured for this project." };
    }

    let existing = withoutForeignReview(await this.collaborationStore.getProposal(projectId, memoryId), config.repository);
    // A record that only announces this first attempt is not a failed one.
    let recordedBranch: string | undefined;
    const decision = recorded && existing !== undefined ? existing
      : automaticRetry ? decided
      : withKnownVersion(decided, existing);
    if (recorded && existing?.state === "sync_failed" && existing.review === undefined && existing.retry.attempts === 1) {
      recordedBranch = existing.retry.branch;
      existing = undefined;
    }
    const timestamp = this.now();
    const finished = existing?.state === "active" || existing?.state === "rejected";
    const attemptOf = (freshAttempt: boolean): CollaborationProposal => {
      const attempt = this.proposalForAttempt(existing, memory, timestamp, freshAttempt, operation, decision);
      if (!automaticRetry) return acceptedAt(attempt, timestamp);
      const accepted = existing?.retry.acceptedAt;
      return accepted === undefined ? attempt : { ...attempt, retry: { ...attempt.retry, acceptedAt: accepted } };
    };
    if (existing?.state === "sync_failed" && existing.retry.nextAttemptAt !== undefined && timestamp < existing.retry.nextAttemptAt) {
      // The scheduled retry must publish what was accepted last.
      if (!automaticRetry) await this.collaborationStore.saveProposal(attemptOf(false));
      return { kind: "retry_deferred", nextAttemptAt: existing.retry.nextAttemptAt };
    }
    const repositoryProblem = await this.repositoryProblem(config.repository);
    if (repositoryProblem !== undefined) {
      const attempt = attemptOf(finished);
      return this.schedulePublicationRetry(
        finished ? onBranch(attempt, proposalBranch(memoryId, timestamp, true))
          : recordedBranch === undefined ? attempt : onBranch(attempt, recordedBranch),
        timestamp,
        repositoryProblem,
      );
    }

    if (existing?.state === "sync_failed" && existing.review === undefined && existing.retry.branch !== undefined) {
      // GitHub may have created the pull request of the failed attempt although its answer never arrived.
      const review = await this.pullRequestOnBranch(config, existing.retry.branch, memoryId, "all");
      if (review === "unavailable") return this.schedulePublicationRetry(attemptOf(false), timestamp, publicationFailed);
      if (review !== undefined) {
        existing = { ...existing, review, branchCommits: existing.branchCommits ?? existing.retry.commits ?? [] };
        await this.appendEvent(projectId, memoryId, "proposal_created", { reviewUrl: review.url });
        await this.appendEvent(projectId, memoryId, "review_created", { reviewUrl: review.url });
      }
    }

    const reusable = existing?.review !== undefined && (existing.state === "proposed" || existing.state === "sync_failed");
    const reviewView = reusable
      ? parsePullRequestView(await this.github.inspectPullRequest(repositoryAddress(config.repository), existing!.review!.id))
      : undefined;
    const prior = reviewView?.state === "OPEN" ? existing : undefined;
    // Without knowing whether the pull request is still open, another one could repeat a rejected or merged proposal.
    if (reusable && reviewView === undefined) return this.schedulePublicationRetry(attemptOf(false), timestamp, publicationFailed);
    if (reviewView?.state === "MERGED") {
      const review = mergedReview(existing!.review!, reviewView);
      if (automaticRetry) {
        const contained = await this.reviewContained(config, existing!);
        const shared = contained === false ? await this.isShared(config, existing!) : contained;
        if (shared === undefined) return this.schedulePublicationRetry(existing!, timestamp, publicationFailed);
        if (shared) {
          // The next refresh activates it together with importing the merged snapshot and its removals.
          const merged: CollaborationProposal = {
            ...existing!, state: "proposed", review, retry: { status: "not_scheduled", attempts: 0 }, updatedAt: timestamp,
          };
          await this.collaborationStore.saveProposal(merged);
          return { kind: "published", proposal: merged };
        }
      }
      await this.appendEvent(projectId, memoryId, "review_merged", { reviewUrl: review.url });
    }
    if (automaticRetry && reviewView?.state === "CLOSED" && !acceptedAfter(existing!, reviewView.closedAt)) {
      await this.rejectProposal(config, existing!, existing!.review!, reviewView.closedAt);
      return { kind: "rejected", code: "GITHUB_PROPOSAL_REJECTED", message: "The pull request was closed without merging, so the memory was not proposed again." };
    }
    if (automaticRetry && prior?.review !== undefined && prior.retry.descriptionPending) {
      return this.retryDescription(config, prior, prior.review, timestamp);
    }
    const staleReview = reviewView !== undefined && reviewView.state !== "OPEN";
    const freshLifecycle = staleReview || finished;
    const failedBranch = freshLifecycle || prior !== undefined ? undefined : existing?.retry.branch;
    const branch = prior?.review?.branch ?? failedBranch ?? recordedBranch ?? proposalBranch(memoryId, timestamp, freshLifecycle);
    let proposal = onBranch(attemptOf(freshLifecycle), branch);
    if (reviewView?.state === "CLOSED") {
      // The replacement takes the place of the closed proposal in one write. Until then the accepted content stays queued,
      // so neither a failed history write nor an interruption can leave only the rejection.
      const { closedBy } = await this.pullRequestClosedBy(config, existing!.review!);
      await this.appendReviewClosed(projectId, memoryId, existing!.review!, closedBy);
      await this.collaborationStore.saveProposal(this.failedProposal(proposal, timestamp, publicationFailed.code));
    }
    const discovered = prior?.review === undefined
      ? await this.findExistingPullRequest(config, branch, memoryId)
      : undefined;
    const existingReview = prior?.review ?? discovered;
    // A teammate who edits the same memory can have opened this pull request, so its commits are not taken for our own.
    if (discovered !== undefined) proposal = { ...proposal, branchCommits: proposal.branchCommits ?? proposal.retry.commits ?? [] };
    const isUpdate = existingReview !== undefined;
    let pushed = false;
    try {
      const action = isUpdate ? "update" : "propose";
      await this.ensureDefaultBranch(config);
      await this.runPublicationCommand(this.github.fetchDefaultBranch(config.checkoutPath, config.repository.defaultBranch));
      let branchExists = existingReview !== undefined;
      if (branchExists) {
        await this.runPublicationCommand(this.github.fetchBranch(config.checkoutPath, branch, { rewritten: true }));
      } else if (failedBranch !== undefined) {
        // The failed attempt may have pushed this branch before its pull request could be created.
        branchExists = succeeded(await this.github.fetchBranch(config.checkoutPath, branch));
      }
      if (automaticRetry && prior !== undefined && existingReview !== undefined && await this.containsLastCommit(config, prior, branch)) {
        // Only the answer to the last push was lost. Reviewers may have changed the branch since then.
        return await this.retryDescription(config, { ...prior, review: existingReview }, existingReview, timestamp);
      }
      await this.checkoutProposalBranch(config, branch, `origin/${branchExists ? branch : config.repository.defaultBranch}`);
      // The branch still has the files of the previous version, which may have removed other memories than this one.
      if (branchExists && await this.proposalBranchRelation(config, branch, existing ?? proposal) === "behind") {
        await this.startMergeOfDefaultBranch(config);
      }
      const skippedRemovals = await this.changedRemovals(config, proposal);
      if (skippedRemovals.length > 0) {
        proposal = withoutRemovals(proposal, skippedRemovals);
        await this.recordSyncProblem(projectId, removalsSkipped(skippedRemovals), "publish_github_memory");
      }
      const published = await this.writeProposalFiles(config, proposal, existingReview);
      // Kept beside the next commit, because the push of that one can fail.
      if (published !== undefined) proposal = { ...proposal, branchCommits: proposal.branchCommits ?? [published] };
      await this.runPublicationCommand(this.github.addOpenMembraneFiles(config.checkoutPath));
      // If only the answer to an earlier push was lost, the branch already has these files.
      await this.runPublicationCommand(this.github.commit(config.checkoutPath, proposalCommitSubject(action, memoryId), { allowEmpty: true }));
      const commit = parseCommit(await this.github.headCommit(config.checkoutPath));
      if (commit === undefined) throw new Error("The proposal commit could not be read.");
      proposal = {
        ...proposal,
        branchCommits: [...proposal.branchCommits ?? [], commit],
        retry: { ...proposal.retry, commits: [...proposal.retry.commits ?? [], commit] },
      };
      // Saved first, so that an interrupted daemon still finds the branch and its pull request.
      await this.collaborationStore.saveProposal(this.failedProposal(proposal, timestamp, publicationFailed.code));
      const pullRequest = proposalPullRequest(config, proposal, branch, action);
      await this.runPublicationCommand(this.github.pushBranch(config.checkoutPath, branch));
      pushed = true;
      proposal = { ...proposal, branchCommits: [commit] };
      let review = existingReview;
      if (review === undefined) {
        const result = await this.github.createPullRequest(pullRequest);
        const url = succeeded(result) ? parsePullRequestUrl(result.stdout) : undefined;
        review = url === undefined ? await this.findExistingPullRequest(config, branch, memoryId) : {
          provider: "github",
          id: pullRequestId(url),
          url,
          branch,
        };
        if (review === undefined) throw new Error("Pull request creation failed.");
      } else {
        await this.runPublicationCommand(this.updatePullRequest(memoryId, { ...pullRequest, number: review.id }));
      }

      const updated: CollaborationProposal = {
        ...proposal,
        state: "proposed",
        review,
        retry: { status: "not_scheduled", attempts: 0 },
        updatedAt: timestamp,
      };
      await this.collaborationStore.saveProposal(updated);
      await this.appendEvent(projectId, memoryId, prior === undefined ? "proposal_created" : "review_updated", { reviewUrl: review.url });
      if (existingReview === undefined) await this.appendEvent(projectId, memoryId, "review_created", { reviewUrl: review.url });
      return { kind: "published", proposal: updated };
    } catch (error) {
      if (error instanceof PublicationBlockedError) {
        if (error.problem !== sharedVersionRemoved || existingReview !== undefined) {
          return this.schedulePublicationRetry(proposal, timestamp, error.problem);
        }
        // Nobody can edit the removed memory again, so a queued change would never end.
        await this.collaborationStore.saveProposal({
          ...proposal, state: "rejected", retry: { status: "not_scheduled", attempts: 0 }, updatedAt: timestamp,
        });
        await this.recordSyncProblem(projectId, sharedVersionRemoved, "publish_github_memory");
        return { kind: "rejected", code: "GITHUB_PROPOSAL_REJECTED", message: sharedVersionRemoved.message };
      }
      // Pushing again could overwrite what reviewers change meanwhile, so only the description is repeated.
      if (pushed && existingReview !== undefined) {
        return this.schedulePublicationRetry({
          ...proposal, review: existingReview, retry: { ...proposal.retry, descriptionPending: true },
        }, timestamp, publicationFailed);
      }
      const openReview = await this.findExistingPullRequest(config, branch, memoryId);
      const review = openReview ?? existingReview;
      // Until the push succeeds, an open pull request still shows reviewers the previous content.
      if (openReview !== undefined && pushed) {
        const recovered: CollaborationProposal = {
          ...proposal,
          state: "proposed",
          review: openReview,
          retry: { status: "not_scheduled", attempts: 0 },
          updatedAt: timestamp,
        };
        try {
            await this.collaborationStore.saveProposal(recovered);
            await this.appendEvent(projectId, memoryId, "review_created", { reviewUrl: openReview.url });
            return { kind: "published", proposal: recovered };
        } catch {
          // Retry state below remains the durable fallback if recovery cannot be persisted.
        }
      }
      return this.schedulePublicationRetry({
        ...proposal,
        ...(review === undefined ? {} : { review }),
      }, timestamp, publicationFailed);
    }
  }

  private async retryDescription(
    config: CollaborationProjectConfig,
    proposal: CollaborationProposal,
    review: CollaborationReview,
    timestamp: string,
  ): Promise<PublishAcceptedMemoryResult> {
    const result = await this.updatePullRequest(proposal.memory.id, {
      ...proposalPullRequest(config, proposal, review.branch, "update"), number: review.id,
    }).catch(() => undefined);
    if (result === undefined || !succeeded(result)) return this.schedulePublicationRetry(proposal, timestamp, publicationFailed);
    const commit = proposal.retry.commits?.at(-1);
    const published: CollaborationProposal = {
      ...proposal,
      ...(commit === undefined ? {} : { branchCommits: [commit] }),
      state: "proposed",
      retry: { status: "not_scheduled", attempts: 0 },
      updatedAt: timestamp,
    };
    await this.collaborationStore.saveProposal(published);
    await this.appendEvent(proposal.projectId, proposal.memory.id, "review_updated", { reviewUrl: review.url });
    return { kind: "published", proposal: published };
  }

  /** Keeps what people wrote outside of OpenMembrane's own section of the description. */
  private async updatePullRequest(memoryId: string, pullRequest: Parameters<GitHubCli["updatePullRequest"]>[0]): Promise<CommandResult> {
    const result = await this.github.pullRequestBody(pullRequest.repository, pullRequest.number);
    const current = succeeded(result) ? parsePullRequestBody(result.stdout) : undefined;
    if (current === undefined) throw new Error("The description of the pull request could not be read.");
    return this.github.updatePullRequest({ ...pullRequest, body: updatedDescription(memoryId, current, pullRequest.body) });
  }

  /** Whether the fetched branch has the commit with the content that is still to be published. */
  private async containsLastCommit(config: CollaborationProjectConfig, { retry }: CollaborationProposal, branch: string): Promise<boolean> {
    const commit = retry.commits?.at(-1);
    if (commit === undefined) return false;
    const result = await this.github.isAncestor(config.checkoutPath, commit, `origin/${branch}`);
    if (result.errorCode !== undefined) throw new Error("The proposal branch could not be compared.");
    return succeeded(result);
  }

  /**
   * Whether the pull request contained the pending content, even if reviewers then edited it. Returns undefined when GitHub
   * cannot answer. Times prove nothing here, because the clocks of this machine and GitHub may differ.
   */
  private async reviewContained(config: CollaborationProjectConfig, proposal: CollaborationProposal): Promise<boolean | undefined> {
    const commits = proposal.retry.commits;
    if (commits === undefined || proposal.review === undefined) return false;
    const result = await this.github.pullRequestCommits(
      config.repository.host,
      `${config.repository.owner}/${config.repository.name}`,
      proposal.review.id,
    );
    if (!succeeded(result)) return undefined;
    const reviewed = new Set(result.stdout.split(/\r?\n/));
    return commits.some((commit) => reviewed.has(commit));
  }

  private async schedulePublicationRetry(
    proposal: CollaborationProposal,
    timestamp: string,
    problem: SyncProblem,
  ): Promise<PublishAcceptedMemoryResult> {
    const failed = this.failedProposal(proposal, timestamp, problem.code);
    await this.collaborationStore.saveProposal(failed);
    await this.appendEvent(proposal.projectId, proposal.memory.id, "retry_scheduled",
      proposal.review === undefined ? {} : { reviewUrl: proposal.review.url });
    await this.recordSyncProblem(proposal.projectId, problem, "publish_github_memory");
    return {
      kind: "retry_scheduled",
      code: "GITHUB_PUBLICATION_FAILED",
      nextAttemptAt: failed.retry.nextAttemptAt as string,
    };
  }

  private async repositoryView(repository: CollaborationProjectConfig["repository"]): Promise<GitHubRepositoryView | undefined> {
    return parseRepositoryView(await this.github.repositoryView(repositoryAddress(repository)), `${repository.owner}/${repository.name}`);
  }

  private async repositoryProblem(repository: CollaborationProjectConfig["repository"]): Promise<SyncProblem | undefined> {
    const view = await this.repositoryView(repository);
    if (view === undefined) {
      return {
        code: "GITHUB_REPOSITORY_UNAVAILABLE",
        message: "OpenMembrane could not confirm that the shared repository is still private, so the memory was not published. " +
          "It may have been moved, or this GitHub account may have lost access. A retry has been scheduled.",
      };
    }
    if (!view.isPrivate) {
      return {
        code: "GITHUB_REPOSITORY_NOT_PRIVATE",
        message: "The shared repository is no longer private, so the memory was not published. Make the repository private again to resume publishing.",
      };
    }
    return defaultBranchProblem(view, repository);
  }

  private proposalForAttempt(
    existing: CollaborationProposal | undefined,
    memory: SharedMemoryEntry,
    timestamp: string,
    freshAttempt = false,
    operation: "upsert" | "remove" = "upsert",
    { removalMemoryIds = [], removalHashes, skippedRemovalIds, baseHashes, baseShared }: ProposalDecision = {},
  ): CollaborationProposal {
    return {
      projectId: memory.projectId,
      memory,
      operation,
      ...(removalMemoryIds.length === 0 ? {} : { removalMemoryIds, ...(removalHashes === undefined ? {} : { removalHashes }) }),
      ...(skippedRemovalIds === undefined ? {} : { skippedRemovalIds }),
      ...(baseHashes === undefined ? {} : { baseHashes }),
      ...(baseShared === undefined ? {} : { baseShared }),
      ...(freshAttempt || existing?.branchCommits === undefined ? {} : { branchCommits: existing.branchCommits }),
      state: existing?.state ?? "proposed",
      ...(freshAttempt || existing?.review === undefined ? {} : { review: existing.review }),
      retry: freshAttempt ? { status: "not_scheduled", attempts: 0 } : existing?.retry ?? { status: "not_scheduled", attempts: 0 },
      createdAt: freshAttempt ? timestamp : existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
  }

  /** The local copies are what the user saw when deciding that they are replaced. */
  private async removalsOf(projectId: string, removalMemoryIds: string[]): Promise<ProposalDecision> {
    if (removalMemoryIds.length === 0) return {};
    const removalHashes: Record<string, string> = {};
    for (const id of removalMemoryIds) {
      const memory = await this.memoryStore.findById(projectId, id);
      if (memory !== undefined) removalHashes[id] = sharedMemoryContentHash(sharedMemory(memory));
    }
    return { removalMemoryIds, removalHashes };
  }

  /** Removals of memories whose version on the default branch is not the one the user decided about. */
  private async changedRemovals(config: CollaborationProjectConfig, proposal: CollaborationProposal): Promise<string[]> {
    const { removalMemoryIds = [], removalHashes } = proposal;
    if (removalMemoryIds.length === 0 || removalHashes === undefined) return [];
    const shared = new Map((await this.defaultBranchSnapshot(config)).memories.map((memory) => [memory.id, memory]));
    return removalMemoryIds.filter((id) => {
      const memory = shared.get(id);
      return memory !== undefined && Object.hasOwn(removalHashes, id) && sharedMemoryContentHash(memory) !== removalHashes[id];
    });
  }

  private async writeProposalFiles(
    config: CollaborationProjectConfig,
    proposal: CollaborationProposal,
    openReview?: CollaborationReview,
  ): Promise<string | undefined> {
    const { memory, operation = "upsert", removalMemoryIds = [], baseHashes, baseShared } = proposal;
    const { memories: defaultMemories, generatedAt, proposed, removedProposed } = await this.defaultBranchSnapshot(config, memory.id);
    if (baseShared && operation !== "remove" && removedProposed) throw new PublicationBlockedError(sharedVersionRemoved);
    if (baseHashes !== undefined && proposed !== undefined &&
      ![...baseHashes, sharedMemoryContentHash(memory)].includes(sharedMemoryContentHash(proposed))) {
      throw new PublicationBlockedError(sharedVersionChanged);
    }
    const removedIds = new Set(operation === "remove" ? [memory.id] : removalMemoryIds);
    if (![...removedIds].every(isSafeMemoryId)) throw new Error("A removed memory has an unsafe ID.");
    const memories = operation === "remove"
      ? defaultMemories.filter((entry) => !removedIds.has(entry.id))
      : [...defaultMemories.filter((entry) => entry.id !== memory.id && !removedIds.has(entry.id)), memory];
    if (memories.length > maxSharedMemories) {
      throw new PublicationBlockedError({
        code: memoryLimitExceeded.code,
        message: `The shared repository already has the maximum of ${maxSharedMemories} memories, so the memory was not published. ` +
          "Remove a shared memory to resume publishing.",
      });
    }
    const manifestFile = createManifestFile({
      projectId: memory.projectId,
      defaultBranch: config.repository.defaultBranch,
      memories,
      // A new time in every proposal would make all open pull requests conflict.
      generatedAt: generatedAt ?? this.now(),
    });
    await mkdir(dirname(config.checkoutPath), { recursive: true });
    await ensureRealDirectory(config.checkoutPath);
    await ensureRealDirectory(join(config.checkoutPath, ".openmembrane"));
    await ensureRealDirectory(join(config.checkoutPath, ".openmembrane", "memories"));
    const published = openReview === undefined ? undefined
      : await this.assertKeepsReviewerChanges(config, proposal, openReview, memories, removedIds);
    const outdated = await this.outdatedFiles(config, memories.filter((entry) => entry.id !== memory.id));
    if (operation !== "remove") {
      const memoryFile = createMemoryFile(memory);
      await replaceFile(join(config.checkoutPath, memoryFile.path), memoryFile.content);
    }
    for (const entry of outdated) {
      const memoryFile = createMemoryFile(entry);
      await replaceFile(join(config.checkoutPath, memoryFile.path), memoryFile.content);
    }
    for (const id of removedIds) {
      await rm(join(config.checkoutPath, ".openmembrane", "memories", `${id}.json`), { force: true });
    }
    await replaceFile(join(config.checkoutPath, manifestFile.path), manifestFile.content);
    return published;
  }

  /** Shared memories whose checked-out file is missing or differs, for example because an earlier version of this proposal removed them. */
  private async outdatedFiles(config: CollaborationProjectConfig, shared: readonly SharedMemoryEntry[]): Promise<SharedMemoryEntry[]> {
    const present = new Set(await readdir(join(config.checkoutPath, ".openmembrane", "memories")));
    const outdated: SharedMemoryEntry[] = [];
    for (const entry of shared) {
      const path = memoryFilePath(entry.id);
      const content = present.has(`${entry.id}.json`) ? await readBranchFile(join(config.checkoutPath, path)) : undefined;
      if (fileContentHash(config, path, content) !== sharedMemoryContentHash(entry)) outdated.push(entry);
    }
    return outdated;
  }

  /**
   * Blocks if publishing these memories would undo what someone else decided on the branch of an open pull request. HEAD is
   * still the tip of that branch here, even if a merge of the default branch has been started. Returns our own last commit.
   */
  private async assertKeepsReviewerChanges(
    config: CollaborationProjectConfig,
    { memory, branchCommits }: CollaborationProposal,
    review: CollaborationReview,
    memories: readonly SharedMemoryEntry[],
    removedIds: ReadonlySet<string>,
  ): Promise<string | undefined> {
    const result = await this.github.commitsSince(config.checkoutPath, config.repository.defaultBranch);
    if (!succeeded(result)) throw new Error("The history of the proposal branch could not be read.");
    // The default branch already has everything that is on the branch.
    if (result.stdout.trim() === "") return undefined;
    const commits = result.stdout.trim().split("\n").map((line) => ({ hash: line.slice(0, line.indexOf(" ")), subject: line.slice(line.indexOf(" ") + 1).trim() }));
    // Proposals of earlier versions did not record their commits, so only the subject tells them apart.
    const latest = commits.find(({ hash, subject }) => branchCommits?.includes(hash) ?? proposalCommitSubjects(memory.id).includes(subject));
    if (latest !== undefined && latest === commits[0]) return latest.hash;
    // A rebase or an amended commit removes ours from the branch, but its content still tells what changed since.
    const candidates = latest === undefined ? [...branchCommits ?? []].reverse() : [latest.hash];
    for (const own of candidates) {
      if (await this.onlyOwnChangesSince(config, own, memories, removedIds)) return own;
    }
    throw new PublicationBlockedError(reviewerChanges(review));
  }

  /**
   * Compares the branch with a three-way merge of our commit and the default branch that the branch contains. A difference
   * was decided by someone else, unless publishing leads to the same result.
   */
  private async onlyOwnChangesSince(
    config: CollaborationProjectConfig,
    own: string,
    memories: readonly SharedMemoryEntry[],
    removedIds: ReadonlySet<string>,
  ): Promise<boolean> {
    const shared = `origin/${config.repository.defaultBranch}`;
    const mergeBase = async (revision: string): Promise<string | undefined> => {
      const result = await this.github.mergeBase(config.checkoutPath, shared, revision);
      if (result.errorCode !== undefined) throw new Error("The proposal branch could not be compared.");
      return parseCommit(result);
    };
    const [before, after] = [await mergeBase(own), await mergeBase("HEAD")];
    if (before === undefined || after === undefined) return false;
    const [base, ours, theirs, current] = await Promise.all([before, own, after, "HEAD"].map((revision) => this.branchContent(config, revision)));
    if (current!.listed === undefined) return false;

    const wanted = new Map(memories.map((entry) => [entry.id, sharedMemoryContentHash(entry)]));
    for (const id of new Set([...wanted.keys(), ...current!.listed])) {
      const isListed = ({ listed }: BranchContent): boolean | undefined => listed?.has(id);
      const [inBase, inOurs, inTheirs] = [base!, ours!, theirs!].map(isListed);
      const expected = inOurs === inBase ? inTheirs : inTheirs === inBase ? inOurs : undefined;
      if (isListed(current!) !== expected && isListed(current!) !== wanted.has(id)) return false;
    }

    for (const id of new Set([...wanted.keys(), ...removedIds])) {
      const path = memoryFilePath(id);
      const hashIn = async ({ revision, files }: BranchContent): Promise<string | undefined> => {
        if (!files.has(id)) return undefined;
        const result = await this.github.showFile(config.checkoutPath, revision, path);
        if (result.errorCode !== undefined && result.errorCode !== outputTooLargeErrorCode) throw new Error("The proposal branch could not be compared.");
        return fileContentHash(config, path, succeeded(result) ? result.stdout : undefined);
      };
      const isSame = async (first: BranchContent, second: BranchContent): Promise<boolean> => {
        if (first.files.get(id) === second.files.get(id)) return true;
        const hash = await hashIn(first);
        return hash !== undefined && hash === await hashIn(second);
      };
      const expected = await isSame(ours!, base!) ? theirs! : await isSame(theirs!, base!) || await isSame(ours!, theirs!) ? ours! : undefined;
      if (expected !== undefined && await isSame(current!, expected)) continue;
      if (current!.files.has(id) ? !wanted.has(id) || await hashIn(current!) !== wanted.get(id) : wanted.has(id)) return false;
    }
    return true;
  }

  private async branchContent(config: CollaborationProjectConfig, revision: string): Promise<BranchContent> {
    const [files, manifest] = await Promise.all([
      this.github.memoryFiles(config.checkoutPath, revision),
      this.github.showFile(config.checkoutPath, revision, manifestFilePath),
    ]);
    if (!succeeded(files) || (manifest.errorCode !== undefined && manifest.errorCode !== outputTooLargeErrorCode)) {
      throw new Error("The proposal branch could not be compared.");
    }
    return {
      revision,
      files: new Map(files.stdout.split("\0").flatMap((line): [string, string][] => {
        const [object = "", path = ""] = line.split("\t");
        return !path.endsWith(".json") ? [] : [[memoryIdFromPath(path), object]];
      })),
      listed: succeeded(manifest) ? listedMemories(manifest.stdout) : manifest.errorCode === undefined ? new Set() : undefined,
    };
  }

  private async ensureDefaultBranch(config: CollaborationProjectConfig): Promise<void> {
    if (config.repositoryInitialized !== false) return;
    // Fails while the repository is empty. It succeeds if GitHub accepted an earlier push whose answer was lost.
    await this.github.fetchDefaultBranch(config.checkoutPath, config.repository.defaultBranch);
    const projectFile = await this.github.showRemoteFile(config.checkoutPath, config.repository.defaultBranch, ".openmembrane/project.json");
    if (succeeded(projectFile)) {
      const validation = validateProjectFile(projectFile.stdout, config.projectId);
      if (validation.kind !== "valid" || validation.value.defaultBranch !== config.repository.defaultBranch) {
        throw new Error("Default branch OpenMembrane metadata is invalid.");
      }
      await this.collaborationStore.saveProjectConfig({ ...config, repositoryInitialized: true, updatedAt: this.now() });
      return;
    }
    if (projectFile.errorCode !== undefined) throw new Error("Default branch OpenMembrane metadata could not be read.");

    // An earlier attempt may have created the branch here without being able to push it.
    await this.runPublicationCommand(this.github.deleteLocalBranch(config.checkoutPath, config.repository.defaultBranch));
    await this.runPublicationCommand(this.github.checkoutOrphanBranch(config.checkoutPath, config.repository.defaultBranch));
    // This commit goes to the default branch without a review, so it must contain nothing but the project file.
    await this.runPublicationCommand(this.github.clearIndex(config.checkoutPath));
    await this.runPublicationCommand(this.github.removeUntrackedOpenMembraneFiles(config.checkoutPath));
    const metadata = createProjectFile({ projectId: config.projectId, defaultBranch: config.repository.defaultBranch });
    await mkdir(dirname(config.checkoutPath), { recursive: true });
    await ensureRealDirectory(config.checkoutPath);
    await ensureRealDirectory(join(config.checkoutPath, ".openmembrane"));
    await replaceFile(join(config.checkoutPath, metadata.path), metadata.content);
    await this.runPublicationCommand(this.github.addOpenMembraneFiles(config.checkoutPath));
    await this.runPublicationCommand(this.github.commit(config.checkoutPath, "memory: initialize OpenMembrane"));
    await this.runPublicationCommand(this.github.pushBranch(config.checkoutPath, config.repository.defaultBranch));
    await this.collaborationStore.saveProjectConfig({ ...config, repositoryInitialized: true, updatedAt: this.now() });
  }

  /**
   * The shared version of the proposed memory is returned on its own, and left out if it is invalid or does not match the
   * manifest, because a proposal may repair it.
   */
  private async defaultBranchSnapshot(
    config: CollaborationProjectConfig,
    proposedMemoryId?: string,
  ): Promise<{ memories: SharedMemoryEntry[]; generatedAt?: string; proposed?: SharedMemoryEntry; removedProposed?: boolean }> {
    const manifestResult = await this.github.showRemoteFile(config.checkoutPath, config.repository.defaultBranch, ".openmembrane/manifest.json");
    if (!succeeded(manifestResult)) {
      if (manifestResult.errorCode === outputTooLargeErrorCode) throw new PublicationBlockedError(memoryLimitExceeded);
      // Only Git itself can report a missing manifest. Treating a timeout as one would propose removing every memory.
      if (manifestResult.errorCode !== undefined) throw new Error("Default branch manifest could not be read.");
      return { memories: [] };
    }
    const manifest = validateManifestFile(manifestResult.stdout, config.projectId);
    if (manifest.kind !== "valid" || manifest.value.defaultBranch !== config.repository.defaultBranch) {
      throw new Error("Default branch manifest is invalid.");
    }
    if (manifest.value.memories.length > maxSharedMemories) throw new PublicationBlockedError(memoryLimitExceeded);
    const ids = manifest.value.memories.map((item) => item.id);
    if (duplicateManifestIds(ids).size > 0) throw new Error("Default branch manifest contains duplicate memories.");
    const files = await this.readSharedFiles(config, ids.map((id) => `.openmembrane/memories/${id}.json`));
    if (files === undefined) throw new PublicationBlockedError(sharedFilesTimedOut);
    const snapshotFiles = files.filter((file) => memoryIdFromPath(file.path) !== proposedMemoryId);
    const validation = validateMemoryFiles(snapshotFiles, config.projectId);
    if (validation.quarantined.length > 0 || validation.valid.length !== snapshotFiles.length) {
      throw new Error("Default branch memory snapshot is invalid.");
    }
    const hashes = new Map(manifest.value.memories.map((item) => [item.id, item.contentHash]));
    if (validation.valid.some((item) => hashes.get(item.id) !== sharedMemoryContentHash(item))) {
      throw new Error("Default branch memory snapshot hash mismatch.");
    }
    const proposed = validateMemoryFiles(files.filter((file) => !snapshotFiles.includes(file)), config.projectId).valid
      .find((item) => hashes.get(item.id) === sharedMemoryContentHash(item));
    return {
      memories: validation.valid,
      generatedAt: manifest.value.generatedAt,
      ...(proposed === undefined ? {} : { proposed }),
      removedProposed: proposedMemoryId !== undefined && !hashes.has(proposedMemoryId),
    };
  }

  /** Returns undefined when a read times out or all reads together take too long, so a partial snapshot is never used. */
  private async readSharedFiles(
    config: CollaborationProjectConfig,
    paths: readonly string[],
  ): Promise<{ path: string; content: string }[] | undefined> {
    const deadline = performance.now() + sharedFilesTimeoutMs;
    const files: { path: string; content: string }[] = [];
    const remaining = paths.entries();
    let stopped = false;
    await Promise.all(Array.from({ length: Math.min(maxConcurrentFileReads, paths.length) }, async () => {
      for (const [index, path] of remaining) {
        const remainingMs = deadline - performance.now();
        if (stopped || remainingMs <= 0) {
          stopped = true;
          return;
        }
        const result = await this.github.showRemoteFile(
          config.checkoutPath,
          config.repository.defaultBranch,
          path,
          Math.min(remainingMs, githubCommandTimeoutsMs.default),
        );
        if (result.errorCode === commandTimedOutErrorCode) stopped = true;
        files[index] = { path, content: succeeded(result) ? result.stdout : "" };
      }
    }));
    return stopped ? undefined : files;
  }

  private async runProjectOperation<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.projectOperations.get(projectId) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const completion = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => completion);
    this.projectOperations.set(projectId, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release?.();
      if (this.projectOperations.get(projectId) === tail) this.projectOperations.delete(projectId);
    }
  }

  private async findExistingPullRequest(
    config: CollaborationProjectConfig,
    branch: string,
    memoryId: string,
  ): Promise<CollaborationProposal["review"] | undefined> {
    const review = await this.pullRequestOnBranch(config, branch, memoryId, "open");
    return review === "unavailable" ? undefined : review;
  }

  private async pullRequestOnBranch(
    config: CollaborationProjectConfig,
    branch: string,
    memoryId: string,
    state: "open" | "all",
  ): Promise<NonNullable<CollaborationProposal["review"]> | "unavailable" | undefined> {
    try {
      const pullRequests = parsePullRequests(await this.github.listPullRequests(repositoryAddress(config.repository), branch, state));
      if (pullRequests === undefined) return "unavailable";
      const marker = descriptionStart(memoryId);
      const match = pullRequests.find((pullRequest) => pullRequest.body.includes(marker));
      return match === undefined ? undefined : {
        provider: "github",
        id: match.number,
        url: match.url,
        branch,
      };
    } catch {
      return "unavailable";
    }
  }

  /** Whether the default branch already has the result of the proposal. Returns undefined when that cannot be read. */
  private async isShared(config: CollaborationProjectConfig, proposal: CollaborationProposal): Promise<boolean | undefined> {
    try {
      await this.ensureDefaultBranch(config);
      await this.runPublicationCommand(this.github.fetchDefaultBranch(config.checkoutPath, config.repository.defaultBranch));
      const shared = new Map((await this.defaultBranchSnapshot(config)).memories.map((memory) => [memory.id, memory]));
      if ((proposal.removalMemoryIds ?? []).some((id) => shared.has(id))) return false;
      const current = shared.get(proposal.memory.id);
      if (proposal.operation === "remove") return current === undefined;
      return current !== undefined && sharedMemoryContentHash(current) === sharedMemoryContentHash(proposal.memory);
    } catch {
      return undefined;
    }
  }

  private async runPublicationCommand(command: Promise<CommandResult>): Promise<void> {
    if (!succeeded(await command)) throw new Error("GitHub publication command failed.");
  }

  private failedProposal(proposal: CollaborationProposal, timestamp: string, failureCode: string): CollaborationProposal {
    const attempts = proposal.retry.attempts + 1;
    return {
      ...proposal,
      state: "sync_failed",
      retry: {
        status: "scheduled",
        attempts,
        lastAttemptAt: timestamp,
        nextAttemptAt: new Date(Date.parse(timestamp) + retryDelayMs(attempts)).toISOString(),
        ...(proposal.retry.branch === undefined ? {} : { branch: proposal.retry.branch }),
        ...(proposal.retry.acceptedAt === undefined ? {} : { acceptedAt: proposal.retry.acceptedAt }),
        ...(proposal.retry.commits === undefined ? {} : { commits: proposal.retry.commits }),
        ...(proposal.retry.descriptionPending === undefined ? {} : { descriptionPending: proposal.retry.descriptionPending }),
        failureCode,
      },
      updatedAt: timestamp,
    };
  }

  private forgetRefreshState(projectId: string): void {
    this.reportedRefreshProblems.delete(projectId);
    this.conflictingProposals.delete(projectId);
  }

  private async recordRefreshProblem(projectId: string, problem: SyncProblem): Promise<void> {
    const reported = this.reportedRefreshProblems.get(projectId) ?? new Set<string>();
    if (reported.has(problem.code)) return;
    this.reportedRefreshProblems.set(projectId, reported.add(problem.code));
    await this.recordSyncProblem(projectId, problem, "refresh_github_memory");
  }

  private async recordSyncProblem(projectId: string, problem: SyncProblem, operation: string): Promise<void> {
    try {
      await this.diagnosticsLogStore.append({
        id: createId("diag"),
        projectId,
        severity: "error",
        code: problem.code,
        message: problem.message,
        operation,
        source: "adapter",
        createdAt: this.now(),
      });
    } catch {
      // Diagnostic-storage failure must not discard durable retry state or block retrieval of local memories.
    }
  }

  private async reject<C extends ConnectGitHubTeamErrorCode = GitHubTeamConfigurationErrorCode>(
    projectId: string,
    code: C,
    message: string,
    operation = "configure_github_team",
  ): Promise<{ kind: "rejected"; code: C; message: string }> {
    try {
      await this.diagnosticsLogStore.append({
        id: createId("diag"),
        projectId,
        severity: "error",
        code,
        message,
        operation,
        source: "adapter",
        createdAt: this.now(),
      });
    } catch {
      // A diagnostic-storage failure must not change a safe configuration outcome.
    }
    return { kind: "rejected", code, message };
  }
}

function validateConfigureInput(input: ConfigureGitHubTeamInput): string | undefined {
  if (!isSafeProjectId(input.projectId)) {
    return "The project ID is invalid for a local collaboration checkout.";
  }
  if (!isHost(input.repository.host) || !isRepositoryPart(input.repository.owner) || !isRepositoryPart(input.repository.name)) {
    return "The selected GitHub repository identity is invalid.";
  }
  return undefined;
}

function isSafeProjectId(projectId: string): boolean {
  return projectId.trim() === projectId && projectId.length > 0 && !/[\\/\0]/.test(projectId) && projectId !== "." && projectId !== "..";
}

function isHost(host: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$/.test(host) || /^[A-Za-z0-9]$/.test(host);
}

function isRepositoryPart(value: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/.test(value);
}

function repositoryAddress(repository: ConfigureGitHubTeamInput["repository"]): string {
  return `${repository.host}/${repository.owner}/${repository.name}`;
}

function repositoryUrl(repository: ConfigureGitHubTeamInput["repository"]): string {
  return `https://${repositoryAddress(repository)}`;
}

function sharedMemory(entry: MemoryEntry): SharedMemoryEntry {
  const { source: _source, ...memory } = entry;
  return memory;
}

const descriptionStart = (memoryId: string): string => `<!-- openmembrane:memory=${memoryId} -->`;
const descriptionEnd = "<!-- /openmembrane:memory -->";
const skippedRemovalsLabel = "Not removed, because it changed after the decision to replace it";

/** Each field once and in order, so that similar lines of reviewers after them are kept. */
const earlierDescription = new RegExp(`^\\n*(?:OpenMembrane memory proposal\\.\\n*)?${[
  "Memory ID", "Type", "Scope", "Sensitivity", "Change", skippedRemovalsLabel,
].map((field) => `(?:- ${field}: \`[^\`\\n]*\`(?:, \`[^\`\\n]*\`)*(?:\\n|$))?`).join("")}`);

/** Puts the new section of OpenMembrane in place of the previous one. Descriptions of earlier versions have no end marker. */
function updatedDescription(memoryId: string, current: string, section: string): string {
  const text = current.replace(/\r\n/g, "\n");
  const marker = descriptionStart(memoryId);
  const start = text.indexOf(marker);
  if (start === -1) return text.trim() === "" ? section : `${section}\n${text}`;
  const end = text.indexOf(descriptionEnd, start);
  const length = end === -1
    ? earlierDescription.exec(text.slice(start + marker.length))![0].length + marker.length
    : end + descriptionEnd.length - start;
  const rest = text.slice(start + length);
  return text.slice(0, start) + section + (end === -1 ? rest : rest.replace(/^\n/, ""));
}

function proposalDescription(
  memory: SharedMemoryEntry,
  change: "create" | "update" | "remove",
  skippedRemovals: readonly string[],
): string {
  return [
    descriptionStart(memory.id),
    "",
    "OpenMembrane memory proposal.",
    "",
    `- Memory ID: \`${memory.id}\``,
    `- Type: \`${memory.type}\``,
    `- Scope: \`${memory.scope}\``,
    `- Sensitivity: \`${memory.sensitivity}\``,
    `- Change: \`${change}\``,
    ...(skippedRemovals.length === 0 ? [] : [
      `- ${skippedRemovalsLabel}: ${skippedRemovals.map((id) => `\`${id}\``).join(", ")}`,
    ]),
    "",
    descriptionEnd,
    "",
  ].join("\n");
}

function parsePullRequestBody(stdout: string): string | undefined {
  try {
    const { body } = JSON.parse(stdout) as { body?: unknown };
    return typeof body === "string" ? body : undefined;
  } catch {
    return undefined;
  }
}

function parsePullRequestUrl(stdout: string): string | undefined {
  const url = stdout.trim();
  return /^https:\/\/[^\s/]+\/.+\/pull\/\d+$/.test(url) ? url : undefined;
}

function mergedReview(review: CollaborationReview, view: PullRequestRefreshView): CollaborationReview {
  return {
    ...review,
    ...(view.mergedAt === undefined ? {} : { mergedAt: view.mergedAt }),
    ...(view.mergeCommit === undefined ? {} : { mergedCommit: view.mergeCommit }),
  };
}

function parsePullRequests(result: CommandResult): GitHubPullRequestView[] | undefined {
  if (!succeeded(result)) return undefined;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.flatMap((value): GitHubPullRequestView[] => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
      const pullRequest = value as Record<string, unknown>;
      return typeof pullRequest.number === "number" &&
        typeof pullRequest.url === "string" &&
        typeof pullRequest.body === "string" &&
        /^https:\/\/[^\s/]+\/.+\/pull\/\d+$/.test(pullRequest.url)
        ? [{ number: String(pullRequest.number), url: pullRequest.url, body: pullRequest.body }]
        : [];
    });
  } catch {
    return undefined;
  }
}

interface TrackedConflict {
  attempts: number;
  nextAttemptAt: string;
  reportedCodes: readonly string[];
}

interface PullRequestRefreshView {
  state: "OPEN" | "CLOSED" | "MERGED";
  mergedAt?: string;
  mergeCommit?: string;
  closedAt?: string;
  reviewDecision?: "CHANGES_REQUESTED";
  conflicts?: boolean;
}

interface SnapshotImportResult {
  complete: boolean;
}

function incompleteSnapshot(): SnapshotImportResult {
  return { complete: false };
}

function parsePullRequestView(result: CommandResult): PullRequestRefreshView | undefined {
  if (!succeeded(result)) return undefined;
  try {
    const value: unknown = JSON.parse(result.stdout);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const pullRequest = value as Record<string, unknown>;
    if (pullRequest.state !== "OPEN" && pullRequest.state !== "CLOSED" && pullRequest.state !== "MERGED") return undefined;
    const mergeCommit = pullRequest.mergeCommit;
    if (!optionalString(pullRequest.mergedAt) ||
      !optionalString(pullRequest.closedAt) ||
      (mergeCommit !== null && !isOidObject(mergeCommit)) ||
      !optionalString(pullRequest.reviewDecision)) {
      return undefined;
    }
    return {
      state: pullRequest.state,
      ...(typeof pullRequest.mergedAt === "string" ? { mergedAt: pullRequest.mergedAt } : {}),
      ...(isOidObject(mergeCommit) ? { mergeCommit: mergeCommit.oid } : {}),
      ...(typeof pullRequest.closedAt === "string" ? { closedAt: pullRequest.closedAt } : {}),
      ...(pullRequest.reviewDecision === "CHANGES_REQUESTED" ? { reviewDecision: pullRequest.reviewDecision } : {}),
      ...(pullRequest.mergeable === "CONFLICTING" || pullRequest.mergeable === "MERGEABLE"
        ? { conflicts: pullRequest.mergeable === "CONFLICTING" } : {}),
    };
  } catch {
    return undefined;
  }
}

function parseLogin(result: CommandResult | undefined): string | undefined {
  const login = result !== undefined && succeeded(result) ? result.stdout.trim() : "";
  return login !== "null" && /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\[bot\])?$/.test(login) ? login : undefined;
}

function parseCommit(result: CommandResult): string | undefined {
  const commit = succeeded(result) ? result.stdout.trim() : "";
  return isCommit(commit) ? commit : undefined;
}

function isCommit(value: string | undefined): value is string {
  return value !== undefined && /^[0-9a-f]{7,64}$/i.test(value);
}

function parseChangedFiles(result: CommandResult): { manifestChanged: boolean; memoryPaths: Set<string> } | undefined {
  if (!succeeded(result)) return undefined;
  let manifestChanged = false;
  const memoryPaths = new Set<string>();
  for (const line of result.stdout.split("\n")) {
    const [, path] = line.split("\t", 2);
    if (path === ".openmembrane/manifest.json") {
      manifestChanged = true;
    } else if (path?.startsWith(".openmembrane/memories/") && path.endsWith(".json")) {
      memoryPaths.add(path);
    } else if (path !== undefined) {
      return undefined;
    }
  }
  return { manifestChanged, memoryPaths };
}

function memoryIdFromPath(path: string): string {
  return path.slice(".openmembrane/memories/".length, -".json".length);
}

function duplicateManifestIds(ids: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return duplicates;
}

function sameSharedMemory(current: MemoryEntry, remote: SharedMemoryEntry): boolean {
  const { source: _source, ...shared } = current;
  return JSON.stringify(shared) === JSON.stringify(remote);
}

/** A staged memory is not in use, so the reviewed default branch decides its content, also when reviewers edited the proposal. */
function isSupersededProposalStaging(current: MemoryEntry, proposal: CollaborationProposal | undefined): boolean {
  return current.status === "superseded" &&
    (proposal?.state === "proposed" || proposal?.state === "sync_failed") &&
    proposal.operation !== "remove";
}

function optionalString(value: unknown): boolean {
  return value === null || value === undefined || typeof value === "string";
}

function isOidObject(value: unknown): value is { oid: string } {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).oid === "string";
}

function pullRequestId(url: string): string {
  return url.slice(url.lastIndexOf("/") + 1);
}

// Proposal records outlive repository replacement; a stored pull request number is meaningful only in its own repository.
function reviewBelongsTo(review: CollaborationReview, repository: ConfigureGitHubTeamInput["repository"]): boolean {
  return /^\d+$/.test(review.id) && review.url.toLowerCase().startsWith(`${repositoryUrl(repository)}/pull/`.toLowerCase());
}

function withoutForeignReview(
  proposal: CollaborationProposal | undefined,
  repository: ConfigureGitHubTeamInput["repository"],
): CollaborationProposal | undefined {
  if (proposal?.review === undefined || reviewBelongsTo(proposal.review, repository)) return proposal;
  const { review: _foreign, branchCommits: _foreignCommits, ...rest } = proposal;
  return rest;
}

function withoutRemovals(proposal: CollaborationProposal, memoryIds: readonly string[]): CollaborationProposal {
  const { removalMemoryIds = [], removalHashes, skippedRemovalIds = [], ...rest } = proposal;
  const remaining = removalMemoryIds.filter((id) => !memoryIds.includes(id));
  const kept = { ...rest, skippedRemovalIds: [...skippedRemovalIds, ...memoryIds] };
  return remaining.length === 0 ? kept
    : { ...kept, removalMemoryIds: remaining, ...(removalHashes === undefined ? {} : { removalHashes }) };
}

/** Nothing to compare if the local copy could never have been shared, for example because of its content. */
function basedOn(memory: MemoryEntry): Pick<CollaborationProposal, "baseHashes"> {
  try {
    return { baseHashes: [sharedMemoryContentHash(sharedMemory(memory))] };
  } catch {
    return {};
  }
}

/** The user also knows the version in their own earlier proposal, which may have been merged in the meantime. */
function withKnownVersion(decision: ProposalDecision, existing: CollaborationProposal | undefined): ProposalDecision {
  if (decision.baseHashes === undefined || (existing?.state !== "proposed" && existing?.state !== "sync_failed")) return decision;
  return {
    ...decision,
    baseHashes: [...new Set([...decision.baseHashes, ...existing.baseHashes ?? [], sharedMemoryContentHash(existing.memory)])],
  };
}

/** Reads a file that anyone with access to the repository may have committed. Links and files over 1 MiB, Git's output limit here, are not read. */
async function readBranchFile(path: string): Promise<string | undefined> {
  const info = await lstat(path);
  return info.isFile() ? (await readBoundedFile(path, 1024 * 1024, info))?.toString("utf8") : undefined;
}

const proposalCommitSubject = (action: "update" | "propose", memoryId: string): string => `memory: ${action} ${memoryId}`;
const resolveCommitSubject = (memoryId: string): string => `memory: resolve conflict of ${memoryId}`;
const proposalCommitSubjects = (memoryId: string): string[] =>
  [proposalCommitSubject("update", memoryId), proposalCommitSubject("propose", memoryId)];

interface BranchContent {
  revision: string;
  /** Git object by memory ID. */
  files: ReadonlyMap<string, string>;
  /** Undefined if the manifest is unreadable. */
  listed: ReadonlySet<string> | undefined;
}

function listedMemories(manifest: string): Set<string> | undefined {
  try {
    const { memories } = JSON.parse(manifest) as { memories: { id: string }[] };
    return new Set(memories.map(({ id }) => id));
  } catch {
    return undefined;
  }
}

function fileContentHash(config: CollaborationProjectConfig, path: string, content: string | undefined): string | undefined {
  const valid = content === undefined ? undefined : validateMemoryFiles([{ path, content }], config.projectId).valid[0];
  return valid === undefined ? undefined : sharedMemoryContentHash(valid);
}

function proposalPullRequest(config: CollaborationProjectConfig, proposal: CollaborationProposal, branch: string, action: "update" | "propose") {
  return {
    repository: repositoryAddress(config.repository),
    base: config.repository.defaultBranch,
    head: branch,
    title: `memory: ${action} ${proposal.memory.id}`,
    body: proposalDescription(
      proposal.memory,
      proposal.operation === "remove" ? "remove" : action === "propose" ? "create" : "update",
      proposal.skippedRemovalIds ?? [],
    ),
  };
}

function onBranch(proposal: CollaborationProposal, branch: string): CollaborationProposal {
  return { ...proposal, retry: { ...proposal.retry, branch } };
}

function acceptedAt(proposal: CollaborationProposal, timestamp: string): CollaborationProposal {
  const { commits: _previousContent, descriptionPending: _previousDescription, ...retry } = proposal.retry;
  // A pull request whose creation was not confirmed can still have the previous content.
  const branchCommits = proposal.branchCommits ?? (proposal.review === undefined ? proposal.retry.commits : undefined);
  return { ...proposal, ...(branchCommits === undefined ? {} : { branchCommits }), retry: { ...retry, acceptedAt: timestamp } };
}

const clockToleranceMs = 5 * 60_000;

function acceptedAfter(proposal: CollaborationProposal, closedAt: string | undefined): boolean {
  if (closedAt === undefined || proposal.retry.acceptedAt === undefined) return false;
  // One time is from this machine, the other from GitHub. Without a clear order the closure counts as the later decision.
  return Date.parse(proposal.retry.acceptedAt) >= Date.parse(closedAt) + clockToleranceMs;
}

function proposalBranch(memoryId: string, timestamp: string, replacement: boolean): string {
  if (!replacement) return `openmembrane/memory/${memoryId}`;
  // Git cannot store a branch below an existing branch, so this must not be nested under the first proposal's branch.
  return `openmembrane/memory-update/${memoryId}/${timestamp.replace(/[:.]/g, "-")}`;
}

function retryDelayMs(attempts: number): number {
  return Math.min(retryBaseDelayMs * 2 ** (attempts - 1), retryMaxDelayMs);
}

function collaborationCheckoutPath(storageDir: string, projectId: string): string {
  return join(storageDir, "collaboration", "repos", projectId);
}

function sameRepository(left: ConfigureGitHubTeamInput["repository"], right: ConfigureGitHubTeamInput["repository"]): boolean {
  return left.host.toLowerCase() === right.host.toLowerCase() &&
    left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.name.toLowerCase() === right.name.toLowerCase();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function succeeded(result: CommandResult): boolean {
  return result.exitCode === 0;
}

const repositoryNotPrivate: SyncProblem = {
  code: "GITHUB_REPOSITORY_NOT_PRIVATE",
  message: "The shared repository is no longer private, so synchronization stopped and existing memories stay in use. " +
    "Make the repository private again and review its memories before you rely on them.",
};

/** An empty repository has no default branch yet, which is not a change. */
function defaultBranchProblem(view: GitHubRepositoryView, repository: CollaborationProjectConfig["repository"]): SyncProblem | undefined {
  if (view.defaultBranchRef === null || view.defaultBranchRef.name === repository.defaultBranch) return undefined;
  return {
    code: "GITHUB_DEFAULT_BRANCH_CHANGED",
    message: "The default branch of the shared repository changed, so synchronization stopped and existing memories stay in use. " +
      "Update the OpenMembrane metadata on the new default branch if needed, then reconnect GitHub Team.",
  };
}

function parseRepositoryView(result: CommandResult, expectedNameWithOwner: string): GitHubRepositoryView | undefined {
  if (!succeeded(result)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const view = parsed as Record<string, unknown>;
    const defaultBranch = view.defaultBranchRef;
    if (view.nameWithOwner !== expectedNameWithOwner ||
      typeof view.isPrivate !== "boolean" ||
      typeof view.url !== "string" ||
      (defaultBranch !== null &&
        (typeof defaultBranch !== "object" || Array.isArray(defaultBranch)))) {
      return undefined;
    }
    if (defaultBranch === null) {
      return { nameWithOwner: view.nameWithOwner, isPrivate: view.isPrivate, defaultBranchRef: null, url: view.url };
    }
    const name = (defaultBranch as Record<string, unknown>).name;
    if (typeof name !== "string" || name.trim() === "") {
      return undefined;
    }
    return {
      nameWithOwner: view.nameWithOwner,
      isPrivate: view.isPrivate,
      defaultBranchRef: { name },
      url: view.url,
    };
  } catch {
    return undefined;
  }
}
