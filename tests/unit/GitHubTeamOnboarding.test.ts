import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiagnosticEvent, DiagnosticsLogStore } from "@openmembrane/core";
import { JsonCollaborationStore, JsonMemoryStore } from "@openmembrane/storage";
import { GitHubCli, type Command, type CommandResult, type CommandRunner } from "../../packages/service/src/collaboration/GitHubCli";
import { GitHubTeamService } from "../../packages/service/src/collaboration/GitHubTeamService";
import { parseRepositoryReference } from "../../packages/service/src/collaboration/GitHubTeamOnboarding";
import { entry } from "./helpers";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface FakeRepository {
  nameWithOwner: string;
  isPrivate?: boolean;
  isArchived?: boolean;
  isEmpty?: boolean;
  viewerPermission?: string;
  projectFile?: string;
}

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr: string): CommandResult => ({ exitCode: 1, stdout: "", stderr });

class OnboardingRunner implements CommandRunner {
  readonly commands: Command[] = [];
  ghMissing = false;
  authenticated = true;
  listResult: CommandResult | undefined;
  viewFailure: string | undefined;
  repositories = new Map<string, FakeRepository>();
  readonly clones = new Map<string, string>();

  add(repository: FakeRepository): void {
    this.repositories.set(repository.nameWithOwner.toLowerCase(), repository);
  }

  async run(command: Command): Promise<CommandResult> {
    this.commands.push(command);
    const { executable, args } = command;
    if (executable === "gh") {
      if (this.ghMissing) return { exitCode: -1, stdout: "", stderr: "", errorCode: "ENOENT" };
      if (args[0] === "--version") return ok("gh version 2.60.0 (2024-10-01)\nhttps://github.com/cli/cli\n");
      if (args[0] === "auth") return this.authenticated ? ok() : fail("You are not logged into any GitHub hosts.");
      if (args[0] === "api" && args[1] === "--hostname" && args[2] === "github.com" && args[3] === "user") return ok("octocat\n");
      if (args[0] === "api" && args[1] === "--hostname" && args[2] === "github.com" && args[5] === "user/repos") return this.listResult ?? ok("[]");
      if (args[0] === "repo" && args[1] === "view") {
        if (this.viewFailure) return fail(this.viewFailure);
        const nameWithOwner = args[2]!.replace(/^github\.com\//, "");
        const repository = this.repositories.get(nameWithOwner.toLowerCase());
        if (!repository) return fail("GraphQL: Could not resolve to a Repository");
        return ok(JSON.stringify({
          nameWithOwner: repository.nameWithOwner,
          isPrivate: repository.isPrivate ?? true,
          isArchived: repository.isArchived ?? false,
          isEmpty: repository.isEmpty ?? true,
          viewerPermission: repository.viewerPermission ?? "WRITE",
          defaultBranchRef: repository.isEmpty === false ? { name: "main" } : null,
          url: `https://github.com/${repository.nameWithOwner}`,
        }));
      }
      if (args[0] === "api" && args[1] === "--hostname" && args[2] === "github.com" && args[3]?.startsWith("repos/")) {
        const nameWithOwner = args[3].split("/").slice(1, 3).join("/");
        const file = this.repositories.get(nameWithOwner.toLowerCase())?.projectFile;
        return file === undefined ? fail("gh: Not Found (HTTP 404)") : ok(file);
      }
    }
    if (executable === "git") {
      if (args[0] === "--version") return ok("git version 2.45.0\n");
      if (args[0] === "clone") {
        const path = args[args.length - 1]!;
        await mkdir(path, { recursive: true });
        this.clones.set(path, args[args.length - 2]!);
        return ok();
      }
      if (args[2] === "remote") {
        const url = this.clones.get(args[1]!);
        return url === undefined ? fail("not a git repository") : ok(`${url}\n`);
      }
      if (args[2] === "ls-remote") {
        const url = this.clones.get(args[1]!) ?? "";
        const repository = this.repositories.get(url.replace("https://github.com/", "").toLowerCase());
        return ok(repository?.isEmpty === false ? `${"a".repeat(40)}\trefs/heads/main\n` : "");
      }
      if (args[2] === "fetch") return ok();
      if (args[2] === "show") {
        const url = this.clones.get(args[1]!) ?? "";
        const file = this.repositories.get(url.replace("https://github.com/", "").toLowerCase())?.projectFile;
        return file === undefined ? fail("path does not exist") : ok(file);
      }
    }
    throw new Error(`Unexpected command: ${executable} ${args.join(" ")}`);
  }
}

class Diagnostics implements DiagnosticsLogStore {
  readonly events: DiagnosticEvent[] = [];
  async append(event: DiagnosticEvent): Promise<void> { this.events.push(event); }
  async list(projectId: string): Promise<DiagnosticEvent[]> { return this.events.filter((event) => event.projectId === projectId); }
}

async function setup() {
  const storageDir = await mkdtemp(join(tmpdir(), "openmembrane-onboarding-"));
  tempDirs.push(storageDir);
  const runner = new OnboardingRunner();
  const collaborationStore = new JsonCollaborationStore(storageDir);
  const diagnostics = new Diagnostics();
  const memoryStore = new JsonMemoryStore(storageDir);
  const service = new GitHubTeamService({
    collaborationStore,
    memoryStore,
    diagnosticsLogStore: diagnostics,
    github: new GitHubCli(runner),
    storageDir,
    refreshInferredRelationships: vi.fn(async () => []),
    now: () => "2026-09-12T12:00:00.000Z",
  });
  return { runner, service, collaborationStore, memoryStore, diagnostics, storageDir };
}

const projectFile = (projectId: string) => `${JSON.stringify({ schemaVersion: 1, projectId, defaultBranch: "main" })}\n`;
const repo = (owner: string, name: string) => ({ host: "github.com", owner, name });

describe("parseRepositoryReference", () => {
  it.each([
    ["team/memory", repo("team", "memory")],
    ["  https://github.com/team/memory.git ", repo("team", "memory")],
    ["https://github.com/team/memory/", repo("team", "memory")],
  ])("accepts %s", (text, expected) => {
    expect(parseRepositoryReference(text)).toEqual(expected);
  });

  it.each(["team", "team/memory/extra", "https://gitlab.com/team/memory", "http://github.com/team/memory", "https://github.com/team/memory?x=1", "-team/memory"])(
    "rejects %s",
    (text) => {
      expect(parseRepositoryReference(text)).toBeUndefined();
    },
  );
});

describe("GitHub Team onboarding", () => {
  it("reports prerequisites, account, and unresolved proposals without token data", async () => {
    const { runner, service } = await setup();
    const status = await service.inspectOnboarding("project-a");
    expect(status).toEqual({
      host: "github.com",
      projectId: "project-a",
      gh: { available: true, version: "gh version 2.60.0 (2024-10-01)" },
      git: { available: true, version: "git version 2.45.0" },
      authenticated: true,
      account: "octocat",
      unresolvedProposals: 0,
      loginCommand: "gh auth login --hostname github.com --web",
    });
    expect(runner.commands.some((command) => command.args.includes("token"))).toBe(false);

    runner.authenticated = false;
    expect(await service.inspectOnboarding("project-a")).toMatchObject({ authenticated: false });
    expect((await service.inspectOnboarding("project-a")).account).toBeUndefined();
    runner.ghMissing = true;
    expect(await service.inspectOnboarding("project-a")).toMatchObject({ gh: { available: false }, authenticated: false });
  });

  it("lists private repositories page by page and filters by query", async () => {
    const { runner, service } = await setup();
    const page = Array.from({ length: 100 }, (_, index) => ({
      owner: { login: "team" }, name: `repo-${index}`, private: index !== 1, archived: index === 2, permissions: { push: index !== 3 },
    }));
    runner.listResult = ok(JSON.stringify(page));
    const first = await service.listRepositories({});
    expect(first).toMatchObject({ kind: "listed", page: 1, nextPage: 2, complete: false });
    if (first.kind !== "listed") throw new Error("expected listed");
    expect(first.repositories).toHaveLength(99);
    expect(first.repositories[1]).toEqual({ owner: "team", name: "repo-2", archived: true, canPush: true });
    expect(first.repositories[2]).toEqual({ owner: "team", name: "repo-3", archived: false, canPush: false });

    runner.listResult = ok(JSON.stringify(page.slice(0, 10)));
    const filtered = await service.listRepositories({ query: "REPO-0", page: 2 });
    expect(filtered).toEqual({ kind: "listed", page: 2, complete: true, repositories: [{ owner: "team", name: "repo-0", archived: false, canPush: true }] });
    expect(runner.commands.at(-1)!.args).toContain("page=2");
  });

  it.each([
    [fail("API rate limit exceeded for user (HTTP 403)"), "GITHUB_RATE_LIMITED"],
    [fail("HTTP 401: Bad credentials"), "GITHUB_AUTH_REQUIRED"],
    [fail("unexpected failure"), "GITHUB_REPOSITORY_LIST_FAILED"],
    [ok("not json"), "GITHUB_REPOSITORY_LIST_FAILED"],
  ])("maps repository list failures to %#", async (result, code) => {
    const { runner, service } = await setup();
    runner.listResult = result;
    expect(await service.listRepositories({})).toMatchObject({ kind: "rejected", code });
  });

  it.each([
    [{ nameWithOwner: "team/memory", isPrivate: false }, "GITHUB_REPOSITORY_NOT_PRIVATE"],
    [{ nameWithOwner: "team/memory", isArchived: true }, "GITHUB_REPOSITORY_ARCHIVED"],
    [{ nameWithOwner: "team/memory", viewerPermission: "READ" }, "GITHUB_REPOSITORY_READ_ONLY"],
    [{ nameWithOwner: "team/memory", isEmpty: false }, "GITHUB_REPOSITORY_NOT_EMPTY"],
    [{ nameWithOwner: "team/memory", isEmpty: false, projectFile: "{\"schemaVersion\":9}" }, "GITHUB_REPOSITORY_INCOMPATIBLE"],
  ] as const)("rejects unusable repositories (%#)", async (repository, code) => {
    const { runner, service } = await setup();
    runner.add(repository);
    expect(await service.validateRepository("project-a", repo("team", "memory"))).toMatchObject({ kind: "invalid", code });
  });

  it("distinguishes a project ID mismatch from incompatible metadata", async () => {
    const { runner, service } = await setup();
    runner.add({ nameWithOwner: "team/memory", isEmpty: false, projectFile: projectFile("other-project") });
    const result = await service.validateRepository("project-a", repo("team", "memory"));
    expect(result).toMatchObject({
      kind: "invalid", code: "GITHUB_PROJECT_ID_MISMATCH", localProjectId: "project-a", repositoryProjectId: "other-project",
    });
    expect(result.kind === "invalid" && result.message).toContain("\"other-project\"");
    expect(result.kind === "invalid" && result.message).not.toMatch(/openmembrane team|--project other-project/);
  });

  it("treats a blank repository project ID as incompatible metadata", async () => {
    const { runner, service } = await setup();
    runner.add({ nameWithOwner: "team/memory", isEmpty: false, projectFile: projectFile("  ") });
    expect(await service.validateRepository("project-a", repo("team", "memory"))).toMatchObject({
      kind: "invalid", code: "GITHUB_REPOSITORY_INCOMPATIBLE",
    });
  });

  it("reports unavailable and rate-limited validation separately", async () => {
    const { runner, service } = await setup();
    expect(await service.validateRepository("project-a", repo("team", "missing"))).toMatchObject({ code: "GITHUB_REPOSITORY_UNAVAILABLE" });
    runner.viewFailure = "API rate limit exceeded";
    expect(await service.validateRepository("project-a", repo("team", "memory"))).toMatchObject({ code: "GITHUB_RATE_LIMITED" });
  });

  it("accepts empty and initialized repositories using GitHub's canonical name", async () => {
    const { runner, service } = await setup();
    runner.add({ nameWithOwner: "Team/Memory" });
    runner.add({ nameWithOwner: "team/initialized", isEmpty: false, projectFile: projectFile("project-a") });
    expect(await service.validateRepository("project-a", repo("team", "memory"))).toEqual({
      kind: "valid", state: "empty", repository: { host: "github.com", owner: "Team", name: "Memory", defaultBranch: "main" },
    });
    expect(await service.validateRepository("project-a", repo("team", "initialized"))).toMatchObject({ kind: "valid", state: "initialized" });
  });
});

describe("GitHub Team guided connect", () => {
  it("connects, is idempotent, and reports initialization state", async () => {
    const { runner, service, collaborationStore } = await setup();
    runner.add({ nameWithOwner: "team/memory" });
    const connected = await service.connect({ projectId: "project-a", repository: repo("team", "memory") });
    expect(connected).toMatchObject({ kind: "connected", config: { mode: "github_team", repositoryInitialized: false } });
    expect(await service.connect({ projectId: "project-a", repository: repo("TEAM", "memory") })).toMatchObject({ kind: "unchanged" });
    expect(runner.commands.filter((command) => command.args[0] === "clone")).toHaveLength(1);
    expect(await service.inspectOnboarding("project-a")).toMatchObject({
      connection: { repository: { owner: "team", name: "memory" }, repositoryInitialized: false },
    });
    expect(await collaborationStore.getProjectConfig("project-a")).toMatchObject({ repository: { owner: "team", name: "memory" } });
  });

  it("refreshes a stale connection when the same repository was initialized since connecting", async () => {
    const { runner, service } = await setup();
    runner.add({ nameWithOwner: "team/memory" });
    const first = await service.connect({ projectId: "project-a", repository: repo("team", "memory") });
    expect(first).toMatchObject({ kind: "connected", config: { repositoryInitialized: false } });

    runner.add({ nameWithOwner: "team/memory", isEmpty: false, projectFile: projectFile("project-a") });
    const refreshed = await service.connect({ projectId: "project-a", repository: repo("team", "memory") });
    expect(refreshed).toMatchObject({ kind: "unchanged", config: { repositoryInitialized: true } });
    if (first.kind !== "connected" || refreshed.kind !== "unchanged") throw new Error("unexpected result");
    expect(refreshed.config.createdAt).toBe(first.config.createdAt);
    expect(refreshed.config.checkoutPath).toBe(first.config.checkoutPath);
    expect(runner.commands.some((command) => command.args[2] === "fetch")).toBe(true);
    expect(await service.inspectOnboarding("project-a")).toMatchObject({ connection: { repositoryInitialized: true } });
  });

  it("replaces an unusable checkout on reconnect without touching a stored path outside local storage", async () => {
    const { runner, service, collaborationStore, storageDir } = await setup();
    runner.add({ nameWithOwner: "team/memory" });
    const first = await service.connect({ projectId: "project-a", repository: repo("team", "memory") });
    if (first.kind !== "connected") throw new Error("expected connected");
    const outside = await mkdtemp(join(tmpdir(), "openmembrane-outside-"));
    tempDirs.push(outside);
    await collaborationStore.saveProjectConfig({ ...first.config, checkoutPath: outside });
    runner.clones.clear();

    const repaired = await service.connect({ projectId: "project-a", repository: repo("team", "memory") });
    if (repaired.kind !== "unchanged") throw new Error("expected unchanged");
    expect(repaired.config.checkoutPath.startsWith(join(storageDir, "collaboration", "repos", "project-a."))).toBe(true);
    await expect(stat(first.config.checkoutPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(outside)).isDirectory()).toBe(true);
  });

  it("revalidates before saving and keeps prior state on rejection", async () => {
    const { runner, service, collaborationStore, diagnostics } = await setup();
    runner.add({ nameWithOwner: "team/memory", isPrivate: false });
    expect(await service.connect({ projectId: "project-a", repository: repo("team", "memory") })).toMatchObject({
      kind: "rejected", code: "GITHUB_REPOSITORY_NOT_PRIVATE",
    });
    expect(await collaborationStore.getProjectConfig("project-a")).toBeUndefined();
    expect(diagnostics.events).toEqual([expect.objectContaining({ operation: "connect_github_team", code: "GITHUB_REPOSITORY_NOT_PRIVATE" })]);

    runner.authenticated = false;
    expect(await service.connect({ projectId: "project-a", repository: repo("team", "memory") })).toMatchObject({ code: "GITHUB_AUTH_REQUIRED" });
    expect(await service.connect({ projectId: "project-a", repository: { host: "github.example.test", owner: "team", name: "memory" } }))
      .toMatchObject({ code: "GITHUB_CONFIGURATION_INVALID" });
  });

  it("requires confirmation and no unresolved proposals before replacing a repository", async () => {
    const { runner, service, collaborationStore, memoryStore, storageDir } = await setup();
    runner.add({ nameWithOwner: "team/memory" });
    runner.add({ nameWithOwner: "team/other" });
    await service.connect({ projectId: "project-a", repository: repo("team", "memory") });
    const original = await collaborationStore.getProjectConfig("project-a");

    expect(await service.connect({ projectId: "project-a", repository: repo("team", "other") })).toMatchObject({
      kind: "rejected", code: "GITHUB_REPLACE_CONFIRMATION_REQUIRED",
    });
    await collaborationStore.saveProposal({
      projectId: "project-a", memoryId: "mem_1", state: "proposed",
      memory: { id: "mem_1", projectId: "project-a", content: "Run tests.", type: "testing_rule", scope: "project", confidence: "high", tags: [], createdAt: "2026-09-12", updatedAt: "2026-09-12", status: "active" },
      createdAt: "2026-09-12", updatedAt: "2026-09-12",
    } as never);
    expect(await service.connect({ projectId: "project-a", repository: repo("team", "other"), confirmReplace: true })).toMatchObject({
      kind: "rejected", code: "GITHUB_UNRESOLVED_PROPOSALS",
    });
    expect(await collaborationStore.getProjectConfig("project-a")).toEqual(original);

    await collaborationStore.saveProposal({ ...(await collaborationStore.getProposal("project-a", "mem_1"))!, state: "active" });
    const memory = { projectId: "project-a" } as const;
    await memoryStore.save(entry({ ...memory, id: "mem_imported", content: "Shared rule.", source: { kind: "import", tool: "github" } }));
    await memoryStore.save(entry({ ...memory, id: "mem_local", content: "Local rule." }));
    await collaborationStore.saveCheckpoint({ projectId: "project-a", defaultBranchCommit: "a".repeat(40), syncedAt: "2026-09-12" });
    const replaced = await service.connect({ projectId: "project-a", repository: repo("team", "other"), confirmReplace: true });
    expect(replaced).toMatchObject({ kind: "connected", config: { repository: { name: "other" } } });
    if (replaced.kind !== "connected") throw new Error("expected connected");
    expect(replaced.config.checkoutPath).not.toBe(original!.checkoutPath);
    expect(replaced.config.checkoutPath.startsWith(join(storageDir, "collaboration", "repos", "project-a."))).toBe(true);
    await expect(stat(original!.checkoutPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await memoryStore.list("project-a")).map((entry) => entry.id)).toEqual(["mem_local"]);
    expect(await collaborationStore.getCheckpoint("project-a")).toBeUndefined();
    expect((await collaborationStore.listEvents("project-a")).filter((event) => event.type === "memory_removed"))
      .toEqual([expect.objectContaining({ memoryId: "mem_imported" })]);
  });

  it("keeps the previous connection and checkout when replacement cleanup fails, and a retry completes it", async () => {
    const { runner, service, collaborationStore, memoryStore } = await setup();
    runner.add({ nameWithOwner: "team/memory" });
    runner.add({ nameWithOwner: "team/other" });
    await service.connect({ projectId: "project-a", repository: repo("team", "memory") });
    const original = await collaborationStore.getProjectConfig("project-a");
    await memoryStore.save(entry({ projectId: "project-a", id: "mem_imported", content: "Shared rule.", source: { kind: "import", tool: "github" } }));
    const supersede = vi.spyOn(memoryStore, "supersede").mockRejectedValueOnce(new Error("disk full"));

    await expect(service.connect({ projectId: "project-a", repository: repo("team", "other"), confirmReplace: true })).rejects.toThrow("disk full");
    expect(await collaborationStore.getProjectConfig("project-a")).toEqual(original);
    expect((await stat(original!.checkoutPath)).isDirectory()).toBe(true);

    supersede.mockRestore();
    expect(await service.connect({ projectId: "project-a", repository: repo("team", "other"), confirmReplace: true }))
      .toMatchObject({ kind: "connected", config: { repository: { name: "other" } } });
    expect(await memoryStore.list("project-a")).toEqual([]);
    await expect(stat(original!.checkoutPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
