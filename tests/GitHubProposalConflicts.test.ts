import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CollaborationProjectConfig, MemoryEntry } from "@openmembrane/core";
import { memoryMutationResponseSchema } from "@openmembrane/protocol";
import { JsonCollaborationStore, JsonDiagnosticsLogStore, JsonMemoryStore } from "@openmembrane/storage";
import { GitHubCli, type CommandResult } from "../packages/service/src/collaboration/GitHubCli";
import { createMemoryFile, sharedMemoryContentHash } from "../packages/service/src/collaboration/GitHubRepository";
import { GitHubTeamService } from "../packages/service/src/collaboration/GitHubTeamService";
import { entry } from "./unit/helpers";

const startedAt = "2026-09-12T12:00:00.000Z";
const url = "https://github.example.test/team/project-memory";
const firstBranch = "openmembrane/memory/mem_1";
const secondBranch = "openmembrane/memory/mem_2";
const firstFile = ".openmembrane/memories/mem_1.json";
const secondFile = ".openmembrane/memories/mem_2.json";
const manifest = ".openmembrane/manifest.json";
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true, maxRetries: 5 })));
});

function memory(id: string, content: string): MemoryEntry {
  return entry({
    id, projectId: "project-a", content, status: "active", sensitivity: "internal",
    createdAt: startedAt, updatedAt: startedAt, approvedAt: startedAt,
  });
}

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
const failed: CommandResult = { exitCode: 1, stdout: "", stderr: "" };

/** Runs real Git against a local remote and answers `gh` from the state of that remote. */
async function setUp(options: { empty?: boolean } = {}) {
  const storageDir = await mkdtemp(join(tmpdir(), "openmembrane-proposal-conflicts-"));
  tempDirs.push(storageDir);
  const remote = join(storageDir, "remote");
  const checkoutPath = join(storageDir, "collaboration", "repos", "project-a");
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
  const git = (...args: string[]): string =>
    execFileSync("git", [...identity, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const onRemote = (...args: string[]): string => git("-C", remote, ...args).trim();
  git("init", "--quiet", remote);
  // The remote must not have a checked-out branch that a push would have to update.
  onRemote("symbolic-ref", "HEAD", "refs/heads/unused");
  if (!options.empty) {
    const tree = execFileSync("git", ["-C", remote, "mktree"], { encoding: "utf8", input: "" }).trim();
    onRemote("update-ref", "refs/heads/main", onRemote("commit-tree", tree, "-m", "initial"));
  }
  git("clone", "--quiet", remote, checkoutPath);

  const succeeds = (...args: string[]): boolean => {
    try {
      onRemote(...args);
      return true;
    } catch {
      return false;
    }
  };
  const state = { failPushes: 0, failViews: 0, failLists: 0, failEdits: 0, losePushAnswers: 0, now: Date.parse(startedAt), beforePush: undefined as (() => void) | undefined };
  const pullRequests: { branch: string; body: string; mergeCommit?: string; closed?: true }[] = [];
  const mergeable = (branch: string): boolean => succeeds("merge-tree", "--write-tree", "main", branch);
  const github = new GitHubCli({
    run: async ({ executable, args, input }) => {
      if (executable === "git") {
        if (args.includes("push")) state.beforePush?.();
        if (args.includes("push") && state.failPushes > 0) {
          state.failPushes -= 1;
          return failed;
        }
        if (args.includes("push") && state.losePushAnswers > 0) {
          state.losePushAnswers -= 1;
          // Pushing to the URL leaves the local remote-tracking branch unchanged, as a stopped push does.
          git(...args.map((arg) => arg === "origin" ? remote : arg));
          return failed;
        }
        try {
          return ok(git(...args));
        } catch {
          return failed;
        }
      }
      if (args[0] === "repo") {
        return ok(JSON.stringify({ nameWithOwner: "team/project-memory", isPrivate: true, defaultBranchRef: { name: "main" }, url }));
      }
      if (args[0] === "api") return ok("octocat\n");
      if (args[1] === "list") {
        if (state.failLists > 0) {
          state.failLists -= 1;
          return failed;
        }
        const head = args[args.indexOf("--head") + 1];
        return ok(JSON.stringify(pullRequests.flatMap(({ branch, body, mergeCommit, closed }, index) =>
          branch !== head || (args.includes("open") && (closed || mergeCommit !== undefined)) ? []
            : [{ number: index + 1, url: `${url}/pull/${index + 1}`, body }])));
      }
      if (args[1] === "create") {
        pullRequests.push({ branch: args[args.indexOf("--head") + 1]!, body: args[args.indexOf("--body") + 1]! });
        return ok(`${url}/pull/${pullRequests.length}`);
      }
      const number = Number(args[2]);
      const pullRequest = pullRequests[number - 1];
      if (args[1] === "edit" && pullRequest !== undefined) {
        if (state.failEdits > 0) {
          state.failEdits -= 1;
          return failed;
        }
        pullRequest.body = input!;
        return ok();
      }
      if (args[1] !== "view" || pullRequest === undefined) return failed;
      if (state.failViews > 0) {
        state.failViews -= 1;
        return failed;
      }
      const { branch, body, mergeCommit, closed } = pullRequest;
      return ok(JSON.stringify({
        number,
        url: `${url}/pull/${number}`,
        state: closed ? "CLOSED" : mergeCommit === undefined ? "OPEN" : "MERGED",
        mergedAt: mergeCommit === undefined ? null : startedAt,
        mergeCommit: mergeCommit === undefined ? null : { oid: mergeCommit },
        closedAt: closed ? startedAt : null,
        reviewDecision: null,
        body,
        mergeable: mergeCommit !== undefined ? "UNKNOWN" : mergeable(branch) ? "MERGEABLE" : "CONFLICTING",
      }));
    },
  });
  const collaborationStore = new JsonCollaborationStore(storageDir);
  const memoryStore = new JsonMemoryStore(storageDir);
  const diagnostics = new JsonDiagnosticsLogStore(storageDir);
  const service = new GitHubTeamService({
    collaborationStore,
    memoryStore,
    diagnosticsLogStore: diagnostics,
    github,
    storageDir,
    refreshInferredRelationships: async () => [],
    now: () => new Date(state.now += 60_000).toISOString(),
  });
  const config: CollaborationProjectConfig = {
    projectId: "project-a",
    mode: "github_team",
    repository: { host: "github.example.test", owner: "team", name: "project-memory", defaultBranch: "main" },
    checkoutPath,
    repositoryInitialized: options.empty !== true,
    createdAt: startedAt,
    updatedAt: startedAt,
  };
  await collaborationStore.saveProjectConfig(config);

  return {
    service, collaborationStore, memoryStore, diagnostics, state, pullRequests, onRemote, mergeable, checkoutPath,
    read: (revision: string, path: string) => JSON.parse(onRemote("show", `${revision}:${path}`)),
    changedFiles: (branch: string) => onRemote("diff", "--no-renames", "--name-only", `main...${branch}`).split("\n"),
    squashMerge(number: number): void {
      const pullRequest = pullRequests[number - 1]!;
      const tree = onRemote("merge-tree", "--write-tree", "main", pullRequest.branch);
      pullRequest.mergeCommit = onRemote("commit-tree", tree, "-p", "main", "-m", "squashed");
      onRemote("update-ref", "refs/heads/main", pullRequest.mergeCommit);
    },
    /** Changes files as a teammate would. Undefined content deletes the file. */
    async commitAsReviewer(
      branch: string, files: Record<string, string | undefined>, { mergeMain = false, subject = "review edit", amend = false } = {},
    ): Promise<string> {
      const reviewer = await mkdtemp(join(storageDir, "reviewer-"));
      git("clone", "--quiet", "--branch", branch, remote, reviewer);
      if (mergeMain) git("-C", reviewer, "merge", "--quiet", "--no-commit", "--no-ff", "--strategy=ours", "origin/main");
      for (const [path, content] of Object.entries(files)) {
        if (content === undefined) await rm(join(reviewer, path));
        else await writeFile(join(reviewer, path), content, "utf8");
      }
      git("-C", reviewer, "add", "--all");
      git("-C", reviewer, "commit", "--quiet", ...(amend ? ["--amend"] : []), "-m", subject);
      git("-C", reviewer, "push", "--quiet", ...(amend ? ["--force"] : []), "origin", branch);
      return onRemote("rev-parse", branch);
    },
    /** Changes the only shared memory on the default branch, as a merged edit of a teammate does. */
    async changeFirstMemory(content: string): Promise<void> {
      const changed = { ...this.read("main", firstFile), content };
      await this.commitAsReviewer("main", {
        [firstFile]: createMemoryFile(changed).content,
        [manifest]: JSON.stringify({
          ...this.read("main", manifest), memories: [{ id: "mem_1", contentHash: sharedMemoryContentHash(changed) }],
        }, null, 2) + "\n",
      });
    },
    async removeFirstMemory(): Promise<void> {
      await this.commitAsReviewer("main", {
        [firstFile]: undefined,
        [manifest]: JSON.stringify({ ...this.read("main", manifest), memories: [] }, null, 2) + "\n",
      });
    },
    async retrieve(): Promise<void> {
      await service.refreshBeforeRetrieval("project-a");
      await service.retryEligiblePublications("project-a");
    },
  };
}

describe("conflicts between open memory pull requests", () => {
  it("updates a pull request that conflicts after another one merged and keeps the reviewer's edit", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    const edited = { ...team.read(secondBranch, secondFile), content: "Use feature stores." };
    const reviewCommit = await team.commitAsReviewer(secondBranch, { [secondFile]: JSON.stringify(edited) });
    team.squashMerge(1);
    expect(team.mergeable(secondBranch)).toBe(false);

    await team.retrieve();

    expect(team.mergeable(secondBranch)).toBe(true);
    expect(team.onRemote("merge-base", secondBranch, reviewCommit)).toBe(reviewCommit);
    expect(team.changedFiles(secondBranch)).toEqual([manifest, secondFile]);
    expect(team.read(secondBranch, secondFile)).toMatchObject({ content: "Use feature stores." });
    expect(team.read(secondBranch, manifest).memories.map(({ id }: { id: string }) => id)).toEqual(["mem_1", "mem_2"]);
    expect(team.pullRequests).toHaveLength(2);

    const updated = team.onRemote("rev-parse", secondBranch);
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();
    expect(team.onRemote("rev-parse", secondBranch)).toBe(updated);

    team.squashMerge(2);
    await team.retrieve();
    await expect(team.collaborationStore.getProposal("project-a", "mem_2")).resolves.toMatchObject({ state: "active" });
    await expect(team.memoryStore.findById("project-a", "mem_2")).resolves.toMatchObject({ content: "Use feature stores." });
  }, 120_000);

  it("leaves a conflicting pull request alone when a reviewer added something else to it", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    const reviewCommit = await team.commitAsReviewer(secondBranch, { "NOTES.md": "Please discuss." });
    team.squashMerge(1);

    await team.retrieve();
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();

    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewCommit);
    await expect(team.collaborationStore.getProposal("project-a", "mem_2")).resolves.toMatchObject({ state: "proposed" });
    const reported = (await team.diagnostics.list("project-a")).filter(({ code }) => code === "GITHUB_PROPOSAL_CONFLICT");
    expect(reported).toHaveLength(1);
    expect(reported[0]?.message).toContain(`${url}/pull/2`);
  }, 120_000);

  it("tries again later when the updated branch cannot be pushed", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    team.squashMerge(1);
    team.state.failPushes = 1;

    await team.retrieve();
    expect(team.mergeable(secondBranch)).toBe(false);
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();
    expect(team.mergeable(secondBranch)).toBe(true);
  }, 120_000);

  it("does not update a pull request that was closed while GitHub could not be asked", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    team.squashMerge(1);
    team.state.failPushes = 1;
    await team.retrieve();
    const proposed = team.onRemote("rev-parse", secondBranch);
    team.pullRequests[1]!.closed = true;
    team.state.failViews = 1;
    team.state.now += 24 * 60 * 60_000;

    await team.retrieve();

    expect(team.state.failViews).toBe(0);
    expect(team.onRemote("rev-parse", secondBranch)).toBe(proposed);
  }, 120_000);

  it("does not restore a memory that the team removed only from the manifest", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals everywhere."));
    const { branch } = team.pullRequests[1]!;
    const proposed = team.onRemote("rev-parse", branch);
    await team.commitAsReviewer("main", { [manifest]: JSON.stringify({ ...team.read("main", manifest), memories: [] }, null, 2) });
    expect(team.mergeable(branch)).toBe(false);

    await team.retrieve();

    expect(team.onRemote("rev-parse", branch)).toBe(proposed);
  }, 120_000);

  it("does not repeat a removal that a reviewer took back", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    await team.service.publishAcceptedMemory(memory("mem_3", "Use effects."));
    const proposedManifest = team.read(secondBranch, manifest);
    const reviewCommit = await team.commitAsReviewer(secondBranch, {
      [firstFile]: team.onRemote("show", `main:${firstFile}`) + "\n",
      [manifest]: JSON.stringify({
        ...proposedManifest, memories: [...team.read("main", manifest).memories, ...proposedManifest.memories],
      }, null, 2) + "\n",
    });
    team.squashMerge(3);
    expect(team.mergeable(secondBranch)).toBe(false);

    await team.retrieve();

    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewCommit);
  }, 120_000);

  it("restores the file of a memory that an open proposal no longer replaces", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    expect(team.changedFiles(secondBranch)).toContain(firstFile);
    await team.service.publishAcceptedMemory(memory("mem_3", "Use effects."));
    team.squashMerge(3);

    await team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use stores for shared state."), []);

    expect(team.changedFiles(secondBranch)).toEqual([manifest, secondFile]);
    expect(team.read(secondBranch, firstFile)).toMatchObject({ content: "Use signals." });
    expect(team.read(secondBranch, manifest).memories.map(({ id }: { id: string }) => id)).toEqual(["mem_1", "mem_2", "mem_3"]);
    expect(team.mergeable(secondBranch)).toBe(true);
  }, 120_000);

  it.each([false, true])("does not remove a version that the user has not seen (first attempt failed: %s)", async (firstAttemptFails) => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    const change = () => team.changeFirstMemory("Use signals everywhere.");
    if (firstAttemptFails) team.state.failPushes = 1;
    else await change();

    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    if (firstAttemptFails) {
      await change();
      team.state.now += 24 * 60 * 60_000;
      // The refresh imports the new version, which must not count as the one that was replaced.
      await team.retrieve();
    }

    expect(team.read(secondBranch, firstFile)).toMatchObject({ content: "Use signals everywhere." });
    expect(team.read(secondBranch, manifest).memories.map(({ id }: { id: string }) => id)).toEqual(["mem_1", "mem_2"]);
    expect((await team.collaborationStore.getProposal("project-a", "mem_2"))?.removalMemoryIds).toBeUndefined();
    const reported = (await team.diagnostics.list("project-a")).filter(({ code }) => code === "GITHUB_REMOVAL_SKIPPED");
    expect(reported).toHaveLength(1);
    expect(reported[0]?.message).toContain("mem_1");
  }, 120_000);

  it("still tells reviewers about a skipped removal when only the retry creates the pull request", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.changeFirstMemory("Use signals everywhere.");
    team.state.failPushes = 1;
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    expect(team.pullRequests).toHaveLength(1);

    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();

    expect(team.pullRequests[1]?.body).toMatch(/^- Not removed.*mem_1/m);
  }, 120_000);

  it("still tells reviewers about a skipped removal when the description of an open pull request could not be updated", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    await team.changeFirstMemory("Use signals everywhere.");
    team.state.failEdits = 1;

    await team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use stores for shared state."), ["mem_1"]);
    expect(team.pullRequests[1]?.body).not.toContain("Not removed");
    expect(team.read(secondBranch, secondFile)).toMatchObject({ content: "Use stores for shared state." });
    const reviewed = await team.commitAsReviewer(secondBranch, {
      [secondFile]: JSON.stringify({ ...team.read(secondBranch, secondFile), content: "Use feature stores." }),
    });
    team.state.failEdits = 1;
    for (const _attempt of [1, 2]) {
      team.state.now += 24 * 60 * 60_000;
      await team.retrieve();
    }

    expect(team.pullRequests).toHaveLength(2);
    expect(team.pullRequests[1]?.body).toMatch(/^- Not removed.*mem_1/m);
    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewed);
    expect((await team.collaborationStore.getProposal("project-a", "mem_2"))?.state).toBe("proposed");
  }, 120_000);

  it("describes a skipped removal only once the branch keeps the memory", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    await team.changeFirstMemory("Use signals everywhere.");
    team.state.failPushes = 1;

    await team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use stores for shared state."), ["mem_1"]);

    expect(team.read(secondBranch, manifest).memories.map(({ id }: { id: string }) => id)).toEqual(["mem_2"]);
    expect(team.pullRequests[1]?.body).not.toContain("Not removed");
  }, 120_000);

  it("updates the file of a kept memory when the team changes it again", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    await team.changeFirstMemory("Use signals everywhere.");
    await team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use stores for shared state."), ["mem_1"]);
    await team.changeFirstMemory("Use computed signals.");

    await team.service.updateProposal(memory("mem_2", "Use stores for shared state."), memory("mem_2", "Use one store."), ["mem_1"]);

    const file = team.read(secondBranch, firstFile);
    expect(file).toMatchObject({ content: "Use computed signals." });
    expect(team.read(secondBranch, manifest).memories).toContainEqual({ id: "mem_1", contentHash: sharedMemoryContentHash(file) });
  }, 120_000);

  it("repeats a failed description without another push even if GitHub cannot list the pull request", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.state.failEdits = 1;
    team.state.failLists = 1;
    await team.service.updateProposal(memory("mem_1", "Use signals."), memory("mem_1", "Use computed signals."));
    const branch = team.pullRequests[0]!.branch;
    const reviewed = await team.commitAsReviewer(branch, { "NOTES.md": "Please discuss." });
    team.state.failLists = 0;
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();

    expect(team.state.failEdits).toBe(0);
    expect(team.onRemote("rev-parse", branch)).toBe(reviewed);
    expect((await team.collaborationStore.getProposal("project-a", "mem_1"))?.state).toBe("proposed");
  }, 120_000);

  it("restores a memory that only an earlier version of the pull request removed", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    await team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use one store."), []);

    expect(team.read(secondBranch, firstFile)).toMatchObject({ content: "Use signals." });
    expect(team.read(secondBranch, manifest).memories).toHaveLength(2);
  }, 120_000);

  it.each(["changed", "enlarged", "deleted", "unlisted", "unlisted in an unreadable manifest"] as const)("does not overwrite another memory that a reviewer %s", async (change) => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    const list = team.read(secondBranch, manifest);
    const unlisted = { [manifest]: JSON.stringify({ ...list, memories: list.memories.filter(({ id }: { id: string }) => id !== "mem_1") }, null, 2) };
    const reviewed = await team.commitAsReviewer(secondBranch, {
      changed: { [firstFile]: JSON.stringify({ ...team.read(secondBranch, firstFile), content: "Use signals in new code." }) },
      enlarged: { [firstFile]: JSON.stringify(team.read(secondBranch, firstFile)) + " ".repeat(1024 * 1024) },
      deleted: { [firstFile]: undefined, ...unlisted },
      unlisted,
      "unlisted in an unreadable manifest": { [manifest]: unlisted[manifest] + " ".repeat(1024 * 1024) },
    }[change]);

    await expect(team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use one store.")))
      .resolves.toMatchObject({ kind: "retry_scheduled" });

    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewed);
    expect((await team.collaborationStore.getProposal("project-a", "mem_2"))?.retry.failureCode).toBe("GITHUB_PROPOSAL_CONFLICT");
  }, 120_000);

  it.each([
    { merged: "kept its own version of another memory", keeps: true },
    { merged: "took over the default branch", keeps: false },
  ])("respects a merge in which a reviewer $merged", async ({ keeps }) => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    await team.changeFirstMemory("Use computed signals.");
    const reviewed = await team.commitAsReviewer(
      secondBranch, keeps ? {} : { [firstFile]: JSON.stringify(team.read("main", firstFile)) }, { mergeMain: true },
    );
    if (!keeps) await team.changeFirstMemory("Use signals everywhere.");

    await expect(team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use one store.")))
      .resolves.toMatchObject({ kind: keeps ? "retry_scheduled" : "published" });

    if (keeps) expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewed);
    else expect(team.read(secondBranch, firstFile)).toMatchObject({ content: "Use signals everywhere." });
  }, 120_000);

  it.each([false, true])("does not bring back a memory that the team removed (first attempt failed: %s)", async (firstAttemptFails) => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    const seen = (await team.memoryStore.findById("project-a", "mem_1"))!;
    if (firstAttemptFails) team.state.failPushes = 1;
    else await team.removeFirstMemory();

    const result = await team.service.updateProposal(seen, { ...seen, content: "Use computed signals." });
    if (firstAttemptFails) {
      await team.removeFirstMemory();
      team.state.now += 24 * 60 * 60_000;
      await team.retrieve();
    } else {
      expect(result).toMatchObject({ kind: "rejected" });
      // The daemon validates every answer, so an unknown code would hide the explanation from the user.
      expect(memoryMutationResponseSchema.safeParse({ ...seen, ...result }).error).toBeUndefined();
    }

    expect(team.pullRequests).toHaveLength(1);
    expect((await team.collaborationStore.getProposal("project-a", "mem_1"))?.state).toBe("rejected");
    expect((await team.diagnostics.list("project-a")).map(({ code }) => code)).toContain("GITHUB_MEMORY_CHANGED");
  }, 120_000);

  it.each(["edit", "removal"] as const)("does not overwrite a version that the user has not seen with an %s", async (operation) => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    const change = async (content: string) => {
      const seen = (await team.memoryStore.findById("project-a", "mem_1"))!;
      return operation === "edit" ? team.service.updateProposal(seen, { ...seen, content }) : team.service.supersedeMemory(seen);
    };
    await team.changeFirstMemory("Use signals everywhere.");

    await expect(change("Use computed signals.")).resolves.toMatchObject({ kind: "retry_scheduled" });
    team.state.now += 24 * 60 * 60_000;
    // The refresh imports the new version, which must not count as the one that the user changed.
    await team.retrieve();
    expect(team.pullRequests).toHaveLength(1);
    expect((await team.diagnostics.list("project-a")).map(({ code }) => code)).toContain("GITHUB_MEMORY_CHANGED");

    team.state.now += 24 * 60 * 60_000;
    await expect(change("Use computed signals everywhere.")).resolves.toMatchObject({ kind: "published" });
    expect(team.pullRequests).toHaveLength(2);
  }, 120_000);

  it("lets the user edit their own proposal again after it was merged", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    const seen = (await team.memoryStore.findById("project-a", "mem_1"))!;
    await team.service.updateProposal(seen, { ...seen, content: "Use computed signals." });
    team.squashMerge(2);

    await expect(team.service.updateProposal(seen, { ...seen, content: "Use computed signals everywhere." })).resolves.toMatchObject({ kind: "published" });
  }, 120_000);

  it("does not overwrite an unreadable manifest in a removal", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.supersedeMemory(memory("mem_1", "Use signals."));
    const { branch } = team.pullRequests[1]!;
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    const reviewCommit = await team.commitAsReviewer(branch, {
      [manifest]: JSON.stringify({ ...team.read(branch, manifest), schemaVersion: 99 }, null, 2) + "\n",
    });
    team.squashMerge(3);
    expect(team.mergeable(branch)).toBe(false);

    await team.retrieve();

    expect(team.onRemote("rev-parse", branch)).toBe(reviewCommit);
  }, 120_000);

  it("keeps the edited file of a memory that the proposal removed", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    await team.service.publishAcceptedMemory(memory("mem_3", "Use effects."));
    const reviewCommit = await team.commitAsReviewer(secondBranch, { ".openmembrane/memories/mem_1.json": "{}" });
    team.squashMerge(3);

    await team.retrieve();

    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewCommit);
  }, 120_000);

  it("keeps another memory that a reviewer added only to the manifest", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    const listed = team.read("main", manifest);
    await team.commitAsReviewer("main", { [manifest]: JSON.stringify({ ...listed, memories: [] }, null, 2) + "\n" });
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    await team.service.publishAcceptedMemory(memory("mem_3", "Use effects."));
    const proposed = team.read(secondBranch, manifest);
    const reviewCommit = await team.commitAsReviewer(secondBranch, {
      [manifest]: JSON.stringify({ ...proposed, memories: [...listed.memories, ...proposed.memories] }, null, 2) + "\n",
    });
    team.squashMerge(3);
    expect(team.mergeable(secondBranch)).toBe(false);

    await team.retrieve();

    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewCommit);
  }, 120_000);

  it("keeps another memory's manifest entry that a reviewer changed", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    await team.service.publishAcceptedMemory(memory("mem_3", "Use effects."));
    const proposed = team.read(secondBranch, manifest);
    const memories = proposed.memories.map((item: { id: string }) => item.id === "mem_1" ? { ...item, contentHash: "0".repeat(64) } : item);
    const reviewCommit = await team.commitAsReviewer(secondBranch, { [manifest]: JSON.stringify({ ...proposed, memories }, null, 2) + "\n" });
    team.squashMerge(3);
    expect(team.mergeable(secondBranch)).toBe(false);

    await team.retrieve();

    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewCommit);
  }, 120_000);

  it.each([
    { reviewer: "edits it", options: {} },
    { reviewer: "edits it under the subject of OpenMembrane", options: { subject: "memory: update mem_1" } },
    { reviewer: "amends the commit of OpenMembrane", options: { subject: "memory: update mem_1", amend: true } },
  ])("does not overwrite the memory of an open pull request when a reviewer $reviewer", async ({ options }) => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    const edited = { ...team.read(firstBranch, firstFile), content: "Use signals in new code." };
    const reviewed = await team.commitAsReviewer(firstBranch, { [firstFile]: JSON.stringify(edited) }, options);
    const { body } = team.pullRequests[0]!;

    await expect(team.service.updateProposal(memory("mem_1", "Use signals."), memory("mem_1", "Use computed signals.")))
      .resolves.toMatchObject({ kind: "retry_scheduled" });

    expect(team.onRemote("rev-parse", firstBranch)).toBe(reviewed);
    expect(team.pullRequests).toEqual([{ branch: firstBranch, body }]);
    const reported = (await team.diagnostics.list("project-a")).find(({ code }) => code === "GITHUB_PROPOSAL_CONFLICT");
    expect(reported?.message).toMatch(/pull\/1 contains changes by someone else.*Merge or close/);

    await team.commitAsReviewer(firstBranch, { [firstFile]: JSON.stringify({ ...edited, content: "Use signals." }) });
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();
    expect(team.read(firstBranch, firstFile)).toMatchObject({ content: "Use computed signals." });
  }, 120_000);

  it("keeps a memory that a reviewer decided to keep although the proposal removes it", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."), ["mem_1"]);
    const reviewed = await team.commitAsReviewer(secondBranch, {
      [firstFile]: team.onRemote("show", `main:${firstFile}`),
      [manifest]: JSON.stringify({
        ...team.read(secondBranch, manifest), memories: [...team.read("main", manifest).memories, ...team.read(secondBranch, manifest).memories],
      }),
    });

    await expect(team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use one store."), ["mem_1"]))
      .resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewed);

    // The user may come to the same decision as the reviewer.
    await expect(team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use one store."), []))
      .resolves.toMatchObject({ kind: "published" });
    expect(team.read(secondBranch, firstFile)).toMatchObject({ content: "Use signals." });
  }, 120_000);

  it("does not overwrite a reviewer's edit that the automatic conflict update kept", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    await team.commitAsReviewer(secondBranch, {
      [secondFile]: JSON.stringify({ ...team.read(secondBranch, secondFile), content: "Use feature stores." }),
    });
    team.squashMerge(1);
    await team.retrieve();
    expect(team.mergeable(secondBranch)).toBe(true);
    const updated = team.onRemote("rev-parse", secondBranch);

    await expect(team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use one store.")))
      .resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(team.onRemote("rev-parse", secondBranch)).toBe(updated);
  }, 120_000);

  it("still updates a proposal after the automatic conflict update without reviewer edits", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    team.squashMerge(1);
    await team.retrieve();

    await expect(team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use one store.")))
      .resolves.toMatchObject({ kind: "published" });
    expect(team.read(secondBranch, secondFile)).toMatchObject({ content: "Use one store." });
  }, 120_000);

  it("only updates the description if the last push succeeded without an answer", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.state.losePushAnswers = 1;
    await team.service.updateProposal(memory("mem_1", "Use signals."), memory("mem_1", "Use computed signals."));
    const reviewed = await team.commitAsReviewer(firstBranch, {
      [firstFile]: JSON.stringify({ ...team.read(firstBranch, firstFile), content: "Use computed signals in new code." }),
    });
    let pushes = 0;
    team.state.beforePush = () => { pushes += 1; };
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();

    expect(pushes).toBe(0);
    expect(team.onRemote("rev-parse", firstBranch)).toBe(reviewed);
    await expect(team.collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
    await expect(team.service.updateProposal(memory("mem_1", "Use computed signals."), memory("mem_1", "Use effects.")))
      .resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(team.onRemote("rev-parse", firstBranch)).toBe(reviewed);
  }, 120_000);

  it("recognizes its own commit when the user edits again after a lost push answer", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.state.losePushAnswers = 1;
    await team.service.updateProposal(memory("mem_1", "Use signals."), memory("mem_1", "Use computed signals."));

    await expect(team.service.updateProposal(memory("mem_1", "Use computed signals."), memory("mem_1", "Use effects.")))
      .resolves.toMatchObject({ kind: "published" });
    expect(team.read(firstBranch, firstFile)).toMatchObject({ content: "Use effects." });
  }, 120_000);

  it.each(["marked", "older", "older with Windows line breaks"])("keeps what a reviewer wrote in a description (%s)", async (format) => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    const pullRequest = team.pullRequests[0]!;
    const generated = format === "marked" ? pullRequest.body : pullRequest.body.replace("\n<!-- /openmembrane:memory -->\n", "");
    pullRequest.body = `Please look at this first.\n\n${generated}\n- Decided in the meeting.\n`;
    if (format === "older") pullRequest.body = pullRequest.body.replace("\n\n- Decided", "\n- Not removed, because the migration uses it: `mem_2`\n- Scope: `packages/service`\n\n- Decided");
    if (format === "older with Windows line breaks") pullRequest.body = pullRequest.body.replaceAll("\n", "\r\n");

    for (const content of ["Use computed signals.", "Use effects."]) {
      await expect(team.service.updateProposal(memory("mem_1", "Use signals."), memory("mem_1", content)))
        .resolves.toMatchObject({ kind: "published" });
      expect(pullRequest.body).toMatch(/^Please look at this first\.\n\n<!-- openmembrane:memory=mem_1 -->\n/);
      expect(pullRequest.body).toMatch(/<!-- \/openmembrane:memory -->\n(- Not removed, because the migration uses it: `mem_2`\n- Scope: `packages\/service`\n)?\n- Decided in the meeting\.\n$/);
      expect(pullRequest.body.includes("`packages/service`")).toBe(format === "older");
      expect(pullRequest.body.match(/Memory ID/g)).toHaveLength(1);
    }
  }, 120_000);

  it.each([true, false])("does not take an updated branch for a reviewer's change (commits recorded: %s)", async (recorded) => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    if (!recorded) {
      const { branchCommits: _older, ...older } = (await team.collaborationStore.getProposal("project-a", "mem_2"))!;
      await team.collaborationStore.saveProposal(older);
    }
    await team.changeFirstMemory("Use computed signals.");
    await team.commitAsReviewer(secondBranch, {
      [firstFile]: team.onRemote("show", `main:${firstFile}`),
      [manifest]: JSON.stringify({
        ...team.read("main", manifest), memories: [...team.read("main", manifest).memories, team.read(secondBranch, manifest).memories[1]],
      }),
    }, { mergeMain: true });

    await expect(team.service.updateProposal(memory("mem_2", "Use stores."), memory("mem_2", "Use one store.")))
      .resolves.toMatchObject({ kind: "published" });
    expect(team.read(secondBranch, firstFile)).toMatchObject({ content: "Use computed signals." });

    const edited = JSON.stringify({ ...team.read(secondBranch, secondFile), content: "Use feature stores." });
    if (!recorded) {
      const { branchCommits: _older, ...older } = (await team.collaborationStore.getProposal("project-a", "mem_2"))!;
      await team.collaborationStore.saveProposal(older);
    }
    const reviewed = await team.commitAsReviewer(secondBranch, { [secondFile]: edited });
    await expect(team.service.updateProposal(memory("mem_2", "Use one store."), memory("mem_2", "Use two stores.")))
      .resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(team.onRemote("rev-parse", secondBranch)).toBe(reviewed);
  }, 120_000);

  it("updates a pull request of an earlier version after a failed push", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    const { branchCommits: _older, ...older } = (await team.collaborationStore.getProposal("project-a", "mem_1"))!;
    await team.collaborationStore.saveProposal(older);
    team.state.failPushes = 1;

    await expect(team.service.publishAcceptedMemory(memory("mem_1", "Use computed signals."))).resolves.toMatchObject({ kind: "retry_scheduled" });
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();

    expect(team.read(firstBranch, firstFile)).toMatchObject({ content: "Use computed signals." });
    await expect(team.collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
  }, 120_000);

  it("updates a pull request whose creation an earlier version could not confirm", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    const { branchCommits: _older, review: _unconfirmed, ...older } = (await team.collaborationStore.getProposal("project-a", "mem_1"))!;
    await team.collaborationStore.saveProposal({
      ...older, state: "sync_failed",
      retry: { status: "scheduled", attempts: 2, branch: firstBranch, commits: [team.onRemote("rev-parse", firstBranch)], nextAttemptAt: new Date(team.state.now + 60 * 60_000).toISOString() },
    });

    await expect(team.service.publishAcceptedMemory(memory("mem_1", "Use computed signals."))).resolves.toMatchObject({ kind: "retry_deferred" });
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();

    expect(team.read(firstBranch, firstFile)).toMatchObject({ content: "Use computed signals." });
    expect(team.pullRequests).toHaveLength(1);
  }, 120_000);

  it("does not overwrite the pull request of a teammate for the same memory", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    // The teammate's client does not share its local records.
    await rm(join(team.checkoutPath, "..", "..", "proposals"), { recursive: true });
    const proposed = team.onRemote("rev-parse", firstBranch);

    for (const _attempt of [1, 2]) {
      await team.service.publishAcceptedMemory(memory("mem_1", "Use computed signals."));
      team.state.now += 24 * 60 * 60_000;
    }
    expect(team.onRemote("rev-parse", firstBranch)).toBe(proposed);
    expect((await team.collaborationStore.getProposal("project-a", "mem_1"))?.retry.failureCode).toBe("GITHUB_PROPOSAL_CONFLICT");
  }, 120_000);

  it("notices an edited memory next to a file with a similar name", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.commitAsReviewer(firstBranch, { ".openmembrane/memories/mem_1.yaml": "note" });
    const reviewed = await team.commitAsReviewer(firstBranch, {
      [firstFile]: JSON.stringify({ ...team.read(firstBranch, firstFile), content: "Use signals in new code." }),
    });
    await expect(team.service.updateProposal(memory("mem_1", "Use signals."), memory("mem_1", "Use computed signals.")))
      .resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(team.onRemote("rev-parse", firstBranch)).toBe(reviewed);
  }, 120_000);

  it("does not drop a memory that a reviewer added to the pull request", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    const added = { ...team.read(firstBranch, firstFile), id: "mem_9", content: "Use effects sparingly." };
    const list = team.read(firstBranch, manifest);
    const reviewed = await team.commitAsReviewer(firstBranch, {
      ".openmembrane/memories/mem_9.json": createMemoryFile(added).content,
      [manifest]: JSON.stringify({ ...list, memories: [...list.memories, { id: "mem_9", contentHash: sharedMemoryContentHash(added) }] }),
    });

    await expect(team.service.updateProposal(memory("mem_1", "Use signals."), memory("mem_1", "Use computed signals.")))
      .resolves.toMatchObject({ kind: "retry_scheduled" });
    expect(team.onRemote("rev-parse", firstBranch)).toBe(reviewed);
  }, 120_000);

  it("updates one conflicting pull request after each retrieval", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    await team.service.publishAcceptedMemory(memory("mem_3", "Use effects."));
    const thirdBranch = secondBranch.replace("mem_2", "mem_3");
    team.squashMerge(1);
    const mergeable = (): boolean[] => [secondBranch, thirdBranch].map((branch) => team.mergeable(branch));

    await team.retrieve();
    expect(mergeable().filter(Boolean)).toHaveLength(1);
    await team.retrieve();
    expect(mergeable()).toEqual([true, true]);
  }, 120_000);

  it("lets a blocked conflict not hold up the others when retrievals are far apart", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    await team.service.publishAcceptedMemory(memory("mem_3", "Use effects."));
    const thirdBranch = secondBranch.replace("mem_2", "mem_3");
    await team.commitAsReviewer(secondBranch, { "notes.txt": "Reviewer note.\n" });
    team.squashMerge(1);

    await team.retrieve();
    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();

    expect([secondBranch, thirdBranch].map((branch) => team.mergeable(branch))).toEqual([false, true]);
  }, 120_000);

  it("resolves a conflict although another publication keeps failing", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    team.state.failPushes = 2;
    await team.service.publishAcceptedMemory(memory("mem_3", "Use effects."));
    team.squashMerge(1);

    for (const resolved of [false, true]) {
      team.state.now += 24 * 60 * 60_000;
      await team.retrieve();
      expect(team.mergeable(secondBranch)).toBe(resolved);
      await expect(team.collaborationStore.getProposal("project-a", "mem_3")).resolves.toMatchObject({ state: "sync_failed" });
    }
  }, 120_000);

  it("reports an undecided conflict only once although GitHub could not be asked in between", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    await team.commitAsReviewer(secondBranch, { "notes.txt": "Reviewer note.\n" });
    team.squashMerge(1);

    for (const failViews of [0, 2, 0]) {
      team.state.failViews = failViews;
      team.state.now += 24 * 60 * 60_000;
      await team.retrieve();
    }

    const codes = (await team.diagnostics.list("project-a")).map(({ code }) => code);
    expect(codes.filter((code) => code.startsWith("GITHUB_PROPOSAL_CONFLICT")).sort())
      .toEqual(["GITHUB_PROPOSAL_CONFLICT", "GITHUB_PROPOSAL_CONFLICT_NOT_RESOLVED"]);
  }, 120_000);

  it("does not recreate a branch that was deleted while the conflict was resolved", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    team.squashMerge(1);
    team.state.beforePush = () => team.onRemote("update-ref", "-d", `refs/heads/${secondBranch}`);

    await team.retrieve();

    expect(team.onRemote("for-each-ref", `refs/heads/${secondBranch}`)).toBe("");
  }, 120_000);

  it("does not publish a leftover file that only the proposal branch ignores", async () => {
    const team = await setUp();
    await team.commitAsReviewer("main", { ".gitignore": "draft.json\n" });
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    await team.service.publishAcceptedMemory(memory("mem_2", "Use stores."));
    await team.commitAsReviewer("main", { ".gitignore": undefined });
    team.squashMerge(1);
    await writeFile(join(team.checkoutPath, ".openmembrane", "draft.json"), "{}", "utf8");

    await team.retrieve();

    expect(team.mergeable(secondBranch)).toBe(true);
    expect(team.changedFiles(secondBranch)).toEqual([manifest, secondFile]);
  }, 120_000);
});

describe("recovery of interrupted publications in a real repository", () => {
  it("does not publish files that an interrupted publication left behind", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    const memories = join(team.checkoutPath, ".openmembrane", "memories");
    await mkdir(memories, { recursive: true });
    await writeFile(join(memories, "mem_3.json"), "{}", "utf8");
    await writeFile(join(memories, "mem_1.json"), "{}", "utf8");

    await expect(team.service.publishAcceptedMemory(memory("mem_2", "Use stores."))).resolves.toMatchObject({ kind: "published" });

    expect(team.changedFiles(secondBranch)).toEqual([manifest, secondFile]);
  }, 120_000);

  it("initializes the default branch with nothing but the project file", async () => {
    const team = await setUp({ empty: true });
    await mkdir(join(team.checkoutPath, ".openmembrane"), { recursive: true });
    await writeFile(join(team.checkoutPath, ".openmembrane", "draft.json"), "{}", "utf8");
    await writeFile(join(team.checkoutPath, "staged.txt"), "staged", "utf8");
    execFileSync("git", ["-C", team.checkoutPath, "add", "--", "staged.txt"]);

    await expect(team.service.publishAcceptedMemory(memory("mem_1", "Use signals."))).resolves.toMatchObject({ kind: "published" });

    expect(team.onRemote("ls-tree", "-r", "--name-only", "main")).toBe(".openmembrane/project.json");
  }, 120_000);

  it("publishes files that the user's own ignore rules match", async () => {
    const team = await setUp({ empty: true });
    await mkdir(join(team.checkoutPath, ".git", "info"), { recursive: true });
    await writeFile(join(team.checkoutPath, ".git", "info", "exclude"), "project.json\nmem_1.json\n", "utf8");

    await expect(team.service.publishAcceptedMemory(memory("mem_1", "Use signals."))).resolves.toMatchObject({ kind: "published" });

    expect(team.read("main", ".openmembrane/project.json")).toMatchObject({ projectId: "project-a" });
    expect(team.changedFiles(firstBranch)).toContain(".openmembrane/memories/mem_1.json");
  }, 120_000);

  it("finishes a proposal whose push succeeded without an answer", async () => {
    const team = await setUp();
    await team.service.publishAcceptedMemory(memory("mem_1", "Use signals."));
    team.squashMerge(1);
    await team.retrieve();
    team.state.losePushAnswers = 1;
    await expect(team.service.publishAcceptedMemory(memory("mem_2", "Use stores."))).resolves.toMatchObject({ kind: "retry_scheduled" });

    team.state.now += 24 * 60 * 60_000;
    await team.retrieve();

    await expect(team.collaborationStore.getProposal("project-a", "mem_2")).resolves.toMatchObject({ state: "proposed" });
    expect(team.pullRequests[1]).toMatchObject({ branch: secondBranch });
    expect(team.changedFiles(secondBranch)).toEqual([manifest, secondFile]);
  }, 120_000);

  it.each(["failPushes", "losePushAnswers"] as const)("initializes an empty repository after a first push with %s", async (problem) => {
    const team = await setUp({ empty: true });
    team.state[problem] = 1;
    await expect(team.service.publishAcceptedMemory(memory("mem_1", "Use signals."))).resolves.toMatchObject({ kind: "retry_scheduled" });

    team.state.now += 24 * 60 * 60_000;
    await team.service.retryEligiblePublications("project-a");

    await expect(team.collaborationStore.getProposal("project-a", "mem_1")).resolves.toMatchObject({ state: "proposed" });
    expect(team.pullRequests).toEqual([expect.objectContaining({ branch: firstBranch })]);
    await expect(team.collaborationStore.getProjectConfig("project-a")).resolves.toMatchObject({ repositoryInitialized: true });
  }, 120_000);
});
