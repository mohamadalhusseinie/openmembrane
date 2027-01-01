import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenMembraneError } from "@openmembrane/core";
import type { CollaborationProposal, CollaborationStore, DiagnosticEvent, DiagnosticsLogStore } from "@openmembrane/core";
import type { CollaborationProjectConfig, MemoryEntry } from "@openmembrane/core";
import { JsonCollaborationStore, JsonMemoryStore } from "@openmembrane/storage";
import { GitHubCli, type CommandRunner } from "../../packages/service/src/collaboration/GitHubCli";
import { GitHubTeamService, maxSharedMemories, sharedFilesTimeoutMs } from "../../packages/service/src/collaboration/GitHubTeamService";
import { entry } from "./helpers";

const tempDirs: string[] = [];
const configuredAt = "2026-09-12T12:00:00.000Z";
const mergeCommit = "c0ffee1";

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Command {
  executable: string;
  args: readonly string[];
  input?: string;
  cwd?: string;
  timeoutMs?: number;
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

class ExpectedCommandRunner {
  readonly commands: Command[] = [];
  private readonly responses = new Map<string, CommandResult[]>();

  respond(executable: string, args: readonly string[], result: CommandResult): void {
    this.responses.set(commandKey(executable, args), [result]);
  }

  respondSequence(executable: string, args: readonly string[], results: CommandResult[]): void {
    this.responses.set(commandKey(executable, args), [...results]);
  }

  async run(command: Command): Promise<CommandResult> {
    this.commands.push(command);
    const results = this.responses.get(commandKey(command.executable, [...command.args, ...(command.input === undefined ? [] : [command.input])]));
    const result = results?.shift();
    if (result === undefined) {
      if (command.executable === "gh" && command.args[0] === "pr" && command.args[1] === "view") {
        return pullRequestView({ state: "OPEN" });
      }
      if (command.executable === "gh" && command.args[0] === "repo") return repositoryView({ isPrivate: true });
      if (command.executable === "git" && command.args[2] === "fetch" && command.args[4] === "refs/heads/main:refs/remotes/origin/main") {
        return success();
      }
      if (command.executable === "git" && command.args[2] === "show" &&
        (command.args[3]?.endsWith(":.openmembrane/manifest.json") || command.args[3]?.endsWith(":.openmembrane/project.json"))) {
        return { exitCode: 1, stdout: "", stderr: "path does not exist" };
      }
      // By default, an open proposal already contains the default branch, has no changes by reviewers, and nothing is left to clean up.
      if (command.executable === "git" && ["clean", "read-tree", "update-ref", "merge-base", "log"].includes(command.args[2] ?? "")) return success();
      throw new Error(`Unexpected command: ${command.executable} ${command.args.join(" ")}`);
    }
    return result;
  }
}

class InitialPublishThenUpdateRunner implements CommandRunner {
  readonly commands: Command[] = [];
  private initialBranchPushed = false;
  private proposalBranchFetched = false;

  constructor(private readonly checkoutPath: string) {}

  async run(command: Command): Promise<CommandResult> {
    this.commands.push(command);
    const proposalBranch = "openmembrane/memory/mem_1";

    if (command.executable === "gh" && command.args[0] === "repo") return repositoryView({ isPrivate: true });
    if (command.executable === "git" && command.args[2] === "fetch" && command.args[4] === "refs/heads/main:refs/remotes/origin/main") return success();
    if (command.executable === "gh" && command.args[0] === "pr" && command.args[1] === "list") {
      return noOpenPullRequest();
    }
    if (command.executable === "gh" && command.args[0] === "pr" && command.args[1] === "view") return pullRequestView({ state: "OPEN" });
    if (command.executable === "git" && command.args[2] === "show") return { exitCode: 1, stdout: "", stderr: "not found" };
    if (command.executable === "git" && command.args.join("\u0000") === ["-C", this.checkoutPath, "checkout", "--force", "-B", proposalBranch, "origin/main"].join("\u0000")) {
      return success();
    }
    if (command.executable === "git" && command.args.join("\u0000") === ["-C", this.checkoutPath, "fetch", "origin", `+refs/heads/${proposalBranch}:refs/remotes/origin/${proposalBranch}`].join("\u0000")) {
      this.proposalBranchFetched = true;
      return success();
    }
    if (command.executable === "git" && command.args.join("\u0000") === ["-C", this.checkoutPath, "checkout", "--force", "-B", proposalBranch, `origin/${proposalBranch}`].join("\u0000")) {
      return this.proposalBranchFetched ? success() : { exitCode: 1, stdout: "", stderr: "missing origin proposal branch" };
    }
    if (command.executable === "git" && ["add", "clean", "read-tree", "merge-base", "log"].includes(command.args[2] ?? "")) return success();
    if (command.executable === "git" && command.args[2] === "commit") return success();
    if (command.executable === "git" && command.args[2] === "rev-parse") return proposalCommit();
    if (command.executable === "git" && command.args[2] === "push") {
      this.initialBranchPushed = true;
      return success();
    }
    if (command.executable === "gh" && command.args[0] === "pr" && command.args[1] === "create") {
      return this.initialBranchPushed
        ? { exitCode: 0, stdout: "https://github.example.test/team/project-memory/pull/42\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "proposal branch was not pushed" };
    }
    if (command.executable === "gh" && command.args[0] === "pr" && command.args[1] === "edit") return success();
    throw new Error(`Unexpected command: ${command.executable} ${command.args.join(" ")}`);
  }
}

function proposalCommit(): CommandResult {
  return { exitCode: 0, stdout: "c0ffee2\n", stderr: "" };
}

class PublicationRunner implements CommandRunner {
  readonly commands: Command[] = [];
  readonly committedManifests: Array<{ branch: string; manifest: string; memoryFiles: string[] }> = [];
  private currentBranch = "";
  private readonly defaultMemories: readonly CollaborationProposal["memory"][];
  private readonly metadataExists: boolean;

  constructor(
    private readonly checkoutPath: string,
    memories: readonly CollaborationProposal["memory"][] = [],
    metadataExists = true,
  ) {
    this.defaultMemories = memories;
    this.metadataExists = metadataExists;
  }

  async run(command: Command): Promise<CommandResult> {
    this.commands.push(command);
    if (command.executable === "gh" && command.args[0] === "repo") return repositoryView({ isPrivate: true });
    if (command.executable === "git" && command.args[2] === "fetch" && command.args[4] === "refs/heads/main:refs/remotes/origin/main") return success();
    if (command.executable === "gh" && command.args[0] === "pr" && command.args[1] === "list") return noOpenPullRequest();
    if (command.executable === "gh" && command.args[0] === "pr" && command.args[1] === "create") {
      return { exitCode: 0, stdout: `https://github.example.test/team/project-memory/pull/${this.commands.filter((item) => item.executable === "gh" && item.args[1] === "create").length}\n`, stderr: "" };
    }
    if (command.executable === "git" && command.args[2] === "show") {
      const path = command.args[3]?.slice("origin/main:".length);
      if (path === ".openmembrane/project.json") {
        return this.metadataExists
          ? { exitCode: 0, stdout: `${JSON.stringify({ schemaVersion: 1, projectId: "project-a", defaultBranch: "main" })}\n`, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "not found" };
      }
      if (path === ".openmembrane/manifest.json") {
        return {
          exitCode: 0,
          stdout: manifest(this.defaultMemories.map((memory) => {
            const file = remoteFile(memory);
            return { id: memory.id, contentHash: file.contentHash };
          })),
          stderr: "",
        };
      }
      const memory = this.defaultMemories.find((item) => `.openmembrane/memories/${item.id}.json` === path);
      return memory === undefined
        ? { exitCode: 1, stdout: "", stderr: "not found" }
        : { exitCode: 0, stdout: remoteFile(memory).content, stderr: "" };
    }
    if (command.executable === "git" && command.args[2] === "checkout") {
      this.currentBranch = command.args[command.args.length - 2] ?? "";
      return success();
    }
    if (command.executable === "git" && command.args[2] === "rev-parse") return proposalCommit();
    if (command.executable === "git" && command.args[2] === "commit") {
      try {
        this.committedManifests.push({
          branch: this.currentBranch,
          manifest: await readFile(join(this.checkoutPath, ".openmembrane", "manifest.json"), "utf8"),
          memoryFiles: await readdir(join(this.checkoutPath, ".openmembrane", "memories")),
        });
      } catch (error) {
        if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    return success();
  }
}

class BootstrapPublicationRunner extends PublicationRunner {
  private bootstrapped = false;

  override async run(command: Command): Promise<CommandResult> {
    if (command.executable === "gh" && command.args[0] === "--version") return success();
    if (command.executable === "gh" && command.args[0] === "auth") return success();
    if (command.executable === "gh" && command.args[0] === "repo") return repositoryView({ isPrivate: true, defaultBranch: null });
    if (command.executable === "git" && command.args[2] === "ls-remote") {
      return { exitCode: 0, stdout: this.bootstrapped ? "abcdef0\trefs/heads/main\n" : "", stderr: "" };
    }
    if (command.executable === "git" && command.args[2] === "fetch" && !this.bootstrapped) {
      return { exitCode: 1, stdout: "", stderr: "default branch does not exist" };
    }
    if (command.executable === "git" && command.args[2] === "show" && !this.bootstrapped) return { exitCode: 1, stdout: "", stderr: "not found" };
    if (command.executable === "git" && command.args[2] === "push" && command.args[4] === "HEAD:refs/heads/main") this.bootstrapped = true;
    return super.run(command);
  }
}

class QueuedPublicationRunner extends PublicationRunner {
  private releaseFirstCheckout: (() => void) | undefined;
  private firstCheckoutStarted: (() => void) | undefined;
  readonly firstCheckout = new Promise<void>((resolve) => { this.firstCheckoutStarted = resolve; });
  readonly release = new Promise<void>((resolve) => { this.releaseFirstCheckout = resolve; });
  private checkoutCount = 0;

  override async run(command: Command): Promise<CommandResult> {
    if (command.executable === "git" && command.args[2] === "checkout") {
      this.checkoutCount += 1;
      if (this.checkoutCount === 1) {
        this.firstCheckoutStarted?.();
        await this.release;
      }
    }
    return super.run(command);
  }

  releaseCheckout(): void {
    this.releaseFirstCheckout?.();
  }
}

class InMemoryDiagnosticsLogStore implements DiagnosticsLogStore {
  readonly events: DiagnosticEvent[] = [];

  async append(event: DiagnosticEvent): Promise<void> {
    this.events.push(event);
  }

  async list(projectId: string): Promise<DiagnosticEvent[]> {
    return this.events.filter((event) => event.projectId === projectId);
  }
}

class FailOnceProposalStore implements CollaborationStore {
  private failuresRemaining: number;

  constructor(private readonly store: CollaborationStore, failures = 1) {
    this.failuresRemaining = failures;
  }

  getProjectConfig(projectId: string) { return this.store.getProjectConfig(projectId); }
  saveProjectConfig(config: CollaborationProjectConfig) { return this.store.saveProjectConfig(config); }
  getProposal(projectId: string, memoryId: string) { return this.store.getProposal(projectId, memoryId); }
  listProposals(projectId: string) { return this.store.listProposals(projectId); }
  async saveProposal(proposal: CollaborationProposal): Promise<CollaborationProposal> {
    if (this.failuresRemaining > 0 && proposal.state === "proposed" && proposal.review !== undefined) {
      this.failuresRemaining -= 1;
      throw new Error("simulated local persistence failure");
    }
    return this.store.saveProposal(proposal);
  }
  listEvents(projectId: string) { return this.store.listEvents(projectId); }
  appendEvent(event: import("@openmembrane/core").CollaborationEvent) { return this.store.appendEvent(event); }
  getCheckpoint(projectId: string) { return this.store.getCheckpoint(projectId); }
  saveCheckpoint(checkpoint: import("@openmembrane/core").CollaborationCheckpoint) {
    return this.store.saveCheckpoint(checkpoint);
  }
  deleteCheckpoint(projectId: string) { return this.store.deleteCheckpoint(projectId); }
}

function commandKey(executable: string, args: readonly string[]): string {
  return `${executable}\u0000${args.join("\u0000")}`;
}

function success(): CommandResult {
  return { exitCode: 0, stdout: "", stderr: "" };
}

function repositoryView(input: { isPrivate: boolean; defaultBranch?: string | null }): CommandResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      nameWithOwner: "team/project-memory",
      isPrivate: input.isPrivate,
      defaultBranchRef: input.defaultBranch === null ? null : { name: input.defaultBranch ?? "main" },
      url: "https://github.example.test/team/project-memory",
    }),
    stderr: "",
  };
}

async function createStorageDir(): Promise<string> {
  const storageDir = await mkdtemp(join(tmpdir(), "openmembrane-github-team-service-test-"));
  tempDirs.push(storageDir);
  return storageDir;
}

function createService(
  storageDir: string,
  runner: CommandRunner,
  diagnostics = new InMemoryDiagnosticsLogStore(),
  now: () => string = () => configuredAt,
) {
  const collaborationStore = new JsonCollaborationStore(storageDir);
  const memoryStore = new JsonMemoryStore(storageDir);
  const refreshInferredRelationships = vi.fn(async () => []);
  return {
    diagnostics,
    collaborationStore,
    memoryStore,
    refreshInferredRelationships,
    service: new GitHubTeamService({
      collaborationStore,
      memoryStore,
      diagnosticsLogStore: diagnostics,
      github: new GitHubCli(runner),
      storageDir,
      refreshInferredRelationships,
      now,
    }),
  };
}

function configureInput() {
  return {
    projectId: "project-a",
    repository: {
      host: "github.example.test",
      owner: "team",
      name: "project-memory",
    },
  };
}

function addGitHubChecks(runner: ExpectedCommandRunner, view: CommandResult): void {
  runner.respond("gh", ["--version"], { exitCode: 0, stdout: "gh version 2.0.0", stderr: "" });
  runner.respond("gh", ["auth", "status", "--hostname", "github.example.test"], success());
  runner.respond(
    "gh",
    ["repo", "view", "github.example.test/team/project-memory", "--json", "nameWithOwner,isPrivate,defaultBranchRef,url"],
    view,
  );
}

function addCheckoutCommands(runner: ExpectedCommandRunner, storageDir: string, files: string, projectFile?: string): void {
  const checkoutPath = join(storageDir, "collaboration", "repos", "project-a");
  runner.respond(
    "git",
    ["clone", "--origin", "origin", "--no-recurse-submodules", "https://github.example.test/team/project-memory", checkoutPath],
    success(),
  );
  runner.respond(
    "git",
    ["-C", checkoutPath, "ls-remote", "--refs", "origin"],
    { exitCode: 0, stdout: files, stderr: "" },
  );
  runner.respond(
    "git",
    ["-C", checkoutPath, "show", "origin/main:.openmembrane/project.json"],
    projectFile === undefined ? { exitCode: 1, stdout: "", stderr: "path does not exist" } : { exitCode: 0, stdout: projectFile, stderr: "" },
  );
}

function githubProjectConfig(storageDir: string): CollaborationProjectConfig {
  return {
    projectId: "project-a",
    mode: "github_team",
    repository: {
      host: "github.example.test",
      owner: "team",
      name: "project-memory",
      defaultBranch: "main",
    },
    checkoutPath: join(storageDir, "collaboration", "repos", "project-a"),
    createdAt: configuredAt,
    updatedAt: configuredAt,
  };
}

function acceptedMemory(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return entry({
    id: "mem_1",
    projectId: "project-a",
    type: "coding_rule",
    content: "Use standalone components.",
    scope: "frontend",
    confidence: "high",
    sensitivity: "internal",
    reason: "The frontend architecture uses standalone components.",
    tags: ["frontend"],
    status: "active",
    createdAt: configuredAt,
    updatedAt: configuredAt,
    approvedAt: configuredAt,
    ...overrides,
  });
}

function existingOpenProposal(): CollaborationProposal {
  return {
    projectId: "project-a",
    memory: {
      id: "mem_1",
      projectId: "project-a",
      type: "coding_rule",
      content: "Use an old frontend pattern.",
      scope: "frontend",
      confidence: "high",
      sensitivity: "internal",
      reason: "Original proposal.",
      tags: ["frontend"],
      status: "active",
      createdAt: configuredAt,
      updatedAt: configuredAt,
    },
    state: "proposed",
    review: {
      provider: "github",
      id: "42",
      url: "https://github.example.test/team/project-memory/pull/42",
      branch: "openmembrane/memory/mem_1",
    },
    retry: { status: "not_scheduled", attempts: 0 },
    createdAt: configuredAt,
    updatedAt: configuredAt,
  };
}

function proposalBody(change: "create" | "update"): string {
  return [
    "<!-- openmembrane:memory=mem_1 -->",
    "",
    "OpenMembrane memory proposal.",
    "",
    "- Memory ID: `mem_1`",
    "- Type: `coding_rule`",
    "- Scope: `frontend`",
    "- Sensitivity: `internal`",
    `- Change: \`${change}\``,
    "",
    "<!-- /openmembrane:memory -->",
    "",
  ].join("\n");
}

function addPublicationCommands(
  runner: ExpectedCommandRunner,
  storageDir: string,
  input: { commitMessage: string; pr?: "create" | "update"; startPoint?: string },
): void {
  const checkoutPath = githubProjectConfig(storageDir).checkoutPath;
  const branch = "openmembrane/memory/mem_1";
  if (input.startPoint === `origin/${branch}`) {
    runner.respond("git", ["-C", checkoutPath, "fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], success());
  }
  runner.respond("git", ["-C", checkoutPath, "checkout", "--force", "-B", branch, input.startPoint ?? "origin/main"], success());
  runner.respond("git", ["-C", checkoutPath, "add", "--force", "--", ".openmembrane"], success());
  runner.respond("git", ["-C", checkoutPath, "commit", "--allow-empty", "-m", input.commitMessage], success());
  runner.respond("git", ["-C", checkoutPath, "rev-parse", "HEAD"], proposalCommit());
  runner.respond("git", ["-C", checkoutPath, "push", "origin", `HEAD:refs/heads/${branch}`], success());
  if (input.pr === "create") {
    runner.respond(
      "gh",
      [
        "pr", "create", "--repo", "github.example.test/team/project-memory", "--base", "main", "--head", branch,
        "--title", "memory: propose mem_1", "--body", proposalBody("create"),
      ],
      { exitCode: 0, stdout: "https://github.example.test/team/project-memory/pull/42\n", stderr: "" },
    );
  }
  if (input.pr === "update") {
    runner.respond(
      "gh",
      [
        "pr", "edit", "42", "--repo", "github.example.test/team/project-memory", "--base", "main",
        "--title", "memory: update mem_1", "--body-file", "-", proposalBody("update"),
      ],
      success(),
    );
  }
}

function openPullRequest(number = 42): CommandResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify([{
      number,
      url: `https://github.example.test/team/project-memory/pull/${number}`,
      body: proposalBody("create"),
    }]),
    stderr: "",
  };
}

function noOpenPullRequest(): CommandResult {
  return { exitCode: 0, stdout: "[]", stderr: "" };
}

function addPullRequestDiscovery(runner: ExpectedCommandRunner, results: CommandResult[]): void {
  runner.respondSequence(
    "gh",
    [
      "pr", "list", "--repo", "github.example.test/team/project-memory", "--head", "openmembrane/memory/mem_1",
      "--state", "open", "--json", "number,url,body",
    ],
    results,
  );
}

describe("GitHubTeamService.configure", () => {
  it("returns a safe unavailable result and diagnostic when gh is not installed", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    runner.respond("gh", ["--version"], {
      exitCode: -1,
      stdout: "",
      stderr: "could not run gh with token=super-secret",
      errorCode: "ENOENT",
    });
    const { service, diagnostics } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toEqual({
      kind: "rejected",
      code: "GITHUB_CLI_UNAVAILABLE",
      message: "GitHub CLI is unavailable. Install GitHub CLI and try again.",
    });
    expect(diagnostics.events).toMatchObject([
      { code: "GITHUB_CLI_UNAVAILABLE", message: "GitHub CLI is unavailable. Install GitHub CLI and try again." },
    ]);
    expect(JSON.stringify(diagnostics.events)).not.toContain("super-secret");
  });

  it("returns a safe authentication result and diagnostic when gh has no authenticated account", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    runner.respond("gh", ["--version"], success());
    runner.respond("gh", ["auth", "status", "--hostname", "github.example.test"], {
      exitCode: 1,
      stdout: "",
      stderr: "not logged in as token=super-secret",
    });
    const { service, diagnostics } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toEqual({
      kind: "rejected",
      code: "GITHUB_AUTH_REQUIRED",
      message: "GitHub CLI is not authenticated for the selected host.",
    });
    expect(diagnostics.events).toMatchObject([{ code: "GITHUB_AUTH_REQUIRED" }]);
    expect(JSON.stringify(diagnostics.events)).not.toContain("super-secret");
  });

  it("rejects a repository that the authenticated user cannot access", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addGitHubChecks(runner, { exitCode: 1, stdout: "", stderr: "HTTP 404" });
    const { service, diagnostics } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toEqual({
      kind: "rejected",
      code: "GITHUB_REPOSITORY_UNAVAILABLE",
      message: "The selected GitHub repository is unavailable or cannot be accessed.",
    });
    expect(diagnostics.events).toMatchObject([{ code: "GITHUB_REPOSITORY_UNAVAILABLE" }]);
  });

  it("rejects public repositories before creating a local checkout", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addGitHubChecks(runner, repositoryView({ isPrivate: false }));
    const { service, diagnostics } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toEqual({
      kind: "rejected",
      code: "GITHUB_REPOSITORY_NOT_PRIVATE",
      message: "The selected repository must be private.",
    });
    expect(diagnostics.events).toMatchObject([{ code: "GITHUB_REPOSITORY_NOT_PRIVATE" }]);
  });

  it("rejects a non-empty repository without matching OpenMembrane metadata", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addGitHubChecks(runner, repositoryView({ isPrivate: true }));
    addCheckoutCommands(runner, storageDir, "abc123\trefs/heads/main\n");
    const { service, diagnostics } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toEqual({
      kind: "rejected",
      code: "GITHUB_REPOSITORY_NOT_INITIALIZED",
      message: "The selected repository is not empty or initialized for this OpenMembrane project.",
    });
    expect(diagnostics.events).toMatchObject([{ code: "GITHUB_REPOSITORY_NOT_INITIALIZED" }]);
  });

  it("configures an empty private repository using host-qualified gh commands and credential-free metadata", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addGitHubChecks(runner, repositoryView({ isPrivate: true }));
    addCheckoutCommands(runner, storageDir, "");
    const { service, diagnostics } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toEqual({
      kind: "configured",
      config: {
        projectId: "project-a",
        mode: "github_team",
        repository: {
          host: "github.example.test",
          owner: "team",
          name: "project-memory",
          defaultBranch: "main",
        },
        checkoutPath: join(storageDir, "collaboration", "repos", "project-a"),
        repositoryInitialized: false,
        createdAt: configuredAt,
        updatedAt: configuredAt,
      },
    });
    expect(diagnostics.events).toEqual([]);
    await expect(readFile(join(storageDir, "collaboration", "projects", "project-a.json"), "utf8"))
      .resolves.not.toContain("token");
  });

  it("uses main as the initial branch for an empty private repository without a default branch", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addGitHubChecks(runner, repositoryView({ isPrivate: true, defaultBranch: null }));
    const checkoutPath = join(storageDir, "collaboration", "repos", "project-a");
    runner.respond(
      "git",
      ["clone", "--origin", "origin", "--no-recurse-submodules", "https://github.example.test/team/project-memory", checkoutPath],
      success(),
    );
    runner.respond("git", ["-C", checkoutPath, "ls-remote", "--refs", "origin"], success());
    const { service } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toMatchObject({
      kind: "configured",
      config: { repository: { defaultBranch: "main" } },
    });
  });

  it("rejects a tag-only repository without a default branch as non-empty", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addGitHubChecks(runner, repositoryView({ isPrivate: true, defaultBranch: null }));
    const checkoutPath = join(storageDir, "collaboration", "repos", "project-a");
    runner.respond(
      "git",
      ["clone", "--origin", "origin", "--no-recurse-submodules", "https://github.example.test/team/project-memory", checkoutPath],
      success(),
    );
    runner.respond(
      "git",
      ["-C", checkoutPath, "ls-remote", "--refs", "origin"],
      { exitCode: 0, stdout: "abc123\trefs/tags/v1.0.0\n", stderr: "" },
    );
    runner.respond(
      "git",
      ["-C", checkoutPath, "show", "origin/main:.openmembrane/project.json"],
      { exitCode: 1, stdout: "", stderr: "path does not exist" },
    );
    const { service, diagnostics } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toEqual({
      kind: "rejected",
      code: "GITHUB_REPOSITORY_NOT_INITIALIZED",
      message: "The selected repository is not empty or initialized for this OpenMembrane project.",
    });
    expect(diagnostics.events).toMatchObject([{ code: "GITHUB_REPOSITORY_NOT_INITIALIZED" }]);
  });

  it("configures a private repository initialized for the selected project", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addGitHubChecks(runner, repositoryView({ isPrivate: true }));
    addCheckoutCommands(
      runner,
      storageDir,
      "abc123\trefs/heads/main\n",
      `${JSON.stringify({ schemaVersion: 1, projectId: "project-a", defaultBranch: "main" })}\n`,
    );
    const { service, diagnostics } = createService(storageDir, runner);

    const result = await service.configure(configureInput());

    expect(result).toMatchObject({
      kind: "configured",
      config: { repository: { host: "github.example.test", owner: "team", name: "project-memory", defaultBranch: "main" } },
    });
    expect(diagnostics.events).toEqual([]);
  });

  it("reuses a matching checkout when configuration is retried after checkout setup fails", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    runner.respondSequence("gh", ["--version"], [success(), success()]);
    runner.respondSequence("gh", ["auth", "status", "--hostname", "github.example.test"], [success(), success()]);
    runner.respondSequence(
      "gh",
      ["repo", "view", "github.example.test/team/project-memory", "--json", "nameWithOwner,isPrivate,defaultBranchRef,url"],
      [repositoryView({ isPrivate: true }), repositoryView({ isPrivate: true })],
    );
    const checkoutPath = join(storageDir, "collaboration", "repos", "project-a");
    runner.respond(
      "git",
      ["clone", "--origin", "origin", "--no-recurse-submodules", "https://github.example.test/team/project-memory", checkoutPath],
      success(),
    );
    runner.respondSequence(
      "git",
      ["-C", checkoutPath, "ls-remote", "--refs", "origin"],
      [
        { exitCode: 1, stdout: "", stderr: "temporary remote failure" },
        { exitCode: 0, stdout: "", stderr: "" },
      ],
    );
    runner.respond(
      "git",
      ["-C", checkoutPath, "remote", "get-url", "origin"],
      { exitCode: 0, stdout: "https://github.example.test/team/project-memory\n", stderr: "" },
    );
    const { service } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toMatchObject({
      kind: "rejected",
      code: "GITHUB_CHECKOUT_FAILED",
    });
    await mkdir(checkoutPath, { recursive: true });

    await expect(service.configure(configureInput())).resolves.toMatchObject({ kind: "configured" });
    expect(runner.commands.filter((command) => command.executable === "git" && command.args[0] === "clone")).toHaveLength(1);
  });
});

describe("GitHubTeamService untrusted local state", () => {
  async function setup() {
    const root = await mkdtemp(join(tmpdir(), "openmembrane-untrusted-"));
    tempDirs.push(root);
    const storageDir = join(root, "store");
    const outside = join(root, "outside");
    await mkdir(outside);
    return { storageDir, outside, config: githubProjectConfig(storageDir) };
  }

  it("ignores a stored checkout path outside local storage", async () => {
    const { storageDir, outside, config } = await setup();
    const runner: CommandRunner & { commands: Command[] } = {
      commands: [],
      async run(command) { this.commands.push(command); return { exitCode: 1, stdout: "", stderr: "" }; },
    };
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig({ ...config, checkoutPath: outside });
    await service.refreshBeforeRetrieval("project-a");
    expect(runner.commands.filter((command) => command.executable === "git").map((command) => command.args[1]))
      .toEqual([config.checkoutPath]);
  });

  it("reports an untrusted checkout once and keeps local retrieval working", async () => {
    const { storageDir, config } = await setup();
    const { service, collaborationStore, diagnostics } = createService(storageDir, {
      run: async () => ({ exitCode: -1, stdout: "", stderr: "", errorCode: "UNTRUSTED_CHECKOUT" }),
    });
    await collaborationStore.saveProjectConfig(config);
    await service.refreshBeforeRetrieval("project-a");
    await service.refreshBeforeRetrieval("project-a");
    expect(diagnostics.events.map((event) => event.code)).toEqual(["GITHUB_CHECKOUT_UNTRUSTED"]);
  });

  it("does not pass a stored checkpoint that is not a commit to Git", async () => {
    const { storageDir, config } = await setup();
    const commands: Command[] = [];
    const { service, collaborationStore } = createService(storageDir, {
      async run(command) {
        commands.push(command);
        if (command.args[2] === "fetch") return success();
        if (command.args[2] === "rev-parse") return { exitCode: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    });
    await collaborationStore.saveProjectConfig(config);
    await collaborationStore.saveCheckpoint({ projectId: "project-a", defaultBranchCommit: "--output=stolen", syncedAt: configuredAt });
    await service.refreshBeforeRetrieval("project-a");
    expect(commands.some((command) => command.args[2] === "show")).toBe(true);
    expect(commands.some((command) => command.args.includes("--output=stolen"))).toBe(false);
  });

  it("does not write through a linked memories directory", async () => {
    const { storageDir, outside, config } = await setup();
    await mkdir(join(config.checkoutPath, ".openmembrane"), { recursive: true });
    await symlink(outside, join(config.checkoutPath, ".openmembrane", "memories"), "junction");
    const { service, collaborationStore } = createService(storageDir, new PublicationRunner(config.checkoutPath));
    await collaborationStore.saveProjectConfig(config);
    expect(await service.publishAcceptedMemory(acceptedMemory())).toMatchObject({ kind: "retry_scheduled" });
    expect(await readdir(outside)).toEqual([]);
  });

  it("replaces a linked memory file instead of its target", async (context) => {
    const { storageDir, outside, config } = await setup();
    const target = join(outside, "target.txt");
    await writeFile(target, "unchanged");
    const memories = join(config.checkoutPath, ".openmembrane", "memories");
    await mkdir(memories, { recursive: true });
    try {
      await symlink(target, join(memories, "mem_1.json"), "file");
    } catch {
      context.skip(); // Creating file symlinks needs extra rights on Windows.
    }
    const { service, collaborationStore } = createService(storageDir, new PublicationRunner(config.checkoutPath));
    await collaborationStore.saveProjectConfig(config);
    expect(await service.publishAcceptedMemory(acceptedMemory())).toMatchObject({ kind: "published" });
    expect(await readFile(target, "utf8")).toBe("unchanged");
  });
});

describe("GitHubTeamService proposal publication", () => {
  it("builds a later proposal manifest from the validated merged default-branch snapshot", async () => {
    const storageDir = await createStorageDir();
    const first = sharedMemory();
    const runner = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath, [first]);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    const result = await service.publishAcceptedMemory(acceptedMemory({ id: "mem_2", content: "Use standalone route components." }));
    expect(result, JSON.stringify(runner.commands)).toMatchObject({
      kind: "published",
      proposal: { memory: { id: "mem_2" } },
    });

    expect(JSON.parse(runner.committedManifests[0]?.manifest ?? "{}")).toMatchObject({
      memories: [
        { id: "mem_1" },
        { id: "mem_2" },
      ],
    });
  });

  it("bootstraps an empty repository before fetching its default branch and validates it on later configuration", async () => {
    const storageDir = await createStorageDir();
    const runner = new BootstrapPublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    const { service } = createService(storageDir, runner);

    await expect(service.configure(configureInput())).resolves.toMatchObject({ kind: "configured" });
    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "published" });
    await expect(service.configure(configureInput())).resolves.toMatchObject({
      kind: "configured",
      config: { repositoryInitialized: true },
    });

    const project = JSON.parse(await readFile(join(githubProjectConfig(storageDir).checkoutPath, ".openmembrane", "project.json"), "utf8"));
    expect(project).toEqual({ schemaVersion: 1, projectId: "project-a", defaultBranch: "main" });
    const commands = runner.commands.map((command) => command.args.join(" "));
    const bootstrapPush = commands.indexOf(`-C ${githubProjectConfig(storageDir).checkoutPath} push origin HEAD:refs/heads/main`);
    const proposalFetch = commands.indexOf(`-C ${githubProjectConfig(storageDir).checkoutPath} fetch origin refs/heads/main:refs/remotes/origin/main`);
    const proposalCheckout = commands.indexOf(`-C ${githubProjectConfig(storageDir).checkoutPath} checkout --force -B openmembrane/memory/mem_1 origin/main`);
    expect(bootstrapPush).toBeGreaterThan(-1);
    expect(proposalFetch).toBeGreaterThan(bootstrapPush);
    expect(proposalCheckout).toBeGreaterThan(proposalFetch);
  });

  it("creates a supersession proposal by removing the memory from the manifest and proposal branch", async () => {
    const storageDir = await createStorageDir();
    const runner = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath, [sharedMemory()]);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    const memoryDirectory = join(githubProjectConfig(storageDir).checkoutPath, ".openmembrane", "memories");
    await mkdir(memoryDirectory, { recursive: true });
    await writeFile(join(memoryDirectory, "mem_1.json"), "stale proposal file", "utf8");

    await expect(service.supersedeMemory(acceptedMemory())).resolves.toMatchObject({
      kind: "published",
      proposal: { operation: "remove", memory: { id: "mem_1", status: "active" } },
    });

    expect(JSON.parse(runner.committedManifests[0]?.manifest ?? "{}")).toMatchObject({ memories: [] });
    expect(runner.committedManifests[0]?.memoryFiles).not.toContain("mem_1.json");
  });

  it("creates a new proposal branch and pull request after the prior proposal has merged", async () => {
    const storageDir = await createStorageDir();
    const runner = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath, [sharedMemory()]);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({
      ...existingOpenProposal(),
      state: "active",
      review: { ...existingOpenProposal().review!, mergedAt: "2026-09-12T12:05:00.000Z", mergedCommit: mergeCommit },
    });

    await expect(service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use updated standalone components." }))).resolves.toMatchObject({
      kind: "published",
      proposal: { review: { id: "1", branch: "openmembrane/memory-update/mem_1/2026-09-12T12-00-00-000Z" } },
    });

    expect(runner.commands.map((command) => command.args.join(" "))).not.toContain(expect.stringContaining("pr edit 42"));
  });

  it("does not reuse a pull request number recorded for a previously connected repository", async () => {
    const storageDir = await createStorageDir();
    const runner = new class extends PublicationRunner {
      override async run(command: Command): Promise<CommandResult> {
        if (command.executable === "gh" && command.args[0] === "pr" && command.args[1] === "view") {
          this.commands.push(command);
          return { exitCode: 0, stdout: JSON.stringify({ number: 42, url: "https://github.example.test/team/project-memory/pull/42", state: "OPEN", mergeCommit: null }), stderr: "" };
        }
        return super.run(command);
      }
    }(githubProjectConfig(storageDir).checkoutPath);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({
      ...existingOpenProposal(),
      state: "sync_failed",
      review: { ...existingOpenProposal().review!, url: "https://github.com/team/old-memory/pull/42" },
      retry: { status: "scheduled", attempts: 1, nextAttemptAt: "2026-09-12T11:00:00.000Z" },
    });

    await expect(service.updateProposal(acceptedMemory(), acceptedMemory())).resolves.toMatchObject({
      kind: "published",
      proposal: { review: { url: "https://github.example.test/team/project-memory/pull/1" } },
    });
    const commands = runner.commands.map((command) => command.args.join(" "));
    expect(commands.filter((command) => command.startsWith("pr view 42") || command.startsWith("pr edit 42"))).toEqual([]);
  });

  it.each([
    ["rejects", closedPullRequest(), { state: "rejected", review: { id: "42" }, retry: { status: "not_scheduled" } }],
    ["postpones", { exitCode: 1, stdout: "", stderr: "" }, { state: "sync_failed", review: { id: "42" }, retry: { attempts: 2 } }],
  ])("%s an automatic retry instead of reopening a pull request that a reviewer may have closed", async (_name, view, expected) => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) =>
      command.args[0] === "pr" && command.args[1] === "view" ? view : undefined));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({
      ...existingOpenProposal(),
      state: "sync_failed",
      retry: { status: "scheduled", attempts: 1, nextAttemptAt: "2026-09-12T11:00:00.000Z" },
    });

    await service.retryEligiblePublications("project-a");

    expect(publication.commands.filter((command) => command.args.includes("push") || command.args[1] === "create")).toEqual([]);
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject(expected);
  });

  it.each(["pull request creation", "repository check"])("retries a failed resubmission on its own branch after a failed %s", async (failure) => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let failing = true;
    let now = configuredAt;
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) =>
      failing && (failure === "repository check" ? isRepositoryView(command) : command.args[0] === "pr" && command.args[1] === "create")
        ? { exitCode: 1, stdout: "", stderr: "" } : undefined), undefined, () => now);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({ ...existingOpenProposal(), state: "rejected" });

    await expect(service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use signals." }))).resolves.toMatchObject({ kind: "retry_scheduled" });
    const branch = (await collaborationStore.getProposal("project-a", "mem_1"))?.retry.branch;
    expect(branch).toContain("openmembrane/memory-update/mem_1/");

    failing = false;
    now = "2027-01-01T00:00:00.000Z";
    await service.retryEligiblePublications("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed", review: { branch } });
  });

  it.each([
    ["rejects", "a closed", closedPullRequest(), { state: "rejected", review: { id: "42" } }],
    ["updates", "an open", pullRequestView({ state: "OPEN" }), { state: "proposed", review: { id: "42" } }],
    ["postpones", "an unreadable", undefined, { state: "sync_failed" }],
  ])("%s a retry after the answer for %s pull request was lost", async (_outcome, _name, view, expected) => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let now = configuredAt;
    let interrupted = true;
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) => {
      if (command.args[0] !== "pr") return undefined;
      if (command.args[1] === "create") {
        publication.commands.push(command);
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (command.args[1] === "list" && (interrupted || view === undefined)) return { exitCode: 1, stdout: "", stderr: "" };
      if (command.args[1] === "list") return command.args.includes("all") ? openPullRequest() : noOpenPullRequest();
      return command.args[1] === "view" ? view : undefined;
    }), undefined, () => now);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "retry_scheduled" });

    interrupted = false;
    now = "2027-01-01T00:00:00.000Z";
    await service.retryEligiblePublications("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject(expected);
    expect(publication.commands.filter((command) => command.args[1] === "create")).toHaveLength(1);
  });

  it("saves the proposal branch before pushing it", async () => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    const { service, collaborationStore } = createService(storageDir, {
      run: async (command) => {
        if (command.args.includes("push")) {
          await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
            state: "sync_failed",
            retry: { status: "scheduled", attempts: 1, branch: "openmembrane/memory/mem_1" },
          });
        }
        return publication.run(command);
      },
    });
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "published" });
    expect(publication.commands.some((command) => command.args.includes("push"))).toBe(true);
  });

  it.each([
    ["finishes", "has the pending edit", "Use signals.", { state: "proposed", review: { id: "42" } }, 0, 0],
    ["proposes", "lacks the pending edit", "Older content.", { state: "proposed", review: { id: "1" } }, 1, 1],
  ])("%s a retry whose pull request was merged when the default branch %s", async (_outcome, _name, shared, expected, creations, merges) => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath, [sharedMemory({ content: shared })]);
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) =>
      command.args[0] === "pr" && command.args[1] === "view" ? pullRequestView({ state: "MERGED" }) : undefined));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({
      ...existingOpenProposal(),
      memory: sharedMemory({ content: "Use signals." }),
      state: "sync_failed",
      retry: { status: "scheduled", attempts: 1, nextAttemptAt: "2026-09-12T11:00:00.000Z" },
    });

    await service.retryEligiblePublications("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject(expected);
    expect(publication.commands.filter((command) => command.args[1] === "create")).toHaveLength(creations);
    const events = await collaborationStore.listEvents("project-a");
    expect(events.filter((event) => event.type === "review_merged" && event.reviewUrl === existingOpenProposal().review!.url)).toHaveLength(merges);
  });

  it("records the rejection when an edit is repeated before a refresh noticed the closed pull request", async () => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) => {
      if (command.args[0] === "api") return { exitCode: 0, stdout: "octocat\n", stderr: "" };
      return command.args[0] === "pr" && command.args[1] === "view" ? closedPullRequest() : undefined;
    }));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await expect(service.updateProposal(acceptedMemory(), acceptedMemory())).resolves.toMatchObject({
      kind: "published",
      proposal: { review: { id: "1" } },
    });

    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "review_closed", reviewUrl: existingOpenProposal().review!.url, closedBy: "octocat" }),
    ]));
  });

  it.each([
    ["proposes", "before", "2026-09-12T12:10:00.000Z", { state: "proposed", review: { id: "1" } }, 1],
    ["rejects", "after", "2026-09-12T12:01:00.000Z", { state: "rejected", review: { id: "42" } }, 0],
    ["rejects", "shortly before", "2026-09-12T12:09:59.000Z", { state: "rejected", review: { id: "42" } }, 0],
  ])("%s a postponed edit whose pull request was closed %s the edit was accepted", async (_outcome, _order, accepted, expected, creations) => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let now = accepted;
    let readable = false;
    const lookedUpIn: Array<string | undefined> = [];
    const replies = withResponses(publication, (command) => {
      if (command.args[0] === "api") return { exitCode: 0, stdout: "octocat\n", stderr: "" };
      if (command.args[0] !== "pr" || command.args[1] !== "view") return undefined;
      return readable ? closedPullRequest() : { exitCode: 1, stdout: "", stderr: "" };
    });
    const { service, collaborationStore } = createService(storageDir, {
      run: async (command) => {
        if (command.args[0] === "pr" && command.args[1] === "list") {
          lookedUpIn.push((await collaborationStore.getProposal("project-a", "mem_1"))?.state);
        }
        return replies.run(command);
      },
    }, undefined, () => now);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());
    await expect(service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use signals." }))).resolves.toMatchObject({ kind: "retry_scheduled" });
    now = "2026-09-12T13:00:00.000Z";
    await service.retryEligiblePublications("project-a");

    readable = true;
    now = "2027-01-01T00:00:00.000Z";
    await service.refreshBeforeRetrieval("project-a");
    await service.retryEligiblePublications("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ ...expected, memory: { content: "Use signals." } });
    expect(publication.commands.filter((command) => command.args[1] === "create")).toHaveLength(creations);
    const events = await collaborationStore.listEvents("project-a");
    expect(events.filter((event) => event.type === "review_closed")).toHaveLength(1);
    expect(lookedUpIn).not.toContain("rejected");
  });

  it("keeps a newer accepted edit queued when the history of the closed pull request cannot be written", async () => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let now = "2026-09-12T12:10:00.000Z";
    let readable = false;
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) => {
      if (command.args[0] !== "pr" || command.args[1] !== "view") return undefined;
      return readable ? closedPullRequest() : { exitCode: 1, stdout: "", stderr: "" };
    }), undefined, () => now);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());
    await service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use signals." }));
    readable = true;
    const appendEvent = collaborationStore.appendEvent.bind(collaborationStore);
    const failing = vi.spyOn(collaborationStore, "appendEvent").mockImplementation(async (event) => {
      if (event.type === "review_closed") throw new Error("locked");
      await appendEvent(event);
    });
    now = "2026-09-12T13:00:00.000Z";
    await service.retryEligiblePublications("project-a").catch(() => undefined);
    expect(failing).toHaveBeenCalledWith(expect.objectContaining({ type: "review_closed" }));
    failing.mockRestore();

    now = "2027-01-01T00:00:00.000Z";
    await service.retryEligiblePublications("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "proposed", review: { id: "1" }, memory: { content: "Use signals." },
    });
  });

  it.each([
    ["an open pull request", () => pullRequestView({ state: "OPEN" }), "42"],
    ["a pull request closed before the edit", () => closedPullRequest(), "1"],
  ])("publishes an edit accepted during the retry delay to %s", async (_case, view, reviewId) => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let now = "2026-09-12T12:10:50.000Z";
    let readable = false;
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) => {
      if (command.args[0] !== "pr" || command.args[1] !== "view") return undefined;
      return readable ? view() : { exitCode: 1, stdout: "", stderr: "" };
    }), undefined, () => now);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());
    await service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use signals." }));
    const scheduled = await collaborationStore.getProposal("project-a", "mem_1");

    now = "2026-09-12T12:11:00.000Z";
    await expect(service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use computed signals." }))).resolves.toEqual({
      kind: "retry_deferred", nextAttemptAt: scheduled?.retry.nextAttemptAt,
    });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "sync_failed", memory: { content: "Use computed signals." }, retry: { ...scheduled?.retry, acceptedAt: now },
    });

    readable = true;
    now = "2026-09-12T13:00:00.000Z";
    await service.retryEligiblePublications("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "proposed", review: { id: reviewId }, memory: { content: "Use computed signals." },
    });
  });

  it.each([
    ["the first attempt", "first"],
    ["a retry after an interruption", "retry"],
    ["a retry after the repository could not be used", "blocked"],
  ])("publishes a rejected memory that was accepted again on its own branch in %s", async (_case, path) => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let now = "2026-09-12T13:00:00.000Z";
    let blocked = path === "blocked";
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) =>
      blocked && isRepositoryView(command) ? repositoryView({ isPrivate: false }) : undefined), undefined, () => now);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({ ...existingOpenProposal(), state: "rejected" });
    const entry = acceptedMemory({ content: "Use signals." });

    await expect(service.recordAcceptedMemory(entry)).resolves.toBe(true);
    now = "2026-09-12T13:00:01.000Z";
    if (path !== "retry") await service.publishAcceptedMemory(entry, [], true);
    if (path !== "first") {
      blocked = false;
      now = "2027-01-01T00:00:00.000Z";
      await service.retryEligiblePublications("project-a");
    }

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "proposed",
      review: { id: "1", branch: "openmembrane/memory-update/mem_1/2026-09-12T13-00-00-000Z" },
      memory: { content: "Use signals." },
    });
  });

  it("does not return to the branch of a rejected pull request after its replacement was withdrawn", async () => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let now = "2026-09-12T13:00:00.000Z";
    const { service, collaborationStore } = createService(storageDir, publication, undefined, () => now);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({ ...existingOpenProposal(), state: "rejected" });
    await service.recordAcceptedMemory(acceptedMemory({ content: "Use signals." }));
    await expect(service.withdrawQueuedProposals("project-a", ["mem_1"])).resolves.toBeUndefined();

    now = "2026-09-12T13:10:00.000Z";
    const entry = acceptedMemory({ content: "Use computed signals." });
    await service.recordAcceptedMemory(entry);
    await service.publishAcceptedMemory(entry, [], true);

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "proposed",
      review: { branch: "openmembrane/memory-update/mem_1/2026-09-12T13-10-00-000Z" },
      memory: { content: "Use computed signals." },
    });
  });

  it("rejects a closed proposal only after the closure is in its history", async () => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let now = "2026-09-12T12:01:00.000Z";
    let readable = false;
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) => {
      if (command.args[0] !== "pr" || command.args[1] !== "view") return undefined;
      return readable ? closedPullRequest() : { exitCode: 1, stdout: "", stderr: "" };
    }), undefined, () => now);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());
    await service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use signals." }));
    readable = true;
    now = "2026-09-12T13:00:00.000Z";
    const failing = vi.spyOn(collaborationStore, "appendEvent").mockRejectedValue(new Error("locked"));
    await service.retryEligiblePublications("project-a").catch(() => undefined);
    expect(failing).toHaveBeenCalledWith(expect.objectContaining({ type: "review_closed" }));
    failing.mockRestore();
    expect((await collaborationStore.getProposal("project-a", "mem_1"))?.state).toBe("sync_failed");

    now = "2027-01-01T00:00:00.000Z";
    await service.retryEligiblePublications("project-a");

    expect((await collaborationStore.getProposal("project-a", "mem_1"))?.state).toBe("rejected");
    expect((await collaborationStore.listEvents("project-a")).filter((event) => event.type === "review_closed")).toHaveLength(1);
  });

  it("serializes concurrent publications for the same checkout", async () => {
    const storageDir = await createStorageDir();
    const runner = new QueuedPublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    const first = service.publishAcceptedMemory(acceptedMemory({ id: "mem_1" }));
    await runner.firstCheckout;
    const second = service.publishAcceptedMemory(acceptedMemory({ id: "mem_2", content: "Second memory." }));
    runner.releaseCheckout();
    await expect(Promise.all([first, second])).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "published" }),
    ]));

    expect(runner.committedManifests.map((commit) => commit.branch)).toEqual([
      "openmembrane/memory/mem_1",
      "openmembrane/memory/mem_2",
    ]);
    expect(runner.committedManifests.map((commit) => JSON.parse(commit.manifest).memories.map((memory: { id: string }) => memory.id)))
      .toEqual([["mem_1"], ["mem_2"]]);
  });

  it("creates a proposed record and pull request without saving accepted memory to the active store", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPublicationCommands(runner, storageDir, { commitMessage: "memory: propose mem_1", pr: "create" });
    addPullRequestDiscovery(runner, [noOpenPullRequest()]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toEqual({
      kind: "published",
      proposal: expect.objectContaining({
        projectId: "project-a",
        state: "proposed",
        memory: expect.objectContaining({ id: "mem_1", content: "Use standalone components." }),
        review: {
          provider: "github",
          id: "42",
          url: "https://github.example.test/team/project-memory/pull/42",
          branch: "openmembrane/memory/mem_1",
        },
        retry: { status: "not_scheduled", attempts: 0 },
      }),
    });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "proposed",
      review: { branch: "openmembrane/memory/mem_1", id: "42" },
    });
    await expect(readFile(join(githubProjectConfig(storageDir).checkoutPath, ".openmembrane", "memories", "mem_1.json"), "utf8"))
      .resolves.toContain('"content": "Use standalone components."');
    await expect(readFile(join(githubProjectConfig(storageDir).checkoutPath, ".openmembrane", "manifest.json"), "utf8"))
      .resolves.toContain('"id": "mem_1"');
    await expect(memoryStore.list("project-a")).resolves.toEqual([]);
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "proposal_created", memoryId: "mem_1" }),
      expect.objectContaining({ type: "review_created", memoryId: "mem_1" }),
    ]));
  });

  it("updates the existing unmerged pull request when a proposal memory changes", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPublicationCommands(runner, storageDir, {
      commitMessage: "memory: update mem_1",
      pr: "update",
      startPoint: "origin/openmembrane/memory/mem_1",
    });
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({
      projectId: "project-a",
      memory: {
        id: "mem_1",
        projectId: "project-a",
        type: "coding_rule",
        content: "Use an old frontend pattern.",
        scope: "frontend",
        confidence: "high",
        sensitivity: "internal",
        reason: "Original proposal.",
        tags: ["frontend"],
        status: "active",
        createdAt: configuredAt,
        updatedAt: configuredAt,
      },
      state: "proposed",
      review: {
        provider: "github",
        id: "42",
        url: "https://github.example.test/team/project-memory/pull/42",
        branch: "openmembrane/memory/mem_1",
      },
      retry: { status: "not_scheduled", attempts: 0 },
      createdAt: configuredAt,
      updatedAt: configuredAt,
    });

    await expect(service.updateProposal(acceptedMemory(), acceptedMemory())).resolves.toMatchObject({
      kind: "published",
      proposal: {
        state: "proposed",
        memory: { content: "Use standalone components." },
        review: { id: "42", branch: "openmembrane/memory/mem_1" },
      },
    });
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "review_updated", memoryId: "mem_1" }),
    ]));
  });

  it("fetches the newly pushed proposal branch before a later update resets from its remote ref", async () => {
    const storageDir = await createStorageDir();
    const config = githubProjectConfig(storageDir);
    const runner = new InitialPublishThenUpdateRunner(config.checkoutPath);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(config);

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({
      kind: "published",
      proposal: { review: { id: "42" } },
    });
    await expect(service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use updated standalone components." }))).resolves.toMatchObject({
      kind: "published",
      proposal: { review: { id: "42" }, memory: { content: "Use updated standalone components." } },
    });

    expect(runner.commands.map((command) => `${command.executable} ${command.args.join(" ")}`)).toContain(
      `git -C ${config.checkoutPath} fetch origin +refs/heads/openmembrane/memory/mem_1:refs/remotes/origin/openmembrane/memory/mem_1`,
    );
  });

  it("updates a proposal branch that has diverged from the default branch", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const checkoutPath = githubProjectConfig(storageDir).checkoutPath;
    runner.respond("git", ["-C", checkoutPath, "fetch", "origin", "+refs/heads/openmembrane/memory/mem_1:refs/remotes/origin/openmembrane/memory/mem_1"], success());
    runner.respond("git", ["-C", checkoutPath, "checkout", "--force", "-B", "openmembrane/memory/mem_1", "origin/openmembrane/memory/mem_1"], success());
    runner.respond("git", ["-C", checkoutPath, "add", "--force", "--", ".openmembrane"], success());
    runner.respond("git", ["-C", checkoutPath, "commit", "--allow-empty", "-m", "memory: update mem_1"], success());
    runner.respond("git", ["-C", checkoutPath, "rev-parse", "HEAD"], proposalCommit());
    runner.respond("git", ["-C", checkoutPath, "push", "origin", "HEAD:refs/heads/openmembrane/memory/mem_1"], success());
    runner.respond(
      "gh",
      [
        "pr", "edit", "42", "--repo", "github.example.test/team/project-memory", "--base", "main",
        "--title", "memory: update mem_1", "--body-file", "-", proposalBody("update"),
      ],
      success(),
    );
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await expect(service.updateProposal(acceptedMemory(), acceptedMemory())).resolves.toMatchObject({
      kind: "published",
      proposal: { review: { id: "42", branch: "openmembrane/memory/mem_1" } },
    });
  });

  it.each([
    ["its push fails while the pull request is still open", "push", openPullRequest()],
    ["its pull request was closed after the push", "edit", noOpenPullRequest()],
  ])("keeps an update for retry when %s", async (_, failing, openPullRequests) => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    const runner = withResponses(publication, (command) => {
      if (command.args.includes(failing)) return { exitCode: 1, stdout: "", stderr: "connection reset" };
      if (command.args[0] !== "pr") return undefined;
      if (command.args[1] === "view") return pullRequestView({ state: "OPEN" });
      return command.args[1] === "list" ? openPullRequests : undefined;
    });
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await expect(service.updateProposal(acceptedMemory(), acceptedMemory())).resolves.toMatchObject({ kind: "retry_scheduled" });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "sync_failed",
      memory: { content: acceptedMemory().content },
      review: { id: "42" },
    });
  });

  it("discovers and persists an existing PR after an ambiguous create outcome before retrying", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPublicationCommands(runner, storageDir, { commitMessage: "memory: propose mem_1", pr: "create" });
    runner.respondSequence(
      "gh",
      [
        "pr", "create", "--repo", "github.example.test/team/project-memory", "--base", "main", "--head", "openmembrane/memory/mem_1",
        "--title", "memory: propose mem_1", "--body", proposalBody("create"),
      ],
      [{ exitCode: 1, stdout: "", stderr: "connection reset after creation" }],
    );
    addPullRequestDiscovery(runner, [noOpenPullRequest(), openPullRequest()]);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({
      kind: "published",
      proposal: { state: "proposed", review: { id: "42", branch: "openmembrane/memory/mem_1" } },
    });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "proposed",
      review: { id: "42" },
    });
  });

  it("discovers the created PR after local persistence fails and updates it on retry", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPublicationCommands(runner, storageDir, { commitMessage: "memory: propose mem_1", pr: "create" });
    addPullRequestDiscovery(runner, [noOpenPullRequest(), openPullRequest()]);
    runner.respond(
      "git",
      ["-C", githubProjectConfig(storageDir).checkoutPath, "fetch", "origin", "+refs/heads/openmembrane/memory/mem_1:refs/remotes/origin/openmembrane/memory/mem_1"],
      success(),
    );
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "checkout", "--force", "-B", "openmembrane/memory/mem_1", "origin/openmembrane/memory/mem_1"], success());
    runner.respondSequence("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "add", "--force", "--", ".openmembrane"], [success(), success()]);
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "commit", "--allow-empty", "-m", "memory: update mem_1"], success());
    runner.respondSequence("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "rev-parse", "HEAD"], [proposalCommit(), proposalCommit()]);
    runner.respondSequence(
      "git",
      ["-C", githubProjectConfig(storageDir).checkoutPath, "push", "origin", "HEAD:refs/heads/openmembrane/memory/mem_1"],
      [success(), success()],
    );
    runner.respond(
      "gh",
      [
        "pr", "edit", "42", "--repo", "github.example.test/team/project-memory", "--base", "main",
        "--title", "memory: update mem_1", "--body-file", "-", proposalBody("update"),
      ],
      success(),
    );
    let timestamp = "2026-09-12T12:00:00.000Z";
    const baseStore = new JsonCollaborationStore(storageDir);
    const { service } = createService(storageDir, runner, undefined, () => timestamp);
    const persistenceFailingService = new GitHubTeamService({
      collaborationStore: new FailOnceProposalStore(baseStore, 2),
      memoryStore: new JsonMemoryStore(storageDir),
      diagnosticsLogStore: new InMemoryDiagnosticsLogStore(),
      github: new GitHubCli(runner),
      storageDir,
      now: () => timestamp,
    });
    await baseStore.saveProjectConfig(githubProjectConfig(storageDir));

    await expect(persistenceFailingService.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "retry_scheduled" });
    timestamp = "2026-09-12T12:01:00.000Z";
    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({
      kind: "published",
      proposal: { review: { id: "42" } },
    });
  });

  it("schedules a bounded exponential retry after a safe publication failure and does not retry early", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const checkoutPath = githubProjectConfig(storageDir).checkoutPath;
    addPullRequestDiscovery(runner, [noOpenPullRequest(), noOpenPullRequest(), noOpenPullRequest(), noOpenPullRequest(), noOpenPullRequest(), noOpenPullRequest(), noOpenPullRequest()]);
    runner.respond("git", ["-C", checkoutPath, "checkout", "--force", "-B", "openmembrane/memory/mem_1", "origin/main"], {
      exitCode: 1,
      stdout: "",
      stderr: "authentication token=super-secret failed",
    });
    let timestamp = "2026-09-12T12:00:00.000Z";
    const { service, collaborationStore, diagnostics } = createService(storageDir, runner, undefined, () => timestamp);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toEqual({
      kind: "retry_scheduled",
      code: "GITHUB_PUBLICATION_FAILED",
      nextAttemptAt: "2026-09-12T12:01:00.000Z",
    });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "sync_failed",
      retry: {
        status: "scheduled",
        attempts: 1,
        lastAttemptAt: "2026-09-12T12:00:00.000Z",
        nextAttemptAt: "2026-09-12T12:01:00.000Z",
        failureCode: "GITHUB_PUBLICATION_FAILED",
      },
    });
    expect(JSON.stringify(diagnostics.events)).not.toContain("super-secret");

    timestamp = "2026-09-12T12:00:30.000Z";
    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toEqual({
      kind: "retry_deferred",
      nextAttemptAt: "2026-09-12T12:01:00.000Z",
    });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      retry: { attempts: 1, nextAttemptAt: "2026-09-12T12:01:00.000Z" },
    });

    timestamp = "2026-09-12T12:01:00.000Z";
    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toEqual({
      kind: "retry_scheduled",
      code: "GITHUB_PUBLICATION_FAILED",
      nextAttemptAt: "2026-09-12T12:03:00.000Z",
    });

    for (const [attemptAt, nextAttemptAt] of [
      ["2026-09-12T12:03:00.000Z", "2026-09-12T12:07:00.000Z"],
      ["2026-09-12T12:07:00.000Z", "2026-09-12T12:15:00.000Z"],
      ["2026-09-12T12:15:00.000Z", "2026-09-12T12:31:00.000Z"],
      ["2026-09-12T12:31:00.000Z", "2026-09-12T13:03:00.000Z"],
      ["2026-09-12T13:03:00.000Z", "2026-09-12T14:03:00.000Z"],
    ] as const) {
      timestamp = attemptAt;
      await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toEqual({
        kind: "retry_scheduled",
        code: "GITHUB_PUBLICATION_FAILED",
        nextAttemptAt,
      });
    }
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      retry: { attempts: 7, nextAttemptAt: "2026-09-12T14:03:00.000Z" },
    });
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "retry_scheduled", memoryId: "mem_1" }),
    ]));
  });
});

/** Answers selected commands and passes the others on. */
function withResponses(runner: CommandRunner, respond: (command: Command) => CommandResult | undefined): CommandRunner {
  return { run: async (command) => respond(command) ?? runner.run(command) };
}

function isRepositoryView(command: Command): boolean {
  return command.executable === "gh" && command.args[0] === "repo";
}

function isManifestRead(command: Command): boolean {
  return command.args[2] === "show" && command.args[3] === "origin/main:.openmembrane/manifest.json";
}

function manifestOfSize(size: number): string {
  return manifest(Array.from({ length: size }, (_, index) => ({ id: `mem_${index}`, contentHash: "a".repeat(64) })));
}

describe("GitHubTeamService repository recheck before publishing", () => {
  it.each([
    ["is public", repositoryView({ isPrivate: false }), "GITHUB_REPOSITORY_NOT_PRIVATE"],
    ["is not accessible", { exitCode: 1, stdout: "", stderr: "not found" }, "GITHUB_REPOSITORY_UNAVAILABLE"],
    ["has another default branch", repositoryView({ isPrivate: true, defaultBranch: "trunk" }), "GITHUB_DEFAULT_BRANCH_CHANGED"],
  ])("publishes nothing while the repository %s, then resumes", async (_, view, code) => {
    const storageDir = await createStorageDir();
    const config = githubProjectConfig(storageDir);
    const publication = new PublicationRunner(config.checkoutPath);
    let current: CommandResult | undefined = view;
    let timestamp = configuredAt;
    const { service, collaborationStore, diagnostics } = createService(
      storageDir,
      withResponses(publication, (command) => isRepositoryView(command) ? current : undefined),
      undefined,
      () => timestamp,
    );
    await collaborationStore.saveProjectConfig(config);

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(publication.commands).toEqual([]);
    expect(diagnostics.events.map((event) => event.code)).toEqual([code]);
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "sync_failed",
      retry: { status: "scheduled", failureCode: code },
    });

    current = undefined;
    timestamp = "2026-09-12T12:01:00.000Z";
    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "published" });
  });

  it("keeps the recorded pull request when a later publication is stopped", async () => {
    const storageDir = await createStorageDir();
    const config = githubProjectConfig(storageDir);
    const publication = new PublicationRunner(config.checkoutPath);
    const { service, collaborationStore } = createService(
      storageDir,
      withResponses(publication, (command) => isRepositoryView(command) ? repositoryView({ isPrivate: false }) : undefined),
    );
    await collaborationStore.saveProjectConfig(config);
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.publishAcceptedMemory(acceptedMemory());

    expect(publication.commands).toEqual([]);
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "sync_failed", review: { id: "42" } });
  });
});

describe("GitHubTeamService synchronization limits", () => {
  it("limits the time of every publication command", async () => {
    const storageDir = await createStorageDir();
    const config = githubProjectConfig(storageDir);
    const runner = new PublicationRunner(config.checkoutPath);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(config);

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "published" });

    expect(runner.commands.filter((command) => command.timeoutMs === undefined)).toEqual([]);
  });

  it.each(["ETIMEDOUT", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"])(
    "does not publish a manifest without the team's memories when reading it fails with %s",
    async (errorCode) => {
      const storageDir = await createStorageDir();
      const config = githubProjectConfig(storageDir);
      const publication = new PublicationRunner(config.checkoutPath, [sharedMemory({ id: "mem_2" })]);
      const { service, collaborationStore } = createService(
        storageDir,
        withResponses(publication, (command) => isManifestRead(command) ? { exitCode: -1, stdout: "", stderr: "", errorCode } : undefined),
      );
      await collaborationStore.saveProjectConfig(config);

      await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "retry_scheduled" });
      expect(publication.commands.some((command) => command.args[2] === "push")).toBe(false);
    },
  );

  it("does not initialize the default branch again when reading its metadata times out", async () => {
    const storageDir = await createStorageDir();
    const config = githubProjectConfig(storageDir);
    const publication = new PublicationRunner(config.checkoutPath);
    const { service, collaborationStore } = createService(storageDir, withResponses(publication, (command) =>
      command.args[2] === "show" ? { exitCode: -1, stdout: "", stderr: "", errorCode: "ETIMEDOUT" } : undefined));
    await collaborationStore.saveProjectConfig(config);

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(publication.commands.some((command) => command.args[2] === "push")).toBe(false);
  });

  it("refuses to add a memory to a full repository but still updates one", async () => {
    const storageDir = await createStorageDir();
    const config = githubProjectConfig(storageDir);
    const memories = Array.from({ length: maxSharedMemories }, (_, index) => sharedMemory({ id: `mem_${index}` }));
    const publication = new PublicationRunner(config.checkoutPath, memories);
    const { service, collaborationStore, diagnostics } = createService(storageDir, publication);
    await collaborationStore.saveProjectConfig(config);

    await expect(service.publishAcceptedMemory(acceptedMemory({ id: "mem_new" }))).resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(publication.commands.some((command) => command.args[2] === "push")).toBe(false);
    expect(diagnostics.events.map((event) => event.code)).toEqual(["GITHUB_MEMORY_LIMIT_EXCEEDED"]);

    await expect(service.publishAcceptedMemory(acceptedMemory({ content: "Use signals." }))).resolves.toMatchObject({ kind: "published" });
  }, 30_000);

  it.each([
    ["lists too many memories", { exitCode: 0, stdout: manifestOfSize(maxSharedMemories + 1), stderr: "" }],
    ["is too large to read", { exitCode: -1, stdout: "", stderr: "", errorCode: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }],
  ])("imports and removes nothing when the manifest %s", async (_, response) => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, []);
    const { service, collaborationStore, memoryStore, diagnostics } = createService(
      storageDir,
      withResponses(runner, (command) => {
        if (command.args[2] === "rev-parse") return { exitCode: 0, stdout: "abcdef0\n", stderr: "" };
        return isManifestRead(command) ? response : undefined;
      }),
    );
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory({ id: "mem_kept" }), source: { kind: "import", tool: "github" } });

    await service.refreshBeforeRetrieval("project-a");
    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_kept")).resolves.toMatchObject({ status: "active" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
    expect(runner.commands.some((command) => command.args[3]?.includes("/memories/"))).toBe(false);
    expect(diagnostics.events.map((event) => event.code)).toEqual(["GITHUB_MEMORY_LIMIT_EXCEEDED"]);
  });

  describe("when reading the memories takes too long", () => {
    const memories = Array.from({ length: 100 }, (_, index) => sharedMemory({ id: `mem_${index}` }));
    const isMemoryRead = (command: Command): boolean => command.args[3]?.includes("/memories/") ?? false;
    const slowReads: [string, () => CommandResult | undefined][] = [
      ["one read times out", () => ({ exitCode: -1, stdout: "", stderr: "", errorCode: "ETIMEDOUT" })],
      ["every read is slow but succeeds", () => {
        elapsedMs += sharedFilesTimeoutMs / 10;
        return undefined;
      }],
    ];
    let elapsedMs = 0;

    beforeEach(() => {
      elapsedMs = 0;
      vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
    });
    afterEach(() => vi.restoreAllMocks());

    it.each(slowReads)("keeps the previous snapshot and checkpoint when %s", async (_, respond) => {
      const storageDir = await createStorageDir();
      const runner = new ExpectedCommandRunner();
      addFullRefreshCommands(runner, storageDir, memories);
      const reads: Command[] = [];
      const { service, collaborationStore, memoryStore, diagnostics } = createService(storageDir, withResponses(runner, (command) => {
        if (command.args[2] === "diff") return { exitCode: 0, stdout: "M\t.openmembrane/manifest.json\n", stderr: "" };
        if (!isMemoryRead(command)) return undefined;
        reads.push(command);
        return respond();
      }));
      const checkpoint = { projectId: "project-a", defaultBranchCommit: "1234567", syncedAt: configuredAt };
      await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
      await collaborationStore.saveCheckpoint(checkpoint);
      await memoryStore.save({ ...acceptedMemory({ id: "mem_kept" }), source: { kind: "import", tool: "github" } });

      await service.refreshBeforeRetrieval("project-a");

      expect(reads.length).toBeLessThan(20);
      expect(reads.every((command) => command.timeoutMs !== undefined && command.timeoutMs <= sharedFilesTimeoutMs)).toBe(true);
      await expect(memoryStore.list("project-a")).resolves.toEqual([expect.objectContaining({ id: "mem_kept", status: "active" })]);
      await expect(collaborationStore.getCheckpoint("project-a")).resolves.toEqual(checkpoint);
      await expect(collaborationStore.listEvents("project-a")).resolves.toEqual([]);
      expect(diagnostics.events.map((event) => event.code)).toEqual(["GITHUB_SYNC_TIMED_OUT"]);
    });

    it.each(slowReads)("publishes nothing when %s", async (_, respond) => {
      const storageDir = await createStorageDir();
      const config = githubProjectConfig(storageDir);
      const publication = new PublicationRunner(config.checkoutPath, memories);
      let reads = 0;
      const { service, collaborationStore, diagnostics } = createService(storageDir, withResponses(publication, (command) => {
        if (!isMemoryRead(command)) return undefined;
        reads += 1;
        return respond();
      }));
      await collaborationStore.saveProjectConfig(config);

      await expect(service.publishAcceptedMemory(acceptedMemory({ id: "mem_new" }))).resolves.toMatchObject({ kind: "retry_scheduled" });

      expect(reads).toBeLessThan(20);
      expect(publication.commands.some((command) => command.args[2] === "push")).toBe(false);
      expect(diagnostics.events.map((event) => event.code)).toEqual(["GITHUB_SYNC_TIMED_OUT"]);
    });
  });

  it("stops checking proposal reviews after one times out", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, []);
    let checks = 0;
    const { service, collaborationStore } = createService(storageDir, withResponses(runner, (command) => {
      if (command.args[0] !== "pr") return undefined;
      checks += 1;
      return { exitCode: -1, stdout: "", stderr: "", errorCode: "ETIMEDOUT" };
    }));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    for (const id of ["mem_1", "mem_2", "mem_3"]) {
      await collaborationStore.saveProposal({ ...existingOpenProposal(), memory: sharedMemory({ id }) });
    }

    await service.refreshBeforeRetrieval("project-a");

    expect(checks).toBe(1);
  });

  it("reads the memories of a repository a few at a time", async () => {
    const storageDir = await createStorageDir();
    const memories = Array.from({ length: 40 }, (_, index) => sharedMemory({ id: `mem_${index}` }));
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, memories);
    let active = 0;
    let mostActive = 0;
    const { service, collaborationStore, diagnostics } = createService(storageDir, {
      async run(command) {
        active += 1;
        mostActive = Math.max(mostActive, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        return runner.run(command);
      },
    });
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await service.refreshBeforeRetrieval("project-a");

    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toMatchObject({ defaultBranchCommit: "abcdef0" });
    expect(diagnostics.events).toEqual([]);
    expect(mostActive).toBeLessThanOrEqual(8);
  });
});

function mergedPullRequest(reviewDecision?: string | null): CommandResult {
  return pullRequestView({
    state: "MERGED",
    mergedAt: "2026-09-12T12:05:00.000Z",
    mergeCommit,
    ...(reviewDecision === undefined ? {} : { reviewDecision }),
  });
}

function closedPullRequest(): CommandResult {
  return pullRequestView({
    state: "CLOSED",
    closedAt: "2026-09-12T12:05:00.000Z",
  });
}

function changesRequestedPullRequest(): CommandResult {
  return pullRequestView({ state: "OPEN", reviewDecision: "CHANGES_REQUESTED" });
}

function pullRequestView(input: {
  state: "OPEN" | "CLOSED" | "MERGED";
  mergedAt?: string;
  mergeCommit?: string;
  closedAt?: string;
  reviewDecision?: string | null;
}): CommandResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      number: 42,
      url: "https://github.example.test/team/project-memory/pull/42",
      state: input.state,
      mergedAt: input.mergedAt ?? null,
      mergeCommit: input.mergeCommit === undefined ? null : { oid: input.mergeCommit },
      closedAt: input.closedAt ?? null,
      reviewDecision: input.reviewDecision ?? null,
      body: "",
    }),
    stderr: "",
  };
}

function sharedMemory(overrides: Partial<CollaborationProposal["memory"]> = {}): CollaborationProposal["memory"] {
  const { source: _source, ...memory } = acceptedMemory();
  return { ...memory, ...overrides };
}

function addFullRefreshCommands(
  runner: ExpectedCommandRunner,
  storageDir: string,
  memories: readonly CollaborationProposal["memory"][],
  repeatCount = 1,
): void {
  const config = githubProjectConfig(storageDir);
  const repeat = <T>(value: T): T[] => Array.from({ length: repeatCount }, () => value);
  const files = memories.map((memory) => ({
    path: `.openmembrane/memories/${memory.id}.json`,
    content: `${JSON.stringify(memory, null, 2)}\n`,
  }));
  const manifest = `${JSON.stringify({
    schemaVersion: 1,
    projectId: "project-a",
    defaultBranch: "main",
    generatedAt: configuredAt,
    memories: files.map((file) => ({
      id: file.path.slice(".openmembrane/memories/".length, -".json".length),
      contentHash: createHash("sha256").update(file.content).digest("hex"),
    })),
  }, null, 2)}\n`;
  runner.respondSequence(
    "git",
    ["-C", config.checkoutPath, "fetch", "origin", "refs/heads/main:refs/remotes/origin/main"],
    repeat(success()),
  );
  runner.respondSequence("git", ["-C", config.checkoutPath, "rev-parse", "origin/main"], repeat({
    exitCode: 0,
    stdout: "abcdef0\n",
    stderr: "",
  }));
  runner.respondSequence("git", ["-C", config.checkoutPath, "show", "origin/main:.openmembrane/manifest.json"], repeat({
    exitCode: 0,
    stdout: manifest,
    stderr: "",
  }));
  runner.respond("git", ["-C", config.checkoutPath, "merge-base", "--is-ancestor", mergeCommit, "abcdef0"], success());
  for (const file of files) {
    runner.respondSequence("git", ["-C", config.checkoutPath, "show", `origin/main:${file.path}`], repeat({
      exitCode: 0,
      stdout: file.content,
      stderr: "",
    }));
  }
}

function addRefreshTransport(
  runner: ExpectedCommandRunner,
  storageDir: string,
  manifests: readonly string[],
): void {
  const checkoutPath = githubProjectConfig(storageDir).checkoutPath;
  runner.respondSequence(
    "git",
    ["-C", checkoutPath, "fetch", "origin", "refs/heads/main:refs/remotes/origin/main"],
    manifests.map(() => success()),
  );
  runner.respondSequence(
    "git",
    ["-C", checkoutPath, "rev-parse", "origin/main"],
    manifests.map(() => ({ exitCode: 0, stdout: "abcdef0\n", stderr: "" })),
  );
  runner.respondSequence(
    "git",
    ["-C", checkoutPath, "show", "origin/main:.openmembrane/manifest.json"],
    manifests.map((stdout) => ({ exitCode: 0, stdout, stderr: "" })),
  );
}

function manifest(memories: readonly { id: string; contentHash: string }[]): string {
  return `${JSON.stringify({
    schemaVersion: 1,
    projectId: "project-a",
    defaultBranch: "main",
    generatedAt: configuredAt,
    memories,
  }, null, 2)}\n`;
}

function remoteFile(memory: CollaborationProposal["memory"]): { path: string; content: string; contentHash: string } {
  const content = `${JSON.stringify(memory, null, 2)}\n`;
  return {
    path: `.openmembrane/memories/${memory.id}.json`,
    content,
    contentHash: createHash("sha256").update(content).digest("hex"),
  };
}

function addIncrementalRefreshCommands(
  runner: ExpectedCommandRunner,
  storageDir: string,
  previousCommit: string,
  memories: readonly CollaborationProposal["memory"][],
): void {
  addFullRefreshCommands(runner, storageDir, memories);
  runner.respond(
    "git",
    [
      "-C", githubProjectConfig(storageDir).checkoutPath, "diff", "--name-status", previousCommit, "abcdef0", "--",
      ".openmembrane/manifest.json", ".openmembrane/memories",
    ],
    { exitCode: 0, stdout: memories.map((memory) => `M\t.openmembrane/memories/${memory.id}.json`).join("\n"), stderr: "" },
  );
}

function addPullRequestInspection(runner: ExpectedCommandRunner, result: CommandResult): void {
  runner.respond(
    "gh",
    [
      "pr", "view", "42", "--repo", "github.example.test/team/project-memory",
      "--json", "number,url,state,mergedAt,mergeCommit,closedAt,reviewDecision,mergeable",
    ],
    result,
  );
}

function addPullRequestCloser(runner: ExpectedCommandRunner, result: CommandResult): void {
  runner.respond(
    "gh",
    ["api", "--hostname", "github.example.test", "repos/team/project-memory/issues/42", "--jq", ".closed_by.login"],
    result,
  );
}

describe("GitHubTeamService refreshBeforeRetrieval", () => {
  it.each([
    ["the old branch still exists", success()],
    ["the old branch is gone", { exitCode: 1, stdout: "", stderr: "couldn't find remote ref" }],
  ])("asks to reconnect after a default branch change when %s", async (_, fetched) => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const { service, collaborationStore, memoryStore, diagnostics } = createService(storageDir, withResponses(runner, (command) => {
      if (isRepositoryView(command)) return repositoryView({ isPrivate: true, defaultBranch: "trunk" });
      return command.args[2] === "fetch" ? fetched : undefined;
    }));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory(), source: { kind: "import", tool: "github" } });

    await service.refreshBeforeRetrieval("project-a");
    await service.refreshBeforeRetrieval("project-a");

    expect(runner.commands).toEqual([]);
    expect(diagnostics.events).toEqual([expect.objectContaining({
      code: "GITHUB_DEFAULT_BRANCH_CHANGED",
      message: expect.stringContaining("reconnect GitHub Team"),
    })]);
    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "active" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
  });

  it.each([
    ["the repository check fails", { exitCode: 1, stdout: "", stderr: "offline" }],
    ["GitHub reports no default branch", repositoryView({ isPrivate: true, defaultBranch: null })],
  ])("still imports when %s", async (_, view) => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory()]);
    const { service, collaborationStore, memoryStore, diagnostics } = createService(
      storageDir,
      withResponses(runner, (command) => isRepositoryView(command) ? view : undefined),
    );
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "active" });
    expect(diagnostics.events).toEqual([]);
  });

  it("retries a failed relationship refresh before saving the import checkpoint", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory()], 2);
    const { service, collaborationStore, refreshInferredRelationships } = createService(storageDir, runner);
    refreshInferredRelationships.mockRejectedValueOnce(new Error("relationship store unavailable"));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await expect(service.refreshBeforeRetrieval("project-a")).rejects.toThrow("relationship store unavailable");
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();

    await service.refreshBeforeRetrieval("project-a");

    expect(refreshInferredRelationships).toHaveBeenCalledTimes(2);
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toMatchObject({ defaultBranchCommit: "abcdef0" });
  });

  it("publishes a replacement proposal that removes conflicting default-branch memories in the same change", async () => {
    const storageDir = await createStorageDir();
    const replaced = sharedMemory({ id: "mem_old", content: "Use pnpm for package management." });
    const replacement = acceptedMemory({ id: "mem_new", content: "Use yarn for package management." });
    const runner = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath, [replaced]);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    const oldPath = join(githubProjectConfig(storageDir).checkoutPath, ".openmembrane", "memories", "mem_old.json");
    await mkdir(join(githubProjectConfig(storageDir).checkoutPath, ".openmembrane", "memories"), { recursive: true });
    await writeFile(oldPath, remoteFile(replaced).content, "utf8");

    await expect(service.publishAcceptedMemory(replacement, ["mem_old"])).resolves.toMatchObject({
      kind: "published",
      proposal: { removalMemoryIds: ["mem_old"] },
    });

    const committed = runner.committedManifests[0];
    expect(committed?.manifest).toContain("mem_new");
    expect(committed?.manifest).not.toContain("mem_old");
    expect(committed?.memoryFiles).toContain("mem_new.json");
    expect(committed?.memoryFiles).not.toContain("mem_old.json");
    await expect(readFile(oldPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes an imported conflict after its replacement proposal merges", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const replacement = sharedMemory({ id: "mem_new", content: "Use yarn for package management." });
    addPullRequestInspection(runner, mergedPullRequest());
    addFullRefreshCommands(runner, storageDir, [replacement]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory({ id: "mem_old", content: "Use pnpm for package management." }), source: { kind: "import", tool: "github" } });
    await collaborationStore.saveProposal({
      ...existingOpenProposal(),
      memory: replacement,
      removalMemoryIds: ["mem_old"],
    });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_old")).resolves.toMatchObject({ status: "superseded" });
    await expect(memoryStore.findById("project-a", "mem_new")).resolves.toMatchObject({ status: "active", source: { kind: "import", tool: "github" } });
  });

  it.each(["refresh", "retry"])("imports a first proposal that was merged before its creation was confirmed when the %s runs first", async (first) => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory()], 4);
    const { service, collaborationStore, memoryStore } = createService(storageDir, withResponses(runner, (command) => {
      if (isRepositoryView(command)) return repositoryView({ isPrivate: true });
      if (command.args[0] !== "pr") return undefined;
      return command.args[1] === "view" ? mergedPullRequest() : openPullRequest();
    }));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save(acceptedMemory());
    await memoryStore.supersede("project-a", "mem_1");
    const { review: _review, ...proposal } = existingOpenProposal();
    await collaborationStore.saveProposal({
      ...proposal,
      memory: sharedMemory(),
      state: "sync_failed",
      retry: { status: "scheduled", attempts: 1, nextAttemptAt: "2026-09-12T11:00:00.000Z", branch: "openmembrane/memory/mem_1" },
    });

    if (first === "refresh") await service.refreshBeforeRetrieval("project-a");
    await service.retryEligiblePublications("project-a");
    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.list("project-a")).resolves.toEqual([expect.objectContaining({ id: "mem_1", status: "active" })]);
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "active", review: { id: "42" } });
    const events = await collaborationStore.listEvents("project-a");
    expect(events.filter((event) => event.type === "review_merged")).toHaveLength(1);
  });

  it.each([
    ["finishes", "with an earlier commit of the pending content", "c0ffee1\nc0ffee3\n", 0, "active", "Reviewed wording."],
    ["proposes", "without a commit of the pending content", "c0ffee3\n", 1, "proposed", undefined],
  ])("%s a retry whose pull request reviewers edited and merged %s", async (_outcome, _contents, commits, creations, state, imported) => {
    const storageDir = await createStorageDir();
    const reviewed = sharedMemory({ content: "Reviewed wording." });
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath, [reviewed]);
    const refresh = new ExpectedCommandRunner();
    addFullRefreshCommands(refresh, storageDir, [reviewed], 2);
    let refreshing = false;
    const { service, collaborationStore, memoryStore } = createService(storageDir, {
      run: async (command) => {
        if (command.args[0] === "pr" && command.args[1] === "view") return mergedPullRequest();
        if (command.args.includes("repos/team/project-memory/pulls/42/commits")) return { exitCode: 0, stdout: commits, stderr: "" };
        if (isRepositoryView(command)) return repositoryView({ isPrivate: true });
        return (refreshing ? refresh : publication).run(command);
      },
    });
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save(acceptedMemory());
    await memoryStore.supersede("project-a", "mem_1");
    await collaborationStore.saveProposal({
      ...existingOpenProposal(),
      memory: sharedMemory(),
      state: "sync_failed",
      retry: {
        status: "scheduled", attempts: 1, nextAttemptAt: "2026-09-12T11:00:00.000Z",
        branch: "openmembrane/memory/mem_1", commits: ["c0ffee1", "c0ffee2"],
      },
    });

    await service.retryEligiblePublications("project-a");
    expect(publication.commands.filter((command) => command.args[1] === "create")).toHaveLength(creations);
    if (imported !== undefined) {
      refreshing = true;
      await service.refreshBeforeRetrieval("project-a");
      await expect(memoryStore.list("project-a")).resolves.toEqual([expect.objectContaining({ id: "mem_1", content: imported })]);
    }
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state });
  });

  it("keeps the commit of the pending content until publication is confirmed", async () => {
    const storageDir = await createStorageDir();
    const publication = new PublicationRunner(githubProjectConfig(storageDir).checkoutPath);
    let duringCreation: CollaborationProposal | undefined;
    const { service, collaborationStore } = createService(storageDir, {
      run: async (command) => {
        if (command.args[0] === "pr" && command.args[1] === "create") {
          duringCreation = await collaborationStore.getProposal("project-a", "mem_1");
          return { exitCode: 1, stdout: "", stderr: "" };
        }
        return publication.run(command);
      },
    });
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(duringCreation).toMatchObject({ state: "sync_failed", retry: { attempts: 1, commits: ["c0ffee2"] } });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ retry: { commits: ["c0ffee2"] } });

    await service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use signals." }));
    expect((await collaborationStore.getProposal("project-a", "mem_1"))?.retry).not.toHaveProperty("commits");
  });

  it("imports a merged replacement over its superseded local proposal staging record", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const replacement = sharedMemory({ id: "mem_new", content: "Use yarn for package management." });
    addPullRequestInspection(runner, mergedPullRequest());
    addFullRefreshCommands(runner, storageDir, [replacement]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory({ id: "mem_old", content: "Use pnpm for package management." }), source: { kind: "import", tool: "github" } });
    const repository = {
      runId: "run_1", evidenceClassification: "documented_intent" as const, filePath: "package.json", startLine: 2, endLine: 2,
      snapshotCommit: "a".repeat(40), observedAt: configuredAt, evidenceHash: "b".repeat(64), userEditedAt: configuredAt,
      attribution: "line_history" as const, historyStatus: "available" as const, commits: [],
      pullRequestStatus: "not_requested" as const, pullRequests: [],
    };
    await memoryStore.save({
      ...acceptedMemory({ id: "mem_new", content: "Use yarn for package management." }),
      source: { kind: "import", tool: "repository-bootstrap", repository },
    });
    await memoryStore.supersede("project-a", "mem_new");
    await collaborationStore.saveProposal({
      ...existingOpenProposal(),
      memory: replacement,
      removalMemoryIds: ["mem_old"],
    });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.list("project-a")).resolves.toEqual([
      expect.objectContaining({ id: "mem_new", status: "active", source: { kind: "import", tool: "github", repository } }),
    ]);
    await expect(memoryStore.findById("project-a", "mem_old")).resolves.toMatchObject({ status: "superseded" });
    await expect(collaborationStore.getProposal("project-a", "mem_new")).resolves.toMatchObject({ state: "active" });
  });

  it("activates a merged proposal only after importing its validated default-branch entry", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const remoteMemory = sharedMemory();
    addPullRequestInspection(runner, mergedPullRequest());
    addFullRefreshCommands(runner, storageDir, [remoteMemory]);
    const { service, collaborationStore, memoryStore, refreshInferredRelationships } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.refreshBeforeRetrieval("project-a");

    expect(refreshInferredRelationships).toHaveBeenCalledTimes(1);
    expect(refreshInferredRelationships).toHaveBeenCalledWith("project-a");
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "active",
      review: { mergedAt: "2026-09-12T12:05:00.000Z", mergedCommit: mergeCommit },
    });

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({
      content: "Use standalone components.",
      source: { kind: "import", tool: "github" },
    });
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "review_merged", memoryId: "mem_1" }),
      expect.objectContaining({ type: "memory_imported", memoryId: "mem_1" }),
    ]));
  });

  it("keeps retrieval available when inferred-relationship refresh finds invalid stored JSON", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory()]);
    const { service, collaborationStore, diagnostics, refreshInferredRelationships } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    vi.mocked(refreshInferredRelationships).mockRejectedValueOnce(new OpenMembraneError({
      code: "STORAGE_INVALID_JSON",
      message: "Invalid JSON in relationship store.",
      safeMessage: "OpenMembrane could not read one of its local JSON store files.",
    }));

    await expect(service.refreshBeforeRetrieval("project-a")).resolves.toBeUndefined();
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
    expect(diagnostics.events).toContainEqual(expect.objectContaining({
      projectId: "project-a",
      severity: "warning",
      code: "STORAGE_INVALID_JSON",
      operation: "relationship_refresh",
    }));
  });

  it("keeps retrieval available when relationship-refresh diagnostics cannot be persisted", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory()]);
    const { service, collaborationStore, diagnostics, refreshInferredRelationships } = createService(storageDir, runner);
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    vi.mocked(refreshInferredRelationships).mockRejectedValueOnce(new OpenMembraneError({
      code: "STORAGE_INVALID_JSON",
      message: "Invalid JSON in relationship store.",
      safeMessage: "OpenMembrane could not read one of its local JSON store files.",
    }));
    vi.spyOn(diagnostics, "append").mockRejectedValueOnce(new Error("diagnostics store unavailable"));

    await expect(service.refreshBeforeRetrieval("project-a")).resolves.toBeUndefined();
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledWith(expect.stringContaining("Failed to persist relationship-refresh diagnostic"));
  });

  it("activates a merged approved proposal after importing its validated default-branch entry", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const remoteMemory = sharedMemory();
    addPullRequestInspection(runner, mergedPullRequest("APPROVED"));
    addFullRefreshCommands(runner, storageDir, [remoteMemory]);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.refreshBeforeRetrieval("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "active",
      review: { mergedAt: "2026-09-12T12:05:00.000Z", mergedCommit: mergeCommit },
    });
  });

  it("does not activate a merged proposal when its default-branch entry is absent", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPullRequestInspection(runner, mergedPullRequest());
    addFullRefreshCommands(runner, storageDir, []);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.refreshBeforeRetrieval("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toBeUndefined();
  });

  it("retains the checkpoint and retries a full snapshot before activating a merged proposal", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const file = remoteFile(sharedMemory());
    addRefreshTransport(runner, storageDir, ["{", manifest([{ id: "mem_1", contentHash: file.contentHash }])]);
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "merge-base", "--is-ancestor", mergeCommit, "abcdef0"], success());
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "show", `origin/main:${file.path}`], {
      exitCode: 0,
      stdout: file.content,
      stderr: "",
    });
    addPullRequestInspection(runner, mergedPullRequest());
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.refreshBeforeRetrieval("project-a");
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });

    await service.refreshBeforeRetrieval("project-a");

    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toMatchObject({ defaultBranchCommit: "abcdef0" });
    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ id: "mem_1" });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "active" });
  });

  it("quarantines a manifest hash mismatch without importing or activating a merged proposal", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const expected = remoteFile(sharedMemory());
    const altered = remoteFile(sharedMemory({ content: "Altered after manifest generation." }));
    addRefreshTransport(runner, storageDir, [manifest([{ id: "mem_1", contentHash: expected.contentHash }])]);
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "show", `origin/main:${altered.path}`], {
      exitCode: 0,
      stdout: altered.content,
      stderr: "",
    });
    addPullRequestInspection(runner, mergedPullRequest());
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toBeUndefined();
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "memory_quarantined", memoryId: "mem_1" }),
    ]));
  });

  it.each([
    ["with who closed it", { exitCode: 0, stdout: "octocat\n", stderr: "" }, "octocat"],
    ["when GitHub does not say who closed it", { exitCode: 0, stdout: "null\n", stderr: "" }, undefined],
    ["when the closer cannot be looked up", { exitCode: 1, stdout: "", stderr: "HTTP 502" }, undefined],
  ])("rejects a closed unmerged proposal %s", async (_, closer, closedBy) => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPullRequestInspection(runner, closedPullRequest());
    addPullRequestCloser(runner, closer);
    addFullRefreshCommands(runner, storageDir, []);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.refreshBeforeRetrieval("project-a");

    const proposal = await collaborationStore.getProposal("project-a", "mem_1");
    expect(proposal).toMatchObject({ state: "rejected", review: { closedAt: "2026-09-12T12:05:00.000Z" } });
    expect(proposal?.review?.closedBy).toBe(closedBy);
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "review_closed", memoryId: "mem_1" }),
    ]));
  });

  it("still refreshes local memories when the closure of a pull request cannot be recorded", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPullRequestInspection(runner, closedPullRequest());
    addPullRequestCloser(runner, { exitCode: 0, stdout: "octocat\n", stderr: "" });
    addFullRefreshCommands(runner, storageDir, []);
    const diagnostics = new InMemoryDiagnosticsLogStore();
    const { service, collaborationStore } = createService(storageDir, runner, diagnostics);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());
    vi.spyOn(collaborationStore, "appendEvent").mockRejectedValue(new Error("locked"));

    await expect(service.refreshBeforeRetrieval("project-a")).resolves.toBeUndefined();

    expect((await collaborationStore.getProposal("project-a", "mem_1"))?.state).toBe("proposed");
    await expect(diagnostics.list("project-a")).resolves.toMatchObject([{ code: "GITHUB_REVIEW_STATE_NOT_SAVED" }]);
  });

  it("preserves a conflict recorded during import when its pull request is closed", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPullRequestInspection(runner, closedPullRequest());
    addFullRefreshCommands(runner, storageDir, [sharedMemory({ content: "Remote value." })]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());
    await memoryStore.save(acceptedMemory({ content: "Last known good local value." }));

    await service.refreshBeforeRetrieval("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "conflict" });
  });

  it("retains a proposed record when GitHub reports requested changes", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPullRequestInspection(runner, changesRequestedPullRequest());
    addFullRefreshCommands(runner, storageDir, []);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.refreshBeforeRetrieval("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "review_changes_requested", memoryId: "mem_1" }),
    ]));
  });

  it("stops importing once the shared repository is no longer private", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const { service, collaborationStore, memoryStore, diagnostics } = createService(storageDir, withResponses(runner, (command) => {
      if (isRepositoryView(command)) return repositoryView({ isPrivate: false, defaultBranch: "main" });
      return command.args[2] === "fetch" ? success() : undefined;
    }));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory(), source: { kind: "import", tool: "github" } });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "active" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
    await expect(diagnostics.list("project-a")).resolves.toEqual([
      expect.objectContaining({ code: "GITHUB_REPOSITORY_NOT_PRIVATE" }),
    ]);
  });

  it("applies removals even when another shared record is quarantined", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory({ id: "mem_2", content: "token=super-secret" })]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory(), source: { kind: "import", tool: "github" } });
    await memoryStore.save({ ...acceptedMemory({ id: "mem_2" }), source: { kind: "import", tool: "github" } });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "superseded" });
    await expect(memoryStore.findById("project-a", "mem_2")).resolves.toMatchObject({ status: "active" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
  });

  it("keeps imported memories when the manifest lists one ID twice", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const { contentHash } = remoteFile(sharedMemory());
    addRefreshTransport(runner, storageDir, [manifest([{ id: "mem_1", contentHash }, { id: "mem_1", contentHash }])]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory({ id: "mem_2" }), source: { kind: "import", tool: "github" } });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_2")).resolves.toMatchObject({ status: "active" });
  });

  it("rejects a proposal with a scheduled retry once a refresh finds its pull request closed", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory({ id: "mem_2" })]);
    const { service, collaborationStore } = createService(storageDir, withResponses(runner, (command) =>
      command.args[1] === "view" ? closedPullRequest() : command.args[0] === "api" ? { exitCode: 0, stdout: "octocat\n", stderr: "" } : undefined));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    const proposal = existingOpenProposal();
    await collaborationStore.saveProposal({
      ...proposal,
      state: "sync_failed",
      retry: { status: "scheduled", attempts: 1, nextAttemptAt: "2026-09-12T11:00:00.000Z" },
    });

    await service.refreshBeforeRetrieval("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "rejected", retry: { status: "not_scheduled", attempts: 0 },
    });
    await expect(collaborationStore.listEvents("project-a")).resolves.toContainEqual(expect.objectContaining({
      type: "review_closed", reviewUrl: proposal.review!.url, closedBy: "octocat",
    }));
  });

  it("quarantines an invalid remote entry while importing valid peers", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const validMemory = sharedMemory();
    const invalidMemory = sharedMemory({ id: "mem_2", content: "token=super-secret" });
    addFullRefreshCommands(runner, storageDir, [validMemory, invalidMemory]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ id: "mem_1" });
    await expect(memoryStore.findById("project-a", "mem_2")).resolves.toBeUndefined();
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "memory_quarantined", memoryId: "mem_2" }),
    ]));
  });

  it("removes an active shared entry when it is deleted from the remote snapshot", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, []);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory(), source: { kind: "import", tool: "github" } });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "superseded" });
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "memory_removed", memoryId: "mem_1" }),
    ]));
  });

  it("fully rebuilds and removes an imported memory when a changed manifest no longer declares it", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addRefreshTransport(runner, storageDir, [manifest([])]);
    runner.respond(
      "git",
      [
        "-C", githubProjectConfig(storageDir).checkoutPath, "diff", "--name-status", "1234567", "abcdef0", "--",
        ".openmembrane/manifest.json", ".openmembrane/memories",
      ],
      { exitCode: 0, stdout: "M\t.openmembrane/manifest.json\nD\t.openmembrane/memories/mem_1.json", stderr: "" },
    );
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveCheckpoint({ projectId: "project-a", defaultBranchCommit: "1234567", syncedAt: configuredAt });
    await memoryStore.save({ ...acceptedMemory(), source: { kind: "import", tool: "github" } });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "superseded" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toMatchObject({ defaultBranchCommit: "abcdef0" });
  });

  it("quarantines a manifest-declared memory whose file is missing without advancing the checkpoint", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const remoteMemory = remoteFile(sharedMemory());
    addRefreshTransport(runner, storageDir, [manifest([{ id: "mem_1", contentHash: remoteMemory.contentHash }])]);
    runner.respond(
      "git",
      [
        "-C", githubProjectConfig(storageDir).checkoutPath, "diff", "--name-status", "1234567", "abcdef0", "--",
        ".openmembrane/manifest.json", ".openmembrane/memories",
      ],
      { exitCode: 0, stdout: "D\t.openmembrane/memories/mem_1.json", stderr: "" },
    );
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "show", `origin/main:${remoteMemory.path}`], {
      exitCode: 1,
      stdout: "",
      stderr: "not found",
    });
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveCheckpoint({ projectId: "project-a", defaultBranchCommit: "1234567", syncedAt: configuredAt });
    await memoryStore.save({ ...acceptedMemory(), source: { kind: "import", tool: "github" } });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "active" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toMatchObject({ defaultBranchCommit: "1234567" });
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "memory_quarantined", memoryId: "mem_1" }),
    ]));
  });

  it("activates a merged supersession only after the default-branch removal is reconciled", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPullRequestInspection(runner, mergedPullRequest());
    addFullRefreshCommands(runner, storageDir, []);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory(), source: { kind: "import", tool: "github" } });
    await collaborationStore.saveProposal({ ...existingOpenProposal(), operation: "remove" } as CollaborationProposal);

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "superseded" });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "active", operation: "remove" });
  });

  it("activates a merged removal on a later refresh when its first check timed out", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [], 2);
    const views = [{ exitCode: -1, stdout: "", stderr: "", errorCode: "ETIMEDOUT" }, mergedPullRequest()];
    const { service, collaborationStore, memoryStore } = createService(storageDir, withResponses(runner, (command) =>
      command.args[0] === "pr" && command.args[1] === "view" ? views.shift() : undefined));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save({ ...acceptedMemory(), source: { kind: "import", tool: "github" } });
    await collaborationStore.saveProposal({ ...existingOpenProposal(), operation: "remove" });

    await service.refreshBeforeRetrieval("project-a");
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
    await service.refreshBeforeRetrieval("project-a");
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "active" });
  });

  it("stops checking proposals after comparing a merge commit times out", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory(), sharedMemory({ id: "mem_2" })]);
    let comparisons = 0;
    const { service, collaborationStore } = createService(storageDir, withResponses(runner, (command) => {
      if (command.args[0] === "pr" && command.args[1] === "view") return mergedPullRequest();
      if (!command.args.includes("merge-base")) return undefined;
      comparisons += 1;
      return { exitCode: -1, stdout: "", stderr: "", errorCode: "ETIMEDOUT" };
    }));
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    const proposal = existingOpenProposal();
    await collaborationStore.saveProposal(proposal);
    await collaborationStore.saveProposal({ ...proposal, memory: { ...proposal.memory, id: "mem_2" } });

    await service.refreshBeforeRetrieval("project-a");

    expect(comparisons).toBe(1);
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
  });

  it("publishes and imports a second proposal for the same memory in a real Git repository", async () => {
    const storageDir = await createStorageDir();
    const { checkoutPath } = githubProjectConfig(storageDir);
    const remote = join(storageDir, "remote");
    const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
    const git = (...args: string[]): string =>
      execFileSync("git", [...identity, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "--quiet", remote);
    const emptyTree = execFileSync("git", ["-C", remote, "mktree"], { encoding: "utf8", input: "" }).trim();
    git("-C", remote, "update-ref", "refs/heads/main", git("-C", remote, "commit-tree", emptyTree, "-m", "initial").trim());
    git("clone", "--quiet", "--branch", "main", remote, checkoutPath);

    let mergedAs: string | undefined;
    let closed = false;
    let pullRequests = 0;
    let minute = 0;
    const runner: CommandRunner = {
      run: async ({ executable, args }) => {
        if (executable === "git") {
          try {
            return { exitCode: 0, stdout: git(...args), stderr: "" };
          } catch {
            return { exitCode: 1, stdout: "", stderr: "" };
          }
        }
        if (args[0] === "repo") return repositoryView({ isPrivate: true });
        if (args[1] === "list") return noOpenPullRequest();
        if (args[1] === "create") {
          pullRequests += 1;
          return { exitCode: 0, stdout: `https://github.example.test/team/project-memory/pull/${pullRequests}`, stderr: "" };
        }
        if (args[0] === "api") return { exitCode: 0, stdout: "octocat\n", stderr: "" };
        if (closed) return closedPullRequest();
        return pullRequestView(mergedAs === undefined ? { state: "OPEN" } : { state: "MERGED", mergeCommit: mergedAs });
      },
    };
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner, undefined, () =>
      new Date(Date.parse(configuredAt) + (minute += 1) * 60_000).toISOString());
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    const branchTip = async (): Promise<string> =>
      git("-C", remote, "rev-parse", (await collaborationStore.getProposal("project-a", "mem_1"))!.review!.branch).trim();

    await expect(service.publishAcceptedMemory(acceptedMemory())).resolves.toMatchObject({ kind: "published" });
    // A squash merge leaves the proposal branch outside the history of the default branch.
    mergedAs = git("-C", remote, "commit-tree", `${await branchTip()}^{tree}`, "-p", "main", "-m", "squashed").trim();
    git("-C", remote, "update-ref", "refs/heads/main", mergedAs);
    await service.refreshBeforeRetrieval("project-a");
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "active" });

    mergedAs = undefined;
    await expect(service.updateProposal(acceptedMemory(), acceptedMemory({ content: "Use signals." }))).resolves.toMatchObject({ kind: "published" });

    // GitHub reports the merge, but it happened after the default branch was fetched.
    mergedAs = await branchTip();
    await service.refreshBeforeRetrieval("project-a");
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });

    git("-C", remote, "update-ref", "refs/heads/main", mergedAs);
    await service.refreshBeforeRetrieval("project-a");
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "active" });
    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ content: "Use signals." });

    mergedAs = undefined;
    await expect(service.updateProposal(acceptedMemory({ content: "Use signals." }), acceptedMemory({ content: "Use stores." }))).resolves.toMatchObject({ kind: "published" });
    closed = true;
    await service.refreshBeforeRetrieval("project-a");
    const rejected = await collaborationStore.getProposal("project-a", "mem_1");
    expect(rejected).toMatchObject({ state: "rejected", review: { id: "3", closedBy: "octocat" } });
    await service.refreshBeforeRetrieval("project-a");
    expect(pullRequests).toBe(3);

    const proposedAgain = await service.updateProposal(acceptedMemory({ content: "Use signals." }), acceptedMemory({ content: "Use stores." }));
    expect(proposedAgain).toMatchObject({ kind: "published", proposal: { state: "proposed", review: { id: "4" } } });
    if (proposedAgain.kind !== "published") return;
    expect(proposedAgain.proposal.review).not.toHaveProperty("closedAt");
    expect(proposedAgain.proposal.review?.branch).not.toBe(rejected?.review?.branch);
  }, 60_000);

  it("records a conflict without overwriting a locally active last-known-good entry", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory({ content: "Remote value." })]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save(acceptedMemory({ content: "Last known good local value." }));

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ content: "Last known good local value." });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "conflict" });
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "memory_conflicted", memoryId: "mem_1" }),
    ]));
  });

  it("preserves proposal review, retry, timestamps, and proposed snapshot when recording a conflict", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory({ content: "Remote value." })]);
    addPullRequestInspection(runner, pullRequestView({ state: "OPEN" }));
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal({
      ...existingOpenProposal(),
      retry: { status: "scheduled", attempts: 2, lastAttemptAt: "2026-09-12T12:01:00.000Z", nextAttemptAt: "2026-09-12T12:03:00.000Z", failureCode: "GITHUB_PUBLICATION_FAILED" },
      createdAt: "2026-09-12T11:00:00.000Z",
    });
    await memoryStore.save(acceptedMemory({ content: "Last known good local value." }));

    await service.refreshBeforeRetrieval("project-a");

    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({
      state: "conflict",
      memory: { content: "Use an old frontend pattern." },
      review: { id: "42", branch: "openmembrane/memory/mem_1" },
      retry: { status: "scheduled", attempts: 2, nextAttemptAt: "2026-09-12T12:03:00.000Z" },
      createdAt: "2026-09-12T11:00:00.000Z",
      updatedAt: configuredAt,
    });
  });

  it("preserves conflict state when a merged proposal diverges from local active content", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addPullRequestInspection(runner, mergedPullRequest());
    addFullRefreshCommands(runner, storageDir, [sharedMemory({ content: "Remote value." })]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveProposal(existingOpenProposal());
    await memoryStore.save(acceptedMemory({ content: "Last known good local value." }));

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ content: "Last known good local value." });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "conflict" });
  });

  it("quarantines duplicate manifest IDs deterministically before importing peers", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const duplicate = remoteFile(sharedMemory());
    const peer = remoteFile(sharedMemory({ id: "mem_2", content: "Peer memory." }));
    addRefreshTransport(runner, storageDir, [manifest([
      { id: "mem_1", contentHash: duplicate.contentHash },
      { id: "mem_1", contentHash: duplicate.contentHash },
      { id: "mem_2", contentHash: peer.contentHash },
    ])]);
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "show", `origin/main:${peer.path}`], {
      exitCode: 0,
      stdout: peer.content,
      stderr: "",
    });
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toBeUndefined();
    await expect(memoryStore.findById("project-a", "mem_2")).resolves.toMatchObject({ id: "mem_2" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
    await expect(collaborationStore.listEvents("project-a")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "memory_quarantined", memoryId: "mem_1" }),
    ]));
  });

  it("keeps a memory when the manifest lists it under a malformed ID", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const shared = remoteFile(sharedMemory());
    addRefreshTransport(runner, storageDir, [manifest([{ id: "mem_1/", contentHash: shared.contentHash }])]);
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "show", "origin/main:.openmembrane/memories/mem_1/.json"], {
      exitCode: 1, stdout: "", stderr: "",
    });
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await memoryStore.save(acceptedMemory({ source: { kind: "import", tool: "github" } }));

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ status: "active" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toBeUndefined();
  });

  it("uses only read-only GitHub operations before retrieval", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory()]);
    const { service, collaborationStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));

    await service.refreshBeforeRetrieval("project-a");

    expect(runner.commands.filter((command) => command.executable === "gh" && ["create", "edit"].includes(command.args[1] ?? ""))).toEqual([]);
    expect(runner.commands.filter((command) => command.executable === "git" && ["add", "commit", "push", "checkout"].includes(command.args[2] ?? ""))).toEqual([]);
  });

  it("imports only changed entries after a valid checkpoint", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addIncrementalRefreshCommands(runner, storageDir, "1234567", [sharedMemory()]);
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveCheckpoint({ projectId: "project-a", defaultBranchCommit: "1234567", syncedAt: configuredAt });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ id: "mem_1" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toMatchObject({ defaultBranchCommit: "abcdef0" });
  });

  it("rebuilds every entry when a changed manifest corrupts an unchanged merged memory hash", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    const memoryA = remoteFile(sharedMemory());
    const memoryB = remoteFile(sharedMemory({ id: "mem_2", content: "Changed memory B." }));
    addRefreshTransport(runner, storageDir, [manifest([
      { id: "mem_1", contentHash: "0".repeat(64) },
      { id: "mem_2", contentHash: memoryB.contentHash },
    ])]);
    runner.respond(
      "git",
      [
        "-C", githubProjectConfig(storageDir).checkoutPath, "diff", "--name-status", "1234567", "abcdef0", "--",
        ".openmembrane/manifest.json", ".openmembrane/memories",
      ],
      { exitCode: 0, stdout: "M\t.openmembrane/manifest.json\nM\t.openmembrane/memories/mem_2.json", stderr: "" },
    );
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "show", `origin/main:${memoryA.path}`], {
      exitCode: 0,
      stdout: memoryA.content,
      stderr: "",
    });
    runner.respond("git", ["-C", githubProjectConfig(storageDir).checkoutPath, "show", `origin/main:${memoryB.path}`], {
      exitCode: 0,
      stdout: memoryB.content,
      stderr: "",
    });
    addPullRequestInspection(runner, mergedPullRequest());
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveCheckpoint({ projectId: "project-a", defaultBranchCommit: "1234567", syncedAt: configuredAt });
    await collaborationStore.saveProposal(existingOpenProposal());

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toBeUndefined();
    await expect(memoryStore.findById("project-a", "mem_2")).resolves.toMatchObject({ id: "mem_2" });
    await expect(collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
    await expect(collaborationStore.getCheckpoint("project-a")).resolves.toMatchObject({ defaultBranchCommit: "1234567" });
  });

  it("rebuilds from the full validated snapshot when checkpoint history cannot be inspected", async () => {
    const storageDir = await createStorageDir();
    const runner = new ExpectedCommandRunner();
    addFullRefreshCommands(runner, storageDir, [sharedMemory()]);
    runner.respond(
      "git",
      [
        "-C", githubProjectConfig(storageDir).checkoutPath, "diff", "--name-status", "1234567", "abcdef0", "--",
        ".openmembrane/manifest.json", ".openmembrane/memories",
      ],
      { exitCode: 128, stdout: "", stderr: "invalid revision range" },
    );
    const { service, collaborationStore, memoryStore } = createService(storageDir, runner);
    await collaborationStore.saveProjectConfig(githubProjectConfig(storageDir));
    await collaborationStore.saveCheckpoint({ projectId: "project-a", defaultBranchCommit: "1234567", syncedAt: configuredAt });

    await service.refreshBeforeRetrieval("project-a");

    await expect(memoryStore.findById("project-a", "mem_1")).resolves.toMatchObject({ id: "mem_1" });
  });
});
