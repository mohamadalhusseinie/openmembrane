import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractionConfig, MemoryCandidate, MemoryExtractor } from "@openmembrane/core";
import { OpenMembraneError } from "@openmembrane/core";
import { createOpenMembraneService, ExecFileCommandRunner } from "@openmembrane/service";
import { RepositoryBootstrapStore } from "@openmembrane/storage";
import type { CommandRunner } from "@openmembrane/service";
import type { Command } from "../packages/service/src/collaboration/GitHubCli";
import { RepositoryBootstrapService } from "../packages/service/src/RepositoryBootstrapService";
import { RepositoryScanner, eligible, repositoryScanLimits } from "../packages/service/src/RepositoryScanner";
import { candidate } from "./unit/helpers";
import { LlmMemoryExtractor } from "@openmembrane/extractor-llm";
import { AnthropicMemoryExtractor } from "@openmembrane/extractor-anthropic";

const exec = promisify(execFile);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const config: ExtractionConfig = { provider: "llm", enabled: true, baseUrl: "http://localhost:11434/v1", model: "local-test" };

function scopedBootstrap(service: RepositoryBootstrapService): RepositoryBootstrapService {
  return new Proxy(service, {
    get(target, property, receiver) {
      if (property === "decide") {
        return async (input: Parameters<RepositoryBootstrapService["decide"]>[0], serialize?: Parameters<RepositoryBootstrapService["decide"]>[1]) => {
          if (input.decision === "decline" || input.selectedPaths) return target.decide(input, serialize);
          const status = await target.status(input.source);
          const selectedPaths = status.availableFiles.filter(file => file.tracked).map(file => file.path);
          const plan = await target.plan({ selectedPaths, ...(input.source ? { source: input.source } : {}) });
          return target.decide({
            ...input, selectedPaths: plan.files.map(file => file.path), selectionToken: plan.selectionToken,
          }, serialize);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function fixture(backend: "json" | "sqlite" = "json") {
  const root = await mkdtemp(join(tmpdir(), "om-bootstrap-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", args, { cwd: root, env: {
    ...process.env, GIT_AUTHOR_DATE: "2020-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2020-01-02T03:04:05Z",
  } })).stdout.trim();
  await git("init");
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 10;\n");
  await writeFile(join(root, ".env"), "PASSWORD=fixture-excluded-value\n");
  await git("add", ".");
  await git("-c", "commit.gpgSign=false", "commit", "-m", "Introduce quantity limit");
  const sha = await git("rev-parse", "HEAD");
  await git("remote", "add", "origin", "https://github.com/example/project.git");
  // Untracked files are listed for explicit selection but never selected by default.
  await writeFile(join(root, "untracked.ts"), "export const untrackedSecret = 123;\n");
  const service = createOpenMembraneService();
  cleanup.push(() => service.close());
  const state = await service.projectState({ projectRoot: root, projectId: "project-a", storageBackend: backend });
  const extract = vi.fn(async (_input: Parameters<MemoryExtractor["extract"]>[0]): Promise<MemoryCandidate[]> => [candidate({
    type: "domain_knowledge", content: "An order's quantity limit is 10.", confidence: "high",
    sensitivity: "confidential", source: {
      kind: "session", excerpt: "export const maxOrderQuantity = 10;", evidenceClassification: "observed_implementation",
    },
  })]);
  const realRunner = new ExecFileCommandRunner();
  const run = vi.fn(async (command: Command) => command.executable === "gh"
    ? { exitCode: 0, stdout: JSON.stringify([{ number: 7, html_url: "https://github.com/example/project/pull/7", merged_at: "2020-01-03T00:00:00Z" }]), stderr: "" }
    : realRunner.run(command));
  const bootstrap = scopedBootstrap(new RepositoryBootstrapService(state, config, () => ({ extract }), { run }));
  return { root, git, sha, service, state, extract, run, bootstrap };
}

describe("repository bootstrapping", { timeout: 30_000 }, () => {
  it.each(["json", "sqlite"] as const)("reports evidence freshness and user edits on %s proposals and approved memories", async backend => {
    const { root, git, state, service, bootstrap } = await fixture(backend);
    await git("checkout", "--", "rules.ts");
    expect(await bootstrap.decide({ decision: "accept", consentToken: (await bootstrap.status()).consentToken }))
      .toMatchObject({ state: "completed", pendingCount: 1 });
    const project = await service.forProject({ projectRoot: root, projectId: "project-a", storageBackend: backend });
    const [pending] = await project.listMemoryCandidates({});
    expect(pending?.evidenceFreshness).toBe("unchanged");
    const stored = (await state.pendingCandidateStore.list("project-a"))[0]!;
    expect(stored.source.repository?.evidenceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.source.excerpt).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain("maxOrderQuantity");
    expect(stored).not.toHaveProperty("evidenceFreshness");

    await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 25;\n");
    expect((await project.listMemoryCandidates({}))[0]?.evidenceFreshness).toBe("changed");
    const edited = await project.updateMemoryCandidate({
      candidateId: stored.id, runId: stored.source.repository!.runId!, expectedUpdatedAt: stored.updatedAt,
      content: "An order's quantity limit is 25.",
    });
    expect(edited).toMatchObject({ evidenceFreshness: "changed", source: { repository: { userEditedAt: edited.updatedAt } } });

    const approved = await project.approveMemoryCandidate({ candidateId: stored.id });
    expect(approved).toMatchObject({ evidenceFreshness: "changed", source: { repository: { userEditedAt: edited.updatedAt } } });
    await git("checkout", "--", "rules.ts");
    expect((await project.getMemory(approved.id))?.evidenceFreshness).toBe("unchanged");
    await unlink(join(root, "rules.ts"));
    expect((await project.getMemory(approved.id))?.evidenceFreshness).toBe("missing");
    expect((await project.listMemories()).find(memory => memory.id === approved.id)?.evidenceFreshness).toBe("missing");
    const persisted = await state.memoryStore.findById("project-a", approved.id);
    expect(persisted).not.toHaveProperty("evidenceFreshness");
    expect(persisted?.source.repository?.evidenceHash).toBe(stored.source.repository?.evidenceHash);

    const { evidenceHash: _hash, ...withoutHash } = persisted!.source.repository!;
    await state.memoryStore.save({ ...persisted!, id: "mem_legacy", source: { ...persisted!.source, repository: withoutHash } });
    expect((await project.getMemory("mem_legacy"))?.evidenceFreshness).toBe("unavailable");

    const updatedMemory = await project.updateMemory({ memoryId: approved.id, content: "An order's quantity limit is 30." });
    expect(updatedMemory).toMatchObject({ evidenceFreshness: "missing", source: { repository: { userEditedAt: updatedMemory.updatedAt } } });
  });

  it("defaults to working-tree contents and scans only the explicitly selected files", async () => {
    const { state, root, extract, run } = await fixture();
    await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 999;\n");
    extract.mockResolvedValue([]);
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    expect(status.source).toBe("working_tree");
    expect(status.availableFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "rules.ts", tracked: true, modified: true }),
      expect.objectContaining({ path: "untracked.ts", tracked: false, modified: true }),
    ]));
    expect(status.availableFiles.map(file => file.path)).not.toContain(".env");
    const selectedPaths = ["rules.ts", "untracked.ts"];
    const plan = await bootstrap.plan({ selectedPaths });
    expect(plan.files.map(file => file.path)).toEqual(["rules.ts", "untracked.ts"]);
    expect(plan.source).toBe("working_tree");
    const result = await bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths,
    });
    expect(result).toMatchObject({ state: "completed", scannedFiles: 2, runId: expect.any(String) });
    expect(extract.mock.calls.map(([input]) => input.transcript)).toEqual(expect.arrayContaining([
      "export const maxOrderQuantity = 999;\n", "export const untrackedSecret = 123;\n",
    ]));
    expect((await state.pendingCandidateStore.list("project-a"))).toEqual([]);
    expect(root).toBeTruthy();
  });

  it("refuses a selected working-tree file changed after scope preview", async () => {
    const { state, root, run, extract } = await fixture();
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    const selectedPaths = ["rules.ts"];
    const plan = await bootstrap.plan({ selectedPaths });
    await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 777;\n");
    await expect(bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths,
    })).rejects.toMatchObject({ code: "BOOTSTRAP_CONSENT_REQUIRED", details: { outcome: "changed_files" } });
    expect(extract).not.toHaveBeenCalled();
    expect((await bootstrap.listRuns()).runs).toEqual([]);
  });

  it.each(["unreadable_files", "partial", "changed_files"] as const)(
    "reports %s when a working-tree file becomes unavailable or changes after admission",
    async outcome => {
      const { state, root, run, extract } = await fixture();
      extract.mockResolvedValue([]);
      const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
      const source = "working_tree";
      const status = await bootstrap.status(source);
      const selectedPaths = outcome === "partial" ? ["rules.ts", "untracked.ts"] : ["rules.ts"];
      const plan = await bootstrap.plan({ selectedPaths, source });
      let admitted = false;
      const decision = bootstrap.decide({
        decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths, source,
      }, async operation => {
        const result = await operation();
        if (!admitted && typeof result === "object" && result !== null && "record" in result) {
          admitted = true;
          if (outcome === "changed_files") await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 777;\n");
          else await unlink(join(root, "rules.ts"));
        }
        return result;
      });
      const stateName = outcome === "partial" ? "completed" : "failed";
      if (outcome === "changed_files") {
        await expect(decision).rejects.toMatchObject({ code: "BOOTSTRAP_CONSENT_REQUIRED", details: { outcome, runId: expect.any(String) } });
      } else {
        await expect(decision).resolves.toMatchObject({ state: stateName, outcome });
      }
      expect(extract).toHaveBeenCalledTimes(outcome === "partial" ? 1 : 0);
      expect((await bootstrap.listRuns()).runs[0]).toMatchObject({
        state: stateName, outcome, partialCoverage: true,
        coverage: { skipped: 1, skipReasons: outcome === "changed_files" ? { changed: 1 } : { unreadable: 1 } },
      });
    },
  );

  it("does not start a second scan when a stale concurrent accept is admitted after the first scan finishes", async () => {
    const { bootstrap, extract } = await fixture();
    const status = await bootstrap.status();
    const selectedPaths = ["rules.ts"];
    const plan = await bootstrap.plan({ selectedPaths });
    const input = { decision: "accept" as const, consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths };
    let releaseLate!: () => void;
    const firstDone = new Promise<void>(resolve => { releaseLate = resolve; });
    let lateCalls = 0;
    // The late request evaluates status before the first scan, but reaches admission only after it completes.
    const late = bootstrap.decide(input, async operation => {
      if (lateCalls++ > 0) await firstDone;
      return operation();
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    await expect(bootstrap.decide(input)).resolves.toMatchObject({ state: "completed" });
    releaseLate();
    await expect(late).resolves.toMatchObject({ state: "completed" });
    expect(extract).toHaveBeenCalledTimes(1);
    expect((await bootstrap.listRuns()).runs).toHaveLength(1);
  });

  it("reports an unreadable snapshot rather than completing with partial coverage and no analysis", async () => {
    const { bootstrap, extract, run } = await fixture();
    const runCommand = run.getMockImplementation()!;
    let admitted = false;
    run.mockImplementation(async command => admitted && command.args.includes("cat-file")
      ? { exitCode: 128, stdout: "", stderr: "Blob unavailable" }
      : runCommand(command));
    const source = "snapshot";
    const status = await bootstrap.status(source);
    const selectedPaths = ["rules.ts"];
    const plan = await bootstrap.plan({ selectedPaths, source });
    await expect(bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths, source,
    }, async operation => {
      const result = await operation();
      if (typeof result === "object" && result !== null && "record" in result) admitted = true;
      return result;
    })).resolves.toMatchObject({ state: "failed", outcome: "unreadable_files" });
    expect(extract).not.toHaveBeenCalled();
    expect((await bootstrap.listRuns()).runs[0]).toMatchObject({
      state: "failed", outcome: "unreadable_files", partialCoverage: true,
      coverage: { planned: 1, analysed: 0, skipped: 1, skipReasons: { unreadable: 1 } },
    });
  });

  it("applies nested ignore rules to untracked files and omits deleted tracked files from discovery", async () => {
    const { state, root, git, run, extract } = await fixture();
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "kept.md"), "# Kept\n");
    await writeFile(join(root, "docs", "draft.md"), "# Draft\n");
    await writeFile(join(root, "docs", ".gitignore"), "draft.md\n");
    await writeFile(join(root, "removed.ts"), "export const removed = true;\n");
    await git("add", "removed.ts");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Add file to remove");
    await unlink(join(root, "removed.ts"));
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const paths = (await bootstrap.status()).availableFiles.map(file => file.path);
    expect(paths).toEqual(expect.arrayContaining(["rules.ts", "untracked.ts", "docs/kept.md"]));
    expect(paths).not.toContain("docs/draft.md");
    expect(paths).not.toContain("removed.ts");
    await expect(bootstrap.plan({ selectedPaths: ["docs/draft.md"] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("excludes a custom storage directory inside the project and rechecks ignore rules before reading untracked files", async () => {
    const { root, sha } = await fixture();
    await mkdir(join(root, "memory-data"));
    await writeFile(join(root, "memory-data", "memories.json"), "[]\n");
    await writeFile(join(root, "notes.md"), "# Notes\n");
    const scanner = new RepositoryScanner(root, new ExecFileCommandRunner(), join(root, "memory-data"));
    const paths = (await scanner.previewFiles(sha)).files.map(file => file.path);
    expect(paths).toEqual(expect.arrayContaining(["rules.ts", "notes.md"]));
    expect(paths).not.toContain("memory-data/memories.json");
    await expect(scanner.readWorkingFile("memory-data/memories.json")).resolves.toBeUndefined();

    await expect(scanner.readWorkingFile("notes.md")).resolves.toMatchObject({ content: "# Notes\n" });
    await writeFile(join(root, ".gitignore"), "notes.md\n");
    await expect(scanner.readWorkingFile("notes.md")).resolves.toBeUndefined();
  });

  it("scans nothing when the storage directory is the project root", async () => {
    const { root, sha } = await fixture();
    const scanner = new RepositoryScanner(root, new ExecFileCommandRunner(), root);
    await expect(scanner.previewFiles(sha)).resolves.toEqual({ files: [], omitted: 0 });
    await expect(scanner.previewFiles(sha, undefined, "snapshot")).resolves.toEqual({ files: [], omitted: 0 });
    await expect(scanner.files(sha)).resolves.toMatchObject({ paths: [] });
    await expect(scanner.readWorkingFile("rules.ts")).resolves.toBeUndefined();
  });

  it("treats selected filenames as literal Git pathspecs for tracking, ignore and status checks", async () => {
    const { root } = await fixture();
    const git = async (...args: string[]) => exec("git", args, { cwd: root });
    await mkdir(join(root, "docs"));
    await mkdir(join(root, "lib"));
    await writeFile(join(root, "docs", "a.md"), "# A\n");
    await writeFile(join(root, "lib", "[cd].md"), "# Literal\n");
    await writeFile(join(root, "lib", "c.md"), "# C\n");
    await git("add", ".");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Add docs");
    await writeFile(join(root, "docs", "[ab].md"), "# Ignored\n");
    await writeFile(join(root, ".gitignore"), "docs/\\[ab\\].md\n");
    await writeFile(join(root, "lib", "c.md"), "# C changed\n");
    const scanner = new RepositoryScanner(root, new ExecFileCommandRunner());
    await expect(scanner.readWorkingFile("docs/[ab].md")).resolves.toBeUndefined();
    await expect(scanner.readWorkingFile("lib/[cd].md")).resolves.toMatchObject({ tracked: true, modified: false });
  });

  it("never lazily fetches missing partial-clone objects from a promisor remote", async () => {
    const { root, sha } = await fixture();
    await exec("git", ["config", "uploadpack.allowFilter", "true"], { cwd: root });
    const clone = await mkdtemp(join(tmpdir(), "om-partial-"));
    cleanup.push(() => rm(clone, { recursive: true, force: true }));
    await exec("git", ["clone", "-q", "--no-checkout", "--filter=blob:none", pathToFileURL(root).href, clone]);
    // Per-protocol allowances override protocol.allow; they must not re-enable lazy fetching.
    await exec("git", ["config", "protocol.file.allow", "always"], { cwd: clone });
    const missing = async () => (await exec("git", ["rev-list", "--objects", "--missing=print", sha], { cwd: clone })).stdout;
    expect(await missing()).toMatch(/^\?[a-f0-9]+$/m);
    const scanner = new RepositoryScanner(clone, new ExecFileCommandRunner());
    await expect(scanner.read(sha, "rules.ts")).resolves.toBeUndefined();
    // Depending on the Git version, a missing blob is either omitted or fails the preview safely.
    await expect(scanner.previewFiles(sha, undefined, "snapshot").catch((error: Error) => error.message))
      .resolves.toSatisfy(result => typeof result === "string"
        ? result.includes("Could not read the repository files through Git")
        : (result as { files: unknown[] }).files.length === 0);
    await expect(scanner.history(sha, "rules.ts", 1, 1)).resolves.toEqual({ historyStatus: "unavailable", commits: [] });
    expect(await missing()).toMatch(/^\?[a-f0-9]+$/m);
  });

  it("never runs a configured fsmonitor hook while previewing the working tree", async () => {
    // Some hosts inject `core.fsmonitor=false` through GIT_CONFIG_*; clear it so the hook is live.
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "");
    const { root, git, sha } = await fixture();
    const marker = join(root, "fsmonitor-ran");
    const hook = join(root, "fsmonitor.sh");
    await writeFile(hook, `#!/bin/sh\necho ran >> '${marker.replace(/\\/g, "/")}'\nprintf '2\\0/'\n`, { mode: 0o755 });
    await git("config", "core.fsmonitor", hook.replace(/\\/g, "/"));
    await git("status", "--short");
    await expect(stat(marker)).resolves.toBeDefined();
    await rm(marker);
    await new RepositoryScanner(root, new ExecFileCommandRunner()).previewFiles(sha);
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("analyses committed content only when the snapshot source is chosen explicitly", async () => {
    const { state, root, run, extract } = await fixture();
    await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 999;\n");
    extract.mockResolvedValue([]);
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const workingStatus = await bootstrap.status();
    const status = await bootstrap.status("snapshot");
    expect(status.source).toBe("snapshot");
    expect(status.consentToken).not.toBe(workingStatus.consentToken);
    expect(status.availableFiles.map(file => file.path)).toEqual(["rules.ts"]);
    const plan = await bootstrap.plan({ selectedPaths: ["rules.ts"], source: "snapshot" });
    expect(plan.selectionToken).not.toBe((await bootstrap.plan({ selectedPaths: ["rules.ts"] })).selectionToken);
    await expect(bootstrap.decide({
      decision: "accept", consentToken: workingStatus.consentToken, selectionToken: plan.selectionToken,
      selectedPaths: ["rules.ts"], source: "snapshot",
    })).rejects.toMatchObject({ code: "BOOTSTRAP_CONSENT_REQUIRED" });
    expect(await bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken,
      selectedPaths: ["rules.ts"], source: "snapshot",
    })).toMatchObject({ state: "completed", scannedFiles: 1 });
    expect(extract).toHaveBeenCalledWith(expect.objectContaining({ transcript: "export const maxOrderQuantity = 10;\n" }));
  });

  it("marks modified and untracked working-tree evidence as uncommitted without Git attribution", async () => {
    const { state, root, run, extract } = await fixture();
    await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 10;\nexport const minOrderQuantity = 1;\n");
    extract.mockImplementation(async input => [candidate({
      content: input.transcript!.includes("untracked") ? "Untracked value is 123." : "An order's quantity limit is 10.",
      source: {
        kind: "session", evidenceClassification: "observed_implementation",
        excerpt: input.transcript!.includes("untracked") ? "export const untrackedSecret = 123;" : "export const maxOrderQuantity = 10;",
      },
    })]);
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    const selectedPaths = ["rules.ts", "untracked.ts"];
    const plan = await bootstrap.plan({ selectedPaths });
    expect(await bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken,
      selectedPaths, lookupPullRequests: true,
    })).toMatchObject({ state: "completed", pendingCount: 2 });
    const evidence = (await state.pendingCandidateStore.list("project-a")).map(item => item.source.repository);
    for (const path of selectedPaths) {
      expect(evidence.find(item => item?.filePath === path)).toMatchObject({
        workingTree: true, uncommitted: true,
        historyStatus: "unavailable", commits: [], pullRequests: [],
      });
    }
    expect(run.mock.calls.some(([command]) => command.args.includes("blame") || command.executable === "gh")).toBe(false);
    // No persisted digest may let someone confirm guessed file contents offline.
    const plainDigests = await Promise.all(selectedPaths.map(async path => createHash("sha256").update(await readFile(join(root, path))).digest("hex")));
    const bootstrapDir = join(state.storageDir, "bootstrap");
    const persisted = JSON.stringify(evidence) + (await Promise.all((await readdir(bootstrapDir, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => readFile(join(entry.parentPath, entry.name), "utf8")))).join("");
    expect(persisted).toContain("selectionToken");
    for (const digest of plainDigests) expect(persisted).not.toContain(digest);
    expect(evidence.every(item => item?.contentHash === undefined)).toBe(true);
  });

  it("detects assume-unchanged edits from the snapshot blob and does not attribute them", async () => {
    const { state, root, git, run, extract } = await fixture();
    await git("update-index", "--assume-unchanged", "rules.ts");
    await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 77;\n");
    extract.mockImplementation(async () => [candidate({
      content: "An order's quantity limit is 77.",
      source: { kind: "session", evidenceClassification: "observed_implementation", excerpt: "export const maxOrderQuantity = 77;" },
    })]);
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    expect(status.availableFiles.find(file => file.path === "rules.ts")).toMatchObject({ tracked: true, modified: true });
    const plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    await bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken,
      selectedPaths: ["rules.ts"], lookupPullRequests: true,
    });
    const [pending] = await state.pendingCandidateStore.list("project-a");
    expect(pending?.source.repository).toMatchObject({ uncommitted: true, historyStatus: "unavailable", commits: [], pullRequests: [] });
    expect(run.mock.calls.some(([command]) => command.args.includes("blame") || command.executable === "gh")).toBe(false);
  });

  it("replaces provider-controlled reason and unsafe tags before persisting proposals", async () => {
    const { state, run, extract } = await fixture();
    const sourceBlock = Array.from({ length: 40 }, (_, i) => `export function leaked${i}() { return ${i}; }`).join("\n");
    extract.mockImplementation(async () => [candidate({
      content: "An order's quantity limit is 10.", reason: sourceBlock,
      tags: ["orders", "limits", "orders", sourceBlock, "has space", "x".repeat(41)],
      source: { kind: "session", evidenceClassification: "observed_implementation", excerpt: "export const maxOrderQuantity = 10;" },
    })]);
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    const plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    await bootstrap.decide({ decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths: ["rules.ts"] });
    const [pending] = await state.pendingCandidateStore.list("project-a");
    expect(pending).toMatchObject({ reason: "Proposed from verified repository evidence during repository bootstrap.", tags: ["orders", "limits"] });
    expect(JSON.stringify(pending)).not.toContain("leaked");
  });

  it.each([
    ["git_repository", false],
    ["initial_commit", true],
  ] as const)("gives %s prerequisite guidance without scanning a folder lacking a Git snapshot", async (prerequisite, initGit) => {
    const root = await mkdtemp(join(tmpdir(), "om-bootstrap-plain-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    if (initGit) await exec("git", ["init"], { cwd: root });
    await writeFile(join(root, "README.md"), "# Plain folder\n");
    await writeFile(join(root, ".env"), "PASSWORD=fixture-excluded-value\n");
    const service = createOpenMembraneService();
    cleanup.push(() => service.close());
    const state = await service.projectState({ projectRoot: root, projectId: "plain", storageBackend: "json" });
    const extract = vi.fn<MemoryExtractor["extract"]>(async () => []);
    const realRunner = new ExecFileCommandRunner();
    const run = vi.fn((command: Command) => realRunner.run(command));
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    expect(status).toMatchObject({ canScan: false, prerequisite, availableFiles: [], omittedFiles: 0 });
    expect(status.message).toMatch(prerequisite === "git_repository" ? /not inside a Git repository.*never scans every file/ : /no commits yet/);
    await expect(bootstrap.plan({ selectedPaths: ["README.md"] })).rejects.toMatchObject({
      code: "BOOTSTRAP_PREREQUISITE", safeMessage: status.message,
    });
    expect(run.mock.calls.some(([command]) => ["ls-files", "ls-tree", "show", "cat-file"].some(name => command.args.includes(name)))).toBe(false);
    expect(extract).not.toHaveBeenCalled();
  });

  it("cancels the provider request and discards its late result", async () => {
    const { state, run } = await fixture();
    let finishExtraction!: (value: MemoryCandidate[]) => void;
    let started!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const extract = vi.fn<MemoryExtractor["extract"]>(() => {
      started();
      return new Promise(resolve => { finishExtraction = resolve; });
    });
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    const plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    const decision = bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken,
      selectedPaths: ["rules.ts"],
    });
    await startedPromise;
    const preview = vi.spyOn(RepositoryScanner.prototype, "previewFiles");
    const activeStatus = await bootstrap.status();
    expect(activeStatus).toMatchObject({ state: "running", runId: expect.any(String), availableFiles: [] });
    expect(preview).not.toHaveBeenCalled();
    await bootstrap.cancel(activeStatus.runId!);
    finishExtraction([candidate({
      content: "The maximum order quantity is 10.",
      source: { kind: "session", excerpt: "export const maxOrderQuantity = 10;", evidenceClassification: "observed_implementation" },
    })]);
    await expect(decision).resolves.toMatchObject({ state: "cancelled", outcome: "cancelled" });
    expect(await state.pendingCandidateStore.list("project-a")).toEqual([]);
    expect((await bootstrap.listRuns()).runs[0]).toMatchObject({ runId: activeStatus.runId, state: "cancelled", outcome: "cancelled", endedAt: expect.any(String) });
  });

  it("reads final cancel and decide status through the persistence serializer", async () => {
    const { state, run } = await fixture();
    let serializing = false;
    let checking = false;
    const unserialized: string[] = [];
    const serialize = async <T>(operation: () => Promise<T>): Promise<T> => {
      serializing = true;
      try { return await operation(); } finally { serializing = false; }
    };
    const read = RepositoryBootstrapStore.prototype.read;
    vi.spyOn(RepositoryBootstrapStore.prototype, "read").mockImplementation(function (this: RepositoryBootstrapStore) {
      if (checking && !serializing) unserialized.push("read");
      return read.call(this);
    });
    const list = state.repositoryBootstrapRunStore.list.bind(state.repositoryBootstrapRunStore);
    vi.spyOn(state.repositoryBootstrapRunStore, "list").mockImplementation(async (...args) => {
      if (checking && !serializing) unserialized.push("history");
      return list(...args);
    });
    let started!: () => void;
    let finishExtraction!: (value: MemoryCandidate[]) => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const extract = vi.fn<MemoryExtractor["extract"]>(() => {
      started();
      return new Promise(resolve => { finishExtraction = resolve; });
    });
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    const plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    const decision = bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths: ["rules.ts"],
    }, serialize);
    await startedPromise;
    const runId = (await bootstrap.status()).runId!;
    checking = true;
    await expect(bootstrap.cancel(runId, serialize)).resolves.toMatchObject({ state: "cancelled" });
    finishExtraction([]);
    await expect(decision).resolves.toMatchObject({ state: "cancelled" });
    expect(unserialized).toEqual([]);
  });

  it("does not persist proposals when cancelled during Git attribution", async () => {
    const { state } = await fixture();
    const realRunner = new ExecFileCommandRunner();
    let blameStarted!: () => void;
    let releaseBlame!: () => void;
    const blameStartedPromise = new Promise<void>(resolve => { blameStarted = resolve; });
    const blameReleased = new Promise<void>(resolve => { releaseBlame = resolve; });
    const runner: CommandRunner = { run: vi.fn(async (command: Command) => {
      if (command.executable === "gh") return { exitCode: 0, stdout: "[]", stderr: "" };
      if (command.args.includes("blame")) {
        blameStarted();
        await blameReleased;
      }
      return realRunner.run(command);
    }) };
    const extract = vi.fn<MemoryExtractor["extract"]>(async () => [candidate({
      content: "The maximum order quantity is 10.",
      source: { kind: "session", excerpt: "export const maxOrderQuantity = 10;", evidenceClassification: "observed_implementation" },
    })]);
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), runner);
    const status = await bootstrap.status();
    const plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    const decision = bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths: ["rules.ts"],
      lookupPullRequests: true,
    });
    await blameStartedPromise;
    await bootstrap.cancel((await bootstrap.status()).runId!);
    releaseBlame();
    await expect(decision).resolves.toMatchObject({ state: "cancelled", outcome: "cancelled", pendingCount: 0 });
    expect(await state.pendingCandidateStore.list("project-a")).toEqual([]);
    expect(vi.mocked(runner.run).mock.calls.some(([command]) => command.executable === "gh")).toBe(false);
  });

  it("owns an admitted run before persisting it so concurrent status reads do not interrupt it", async () => {
    const { state, run, extract } = await fixture();
    extract.mockResolvedValue([]);
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    const plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    const save = RepositoryBootstrapStore.prototype.save;
    let observed: Promise<unknown> | undefined;
    vi.spyOn(RepositoryBootstrapStore.prototype, "save").mockImplementation(async function (this: RepositoryBootstrapStore, record) {
      await save.call(this, record);
      if (record.state === "running" && !observed) observed = bootstrap.status();
    });
    await expect(bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths: ["rules.ts"],
    })).resolves.toMatchObject({ state: "completed" });
    await expect(observed).resolves.toMatchObject({ state: expect.not.stringMatching(/^failed$/) });
    expect((await bootstrap.listRuns()).runs[0]).toMatchObject({ state: "completed" });
  });

  it("plans explicit paths beyond the preview cap and counts omissions without reading them", async () => {
    const { state, root, extract, run } = await fixture();
    for (let i = 0; i < 505; i++) await writeFile(join(root, `f${String(i).padStart(3, "0")}.ts`), `export const v${i} = ${i};\n`);
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const read = vi.spyOn(RepositoryScanner.prototype, "readWorkingFile");
    const status = await bootstrap.status();
    expect(status.availableFiles).toHaveLength(500);
    expect(status.omittedFiles).toBe(7);
    expect(read).toHaveBeenCalledTimes(500);
    const plan = await bootstrap.plan({ selectedPaths: ["untracked.ts"] });
    expect(plan.files.map(file => file.path)).toEqual(["untracked.ts"]);
    expect(plan.omittedFiles).toBe(506);
  });

  it("never runs repository-configured textconv drivers, clean filters or fsmonitor hooks", async () => {
    const { root, git, bootstrap, run } = await fixture();
    const marker = join(root, ".git", "textconv-ran").replace(/\\/g, "/");
    const filterMarker = join(root, ".git", "filter-ran").replace(/\\/g, "/");
    await git("config", "diff.probe.textconv", `touch "${marker}"; cat`);
    await git("config", "filter.probe.clean", `touch "${filterMarker}"; cat`);
    await writeFile(join(root, ".git", "info", "attributes"), "*.ts diff=probe filter=probe\n");
    // Prove both probes are live in this Git before asserting the scan avoids them.
    await git("blame", "--", "rules.ts");
    await expect(stat(marker)).resolves.toBeDefined();
    await rm(marker);
    await writeFile(join(root, "rules.ts"), "export const changed = true;\n");
    await git("status", "--porcelain");
    await expect(stat(filterMarker)).resolves.toBeDefined();
    await rm(filterMarker);

    const status = await bootstrap.status();
    expect(status.availableFiles).toContainEqual(expect.objectContaining({ path: "rules.ts", tracked: true, modified: true }));
    const result = await bootstrap.decide({ decision: "accept", consentToken: status.consentToken });
    expect(result).toMatchObject({ state: "completed" });
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(filterMarker)).rejects.toMatchObject({ code: "ENOENT" });
    // fsmonitor hooks and clean filters run through status/diff index refreshes, which the scan never performs.
    const commands = run.mock.calls.map(([command]) => command.args);
    expect(commands.filter(args => args.includes("status") || args.includes("diff") || args.includes("show"))).toEqual([]);
  });

  it("bounds candidate output and preserves the partial result when the limit is reached", async () => {
    const { state, root, git, sha, run } = await fixture();
    const excerpts = Array.from({ length: 401 }, (_, index) => `export const rule${index} = ${index};`);
    await writeFile(join(root, "facts.md"), excerpts.join("\n") + "\n");
    await git("add", "facts.md");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Add repository facts");
    run.mockImplementation(async command => {
      if (command.executable === "git" && command.args.includes("blame")) {
        return { exitCode: 0, stdout: `${sha} 1 1\ncommitter-time 1577934245\n`, stderr: "" };
      }
      if (command.executable === "git" && command.args.includes("--is-shallow-repository")) {
        return { exitCode: 0, stdout: "false\n", stderr: "" };
      }
      return new ExecFileCommandRunner().run(command);
    });
    const extract = vi.fn(async (): Promise<MemoryCandidate[]> => excerpts.map((excerpt, index) => candidate({
      content: `Repository rule ${index} has value ${index}.`,
      source: { kind: "session", excerpt, evidenceClassification: "observed_implementation" },
    })));
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    const status = await bootstrap.status();
    const plan = await bootstrap.plan({ selectedPaths: ["facts.md"] });
    const result = await bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken,
      selectedPaths: ["facts.md"],
    });
    expect(result).toMatchObject({
      state: "failed", extractedCandidateCount: 400, maxCandidates: 400,
      outputLimitReached: true, processedFileCount: 1, plannedFileCount: 1, outcome: "budget_exhausted",
    });
    expect((await bootstrap.listRuns()).runs[0]).toMatchObject({ outcome: "budget_exhausted", budgetLimit: "candidates", candidates: { extracted: 400 } });
  }, 120_000);

  it("caps explicit retries after repeated extraction failures", async () => {
    const { state, run } = await fixture();
    const extract = vi.fn(async () => { throw new Error("provider unavailable"); });
    const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    let status = await bootstrap.status();
    let plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    const decide = (decision: "accept" | "retry") => bootstrap.decide({
      decision, consentToken: status.consentToken, selectionToken: plan.selectionToken,
      selectedPaths: ["rules.ts"],
    });
    await expect(decide("accept")).rejects.toThrow("provider unavailable");
    for (let retry = 0; retry < 3; retry++) {
      status = await bootstrap.status();
      plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
      await expect(decide("retry")).rejects.toThrow("provider unavailable");
    }
    status = await bootstrap.status();
    plan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    expect(status).toMatchObject({ retryCount: 3, maxRetries: 3 });
    await expect(decide("retry")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(extract).toHaveBeenCalledTimes(4);
  });

  it("allows an explicit new run after completion without duplicating pending knowledge", async () => {
    const { state, bootstrap, extract } = await fixture();
    const initialStatus = await bootstrap.status();
    const initialPlan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    const first = await bootstrap.decide({
      decision: "accept", consentToken: initialStatus.consentToken,
      selectionToken: initialPlan.selectionToken, selectedPaths: ["rules.ts"],
    });
    const rerunStatus = await bootstrap.status();
    const rerunPlan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    const rerun = await bootstrap.decide({
      decision: "retry", consentToken: rerunStatus.consentToken,
      selectionToken: rerunPlan.selectionToken, selectedPaths: ["rules.ts"],
    });
    expect(rerun).toMatchObject({ state: "completed", retryCount: 0, pendingCount: 0 });
    expect(rerun.runId).not.toBe(first.runId);
    expect(extract).toHaveBeenCalledTimes(2);
    expect(await state.pendingCandidateStore.list("project-a")).toHaveLength(1);
  });

  it("admits a refreshed retry after HEAD advances past a finished run", async () => {
    const { root, git, sha, bootstrap } = await fixture();
    const initialStatus = await bootstrap.status();
    const initialPlan = await bootstrap.plan({ selectedPaths: ["rules.ts"] });
    await bootstrap.decide({
      decision: "accept", consentToken: initialStatus.consentToken,
      selectionToken: initialPlan.selectionToken, selectedPaths: ["rules.ts"],
    });
    await writeFile(join(root, "docs.md"), "Orders ship within two days.\n");
    await git("add", "docs.md");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Document shipping");
    const advanced = await git("rev-parse", "HEAD");
    const status = await bootstrap.status();
    expect(status.snapshotCommit).toBe(sha);
    const plan = await bootstrap.plan({ selectedPaths: ["rules.ts", "docs.md"] });
    const rerun = await bootstrap.decide({
      decision: "retry", consentToken: status.consentToken,
      selectionToken: plan.selectionToken, selectedPaths: ["rules.ts", "docs.md"],
    });
    expect(rerun).toMatchObject({ state: "completed", snapshotCommit: advanced, scannedFiles: 2 });
  });

  it("builds the retrieval invitation without previewing repository files", async () => {
    const { bootstrap, run } = await fixture();
    run.mockClear();
    const invitation = await bootstrap.invitation();
    expect(invitation).toMatchObject({ state: "consent_required", availableFiles: [], snapshotCommit: expect.any(String) });
    expect(run.mock.calls.some(([command]) => ["ls-tree", "ls-files", "show", "cat-file"].some(name => command.args.includes(name)))).toBe(false);
    await bootstrap.decide({ decision: "decline" });
    run.mockClear();
    await expect(bootstrap.invitation()).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("omits deleted tracked files from the working-tree preview", async () => {
    const { root, bootstrap } = await fixture();
    await unlink(join(root, "rules.ts"));
    const status = await bootstrap.status("working_tree");
    expect(status.availableFiles.map(file => file.path)).toEqual(["untracked.ts"]);
    await expect(bootstrap.plan({ selectedPaths: ["untracked.ts"], source: "working_tree" }))
      .resolves.toMatchObject({ files: [{ path: "untracked.ts" }] });
  });

  it.each(["llm", "anthropic"] as const)("pins the consented %s SDK endpoint despite hidden environment overrides", async provider => {
    vi.stubEnv("OPENMEMBRANE_EXTRACTION_PROVIDER", provider);
    vi.stubEnv("OPENMEMBRANE_EXTRACTION_ENABLED", "true");
    vi.stubEnv("OPENMEMBRANE_EXTRACTION_API_KEY", "fixture-only-key");
    vi.stubEnv("OPENMEMBRANE_EXTRACTION_BASE_URL", undefined);
    vi.stubEnv("OPENAI_BASE_URL", "https://unapproved.example.invalid/v1");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://unapproved.example.invalid");
    const { state } = await fixture();
    const bootstrap = scopedBootstrap(state.repositoryBootstrap);
    const endpoint = provider === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1";
    const status = await bootstrap.status();
    expect(status.extractionDestination).toContain(endpoint);
    const extract = provider === "anthropic"
      ? vi.spyOn(AnthropicMemoryExtractor.prototype, "extract")
      : vi.spyOn(LlmMemoryExtractor.prototype, "extract");
    extract.mockImplementation(async function (this: AnthropicMemoryExtractor | LlmMemoryExtractor) {
      expect(Reflect.get(this, "client")).toMatchObject({ baseURL: endpoint });
      return [];
    });
    vi.stubEnv("OPENAI_BASE_URL", "https://changed.example.invalid/v1");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://changed.example.invalid");
    expect((await bootstrap.status()).consentToken).toBe(status.consentToken);
    expect(await bootstrap.decide({ decision: "accept", consentToken: status.consentToken }))
      .toMatchObject({ state: "completed" });
    expect(extract).toHaveBeenCalledOnce();
  });

  it("binds a configured Anthropic endpoint to the displayed destination and SDK client", async () => {
    vi.stubEnv("OPENMEMBRANE_EXTRACTION_PROVIDER", "anthropic");
    vi.stubEnv("OPENMEMBRANE_EXTRACTION_ENABLED", "true");
    vi.stubEnv("OPENMEMBRANE_EXTRACTION_API_KEY", "fixture-only-key");
    const endpoint = "http://localhost:11434/anthropic";
    vi.stubEnv("OPENMEMBRANE_EXTRACTION_BASE_URL", endpoint);
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://unapproved.example.invalid");
    const { state } = await fixture();
    const bootstrap = scopedBootstrap(state.repositoryBootstrap);
    const status = await bootstrap.status();
    expect(status.extractionDestination).toContain(endpoint);
    const extract = vi.spyOn(AnthropicMemoryExtractor.prototype, "extract").mockImplementation(async function (this: AnthropicMemoryExtractor) {
      expect(Reflect.get(this, "client")).toMatchObject({ baseURL: endpoint });
      return [];
    });
    expect(await bootstrap.decide({ decision: "accept", consentToken: status.consentToken }))
      .toMatchObject({ state: "completed" });
    expect(extract).toHaveBeenCalledOnce();
  });

  it("accepts canonical root aliases and scans monorepo project subdirectories", async () => {
    const { root, sha, state, service, bootstrap, git } = await fixture();
    const alias = join(root, "root-alias");
    await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
    cleanup.push(() => unlink(alias));
    const runner = new ExecFileCommandRunner();
    expect(await new RepositoryScanner(alias, runner).snapshot()).toBe(sha);
    const ref = { projectRoot: alias, projectId: "project-a", storageBackend: state.storageBackend };
    expect(await service.projectState(ref)).toBe(state);
    const direct = await service.forProject({ ...ref, projectRoot: root });
    const aliased = await service.forProject(ref);
    expect(aliased).toBe(direct);
    expect((await aliased.getRepositoryBootstrapStatus()).consentToken)
      .toBe((await direct.getRepositoryBootstrapStatus()).consentToken);
    await bootstrap.decide({ decision: "decline" });
    expect((await aliased.getRepositoryBootstrapStatus()).state).toBe("declined");
    const reopened = createOpenMembraneService();
    cleanup.push(() => reopened.close());
    const restored = await reopened.forProject(ref);
    expect((await restored.getRepositoryBootstrapStatus()).state).toBe("declined");
    await bootstrap.decide({ decision: "retry", consentToken: (await bootstrap.status()).consentToken });
    expect(await restored.getRepositoryBootstrapStatus()).toMatchObject({ state: "completed", pendingCount: 1 });
    const nested = join(root, "nested");
    await mkdir(nested);
    await writeFile(join(nested, "nested-rule.ts"), "export const retryLimit = 3;\n");
    await git("add", "nested/nested-rule.ts");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Add nested project rule");
    const nestedScanner = new RepositoryScanner(nested, runner);
    const nestedSnapshot = await nestedScanner.snapshot();
    expect(nestedSnapshot).toBeDefined();
    const preview = await nestedScanner.previewFiles(nestedSnapshot!);
    expect(preview.files.map(file => file.path)).toContain("nested-rule.ts");
    expect(await nestedScanner.read(nestedSnapshot!, "nested-rule.ts")).toContain("retryLimit");
    expect(await nestedScanner.history(nestedSnapshot!, "nested-rule.ts", 1, 1)).toMatchObject({
      historyStatus: "available", commits: [{ sha: nestedSnapshot }],
    });
  });

  it.each(["json", "sqlite"] as const)("requires consent and preserves code/commit/PR evidence through %s approval", async backend => {
    const { root, sha, state, extract, run, bootstrap } = await fixture(backend);
    const status = await bootstrap.status();
    expect(status).toMatchObject({ state: "consent_required", canScan: true, snapshotCommit: sha });
    expect(extract).not.toHaveBeenCalled();
    expect(run.mock.calls.some(([command]) => command.executable === "gh")).toBe(false);
    await expect(bootstrap.decide({ decision: "accept", consentToken: "0".repeat(64) })).rejects.toMatchObject({ code: "BOOTSTRAP_CONSENT_REQUIRED" });
    expect(extract).not.toHaveBeenCalled();
    const result = await bootstrap.decide({ decision: "accept", consentToken: status.consentToken, lookupPullRequests: true });
    expect(result).toMatchObject({ state: "completed", pendingCount: 1, scannedFiles: 1, skippedFiles: 0 });
    expect(extract).toHaveBeenCalledWith(expect.objectContaining({ transcript: "export const maxOrderQuantity = 10;\n" }));
    expect(await state.memoryStore.list("project-a")).toEqual([]);
    const pending = (await state.pendingCandidateStore.list("project-a"))[0]!;
    expect(pending.recommendedAction).toBe("ask_user");
    expect(pending.source.excerpt).toBeUndefined();
    expect(pending.source.repository?.uncommitted).toBeUndefined();
    expect(pending.source.repository).toMatchObject({
      filePath: "rules.ts", startLine: 1, endLine: 1, snapshotCommit: sha, attribution: "line_history",
      evidenceClassification: "observed_implementation",
      historyStatus: "available", commits: [{ sha, committedAt: "2020-01-02T03:04:05.000Z" }],
      pullRequestStatus: "resolved", pullRequests: [{ number: 7, url: "https://github.com/example/project/pull/7" }],
    });
    const approved = await state.approvalService.approve("project-a", pending.id);
    expect(approved.source.repository).toEqual(pending.source.repository);
    await bootstrap.decide({ decision: "accept", consentToken: status.consentToken });
    expect(extract).toHaveBeenCalledOnce();
  });

  it("persists a decline across service recreation and rejects stale snapshot consent", async () => {
    const { root, state, bootstrap, extract, run, git } = await fixture();
    const status = await bootstrap.status();
    await bootstrap.decide({ decision: "decline" });
    const reopened = scopedBootstrap(new RepositoryBootstrapService(state, config, () => ({ extract }), { run }));
    expect((await reopened.status()).state).toBe("declined");
    await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 999;\n");
    await git("add", "rules.ts");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Change limit");
    await expect(reopened.decide({ decision: "retry", consentToken: status.consentToken })).rejects.toMatchObject({ code: "BOOTSTRAP_CONSENT_REQUIRED" });
    expect(extract).not.toHaveBeenCalled();
    const changedProvider = scopedBootstrap(new RepositoryBootstrapService(state, { ...config, baseUrl: "https://another.example/v1" }, () => ({ extract }), { run }));
    await expect(changedProvider.decide({ decision: "retry", consentToken: (await reopened.status()).consentToken }))
      .rejects.toMatchObject({ code: "BOOTSTRAP_CONSENT_REQUIRED" });
  });

  it.each([false, true])("does not attribute a terminating excerpt newline to the following line (following line: %s)", async followingLine => {
    const { root, git, sha, state, bootstrap, extract, run } = await fixture();
    const excerpt = "export const maxOrderQuantity = 10;\n";
    if (followingLine) {
      await writeFile(join(root, "rules.ts"), excerpt + "export const shippingDays = 3;\n");
      await git("add", "rules.ts");
      await git("-c", "commit.gpgSign=false", "commit", "-m", "Add unrelated shipping rule");
    }
    extract.mockResolvedValueOnce([candidate({
      content: "An order's quantity limit is 10.",
      source: { kind: "session", excerpt, evidenceClassification: "observed_implementation" },
    })]);
    expect(await bootstrap.decide({
      decision: "accept", consentToken: (await bootstrap.status()).consentToken, lookupPullRequests: true,
    })).toMatchObject({ state: "completed", pendingCount: 1 });
    expect((await state.pendingCandidateStore.list("project-a"))[0]?.source.repository).toMatchObject({
      startLine: 1, endLine: 1, historyStatus: "available",
      commits: [{ sha, committedAt: "2020-01-02T03:04:05.000Z" }],
    });
    const lookups = run.mock.calls.filter(([command]) => command.executable === "gh");
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.[0].args).toContain(`repos/example/project/commits/${sha}/pulls?per_page=100`);
  });

  it("reports the fixed scan snapshot when HEAD changes during extraction", async () => {
    const { root, state, sha, bootstrap, extract, git } = await fixture();
    extract.mockImplementationOnce(async () => {
      await writeFile(join(root, "rules.ts"), "export const maxOrderQuantity = 999;\n");
      await git("add", "rules.ts");
      await git("-c", "commit.gpgSign=false", "commit", "-m", "Change HEAD during extraction");
      expect(await git("rev-parse", "HEAD")).not.toBe(sha);
      expect(await bootstrap.status()).toMatchObject({ state: "running", snapshotCommit: sha });
      return [];
    });
    expect(await bootstrap.decide({ decision: "accept", consentToken: (await bootstrap.status()).consentToken }))
      .toMatchObject({ state: "completed", snapshotCommit: sha });
    expect(await state.pendingCandidateStore.list("project-a")).toEqual([]);
  });

  it("scans an eligible file in a tree listing larger than the subprocess default buffer", async () => {
    const { root, git } = await fixture();
    const blob = await git("rev-parse", "HEAD:rules.ts");
    const index = Array.from({ length: 18_000 }, (_, i) => `100644 ${blob}\tgenerated/file${i}.ts\n`).join("");
    await new Promise<void>((resolve, reject) => {
      const child = execFile("git", ["update-index", "--index-info"], { cwd: root }, error => {
        if (error) reject(error);
        else resolve();
      });
      child.stdin!.end(index);
    });
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Add large generated tree");
    const runner = new ExecFileCommandRunner();
    const run = vi.spyOn(runner, "run");
    const scanner = new RepositoryScanner(root, runner);
    const snapshot = await git("rev-parse", "HEAD");
    expect(await scanner.files(snapshot)).toEqual({ paths: ["rules.ts"], skipped: 18_001 });
    expect(Buffer.byteLength((await run.mock.results[0]!.value).stdout)).toBeGreaterThan(1024 * 1024);
  });

  it("redacts multiline secrets without shifting evidence lines and never persists unsafe excerpts or metadata", async () => {
    const { state, git, root, run } = await fixture();
    await writeFile(join(root, "rules.ts"), "-----BEGIN PRIVATE KEY-----\nFAKE_FIXTURE_ONLY sk-proj-abcdefghijklmnopqrstuvwxyz123456\n-----END PRIVATE KEY-----\nexport const maxOrderQuantity = 10;\n");
    await git("add", "rules.ts");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Fixture redaction");
    const extract = vi.fn<MemoryExtractor["extract"]>(async input => {
      expect(input.transcript).not.toContain("FAKE_FIXTURE_ONLY");
      expect(input.transcript).not.toContain("BEGIN PRIVATE KEY");
      expect(input.transcript).not.toContain("sk-proj-");
      return [
        candidate({ content: "Orders have a maximum quantity of 10.", source: { kind: "session", excerpt: "export const maxOrderQuantity = 10;", evidenceClassification: "observed_implementation" } }),
        candidate({ content: "Unsafe metadata should be discarded.", reason: "sk-proj-abcdefghijklmnopqrstuvwxyz123456", source: { kind: "session", excerpt: "export const maxOrderQuantity = 10;", evidenceClassification: "observed_implementation" } }),
        candidate({ content: "An invented fact cannot be supported.", source: { kind: "session", excerpt: "invented source evidence", evidenceClassification: "inference" } }),
      ];
    });

    const bootstrap = scopedBootstrap(new RepositoryBootstrapService(state, config, () => ({ extract }), { run }));
    const result = await bootstrap.decide({ decision: "accept", consentToken: (await bootstrap.status()).consentToken });
    expect(result).toMatchObject({ state: "completed", pendingCount: 1, rejectedCount: 2 });
    const pending = await state.pendingCandidateStore.list("project-a");
    expect(pending[0]?.source.repository?.startLine).toBe(4);
    expect(JSON.stringify(pending)).not.toContain("sk-proj-");
    expect(run.mock.calls.some(([command]) => command.executable === "gh")).toBe(false);
  });

  it.each(["reason", "tags"] as const)("rejects quoted credentials in provider %s before serialization obscures detection", async field => {
    const { state, bootstrap, extract } = await fixture();
    const secret = 'password = "fixture-only-password"';
    extract.mockResolvedValueOnce([candidate({
      content: "An order's quantity limit is 10.",
      source: { kind: "session", excerpt: "export const maxOrderQuantity = 10;", evidenceClassification: "observed_implementation" },
      ...(field === "reason" ? { reason: secret } : { tags: [secret] }),
    })]);
    expect(await bootstrap.decide({ decision: "accept", consentToken: (await bootstrap.status()).consentToken }))
      .toMatchObject({ state: "completed", pendingCount: 0, rejectedCount: 1 });
    expect(await state.pendingCandidateStore.list("project-a")).toEqual([]);
    expect(await state.memoryStore.list("project-a")).toEqual([]);
    expect(JSON.stringify([
      await state.auditLogStore.list("project-a"), await state.diagnosticsLogStore.list("project-a"),
    ])).not.toContain("fixture-only-password");
  });

  it("redacts JSON-quoted credentials from committed files before provider extraction", async () => {
    const { state, root, git, bootstrap, extract } = await fixture();
    const secret = "fixture-only-json-secret-123456";
    await writeFile(join(root, "rules.json"), `{"password": "${secret}", "rule": "quantity <= 10"}\n`);
    await git("add", "rules.json");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Add JSON rule fixture");
    extract.mockImplementationOnce(async (input: Parameters<MemoryExtractor["extract"]>[0]): Promise<MemoryCandidate[]> => {
      expect(input.transcript).not.toContain(secret);
      expect(input.transcript).toContain("[REDACTED:secret]");
      expect(input.transcript).toContain('"rule": "quantity <= 10"');
      return [];
    });
    expect(await bootstrap.decide({ decision: "accept", consentToken: (await bootstrap.status()).consentToken }))
      .toMatchObject({ state: "completed", scannedFiles: 2 });
  });

  it("reports partial failure and starts an explicit retry as a deduplicated new run", async () => {
    const { state, root, git, run } = await fixture();
    await writeFile(join(root, "other.ts"), "export const shippingDays = 3;\n");
    await git("add", "other.ts");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Add shipping limit");
    let fail = true;
    const extract = vi.fn<MemoryExtractor["extract"]>(async input => {
      if (input.transcript?.includes("maxOrderQuantity") && fail) throw new Error("Provider unavailable");
      return [candidate({
        content: input.transcript?.includes("shippingDays") ? "Shipping takes three days." : "The maximum order quantity is 10.",
        source: { kind: "session", excerpt: input.transcript!.trim(), evidenceClassification: "observed_implementation" },
      })];
    });
    const bootstrap = scopedBootstrap(new RepositoryBootstrapService(state, config, () => ({ extract }), { run }));
    const status = await bootstrap.status();
    await expect(bootstrap.decide({ decision: "accept", consentToken: status.consentToken })).rejects.toThrow("Provider unavailable");
    const partial = await bootstrap.status();
    expect(partial).toMatchObject({ state: "failed", pendingCount: 1, scannedFiles: 1 });
    expect((await state.diagnosticsLogStore.list("project-a")).some(event => event.code === "REPOSITORY_SCAN_FAILED")).toBe(true);
    fail = false;
    const retried = await bootstrap.decide({ decision: "retry", consentToken: partial.consentToken });
    expect(retried).toMatchObject({ state: "completed", pendingCount: 1, scannedFiles: 2, retryCount: 1 });
    expect(retried.runId).not.toBe(partial.runId);
    expect(extract.mock.calls.filter(([input]) => input.transcript?.includes("shippingDays"))).toHaveLength(2);
  });

  it("merges overlapping secret matches without corrupting subsequent evidence", async () => {
    const { state, git, root, run } = await fixture();
    await writeFile(join(root, "rules.ts"), 'const password = "postgres://user:longpassword@localhost/database";\nexport const maxOrderQuantity = 10;\n');
    await git("add", "rules.ts");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Fixture overlapping redaction");
    const extract = vi.fn<MemoryExtractor["extract"]>(async input => {
      expect(input.transcript).not.toContain("longpassword");
      expect(input.transcript?.split("\n")).toHaveLength(3);
      expect(input.transcript).toContain("\nexport const maxOrderQuantity = 10;\n");
      return [candidate({
        content: "Orders have a maximum quantity of 10.",
        source: { kind: "session", excerpt: "export const maxOrderQuantity = 10;", evidenceClassification: "observed_implementation" },
      })];
    });
    const bootstrap = scopedBootstrap(new RepositoryBootstrapService(state, config, () => ({ extract }), { run }));
    expect(await bootstrap.decide({ decision: "accept", consentToken: (await bootstrap.status()).consentToken }))
      .toMatchObject({ state: "completed", pendingCount: 1 });
    expect((await state.pendingCandidateStore.list("project-a"))[0]?.source.repository)
      .toMatchObject({ startLine: 2, endLine: 2, historyStatus: "available" });
  });

  it("keeps shallow or unavailable history explicit and never invents a PR", async () => {
    const runner: CommandRunner = { run: async command => ({
      exitCode: command.executable === "gh" ? 1 : 0, stderr: "",
      stdout: command.args.includes("--is-shallow-repository") ? "true\n"
        : command.args.includes("blame") ? `${"a".repeat(40)} 1 1 1\ncommitter-time 1577934245\n\tcode\n`
          : command.args.includes("origin") ? "https://github.com/example/project.git" : "",
    }) };
    const scanner = new RepositoryScanner(process.cwd(), runner);
    expect(await scanner.history("a".repeat(40), "rules.ts", 1, 1)).toMatchObject({ historyStatus: "shallow" });
    expect(await scanner.pullRequests("a".repeat(40))).toEqual({ pullRequestStatus: "unavailable", pullRequests: [] });
  });

  it.each([false, true])("awaits sanitized provider diagnostics through the persistence serializer (failed: %s)", async failed => {
    const { state, run } = await fixture();
    let serializing = false;
    const serialize = async <T>(operation: () => Promise<T>): Promise<T> => {
      serializing = true;
      try { return await operation(); } finally { serializing = false; }
    };
    const append = state.diagnosticsLogStore.append.bind(state.diagnosticsLogStore);
    vi.spyOn(state.diagnosticsLogStore, "append").mockImplementation(async event => {
      expect(serializing).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 5));
      await append(event);
    });
    const bootstrap = scopedBootstrap(new RepositoryBootstrapService(state, config, onDiagnostics => ({
      extract: async () => {
        for (let chunk = 0; chunk < 2; chunk++) onDiagnostics({
          chunks: 1, totalPromptTokens: 10, totalCompletionTokens: 5, candidatesExtracted: 0,
          errors: failed ? [{ chunk, message: "sk-proj-abcdefghijklmnopqrstuvwxyz123456" }] : [],
        });
        if (failed) throw new Error("Provider unavailable");
        return [];
      },
    }), { run }));
    const scan = bootstrap.decide({ decision: "accept", consentToken: (await bootstrap.status()).consentToken }, serialize);
    if (failed) await expect(scan).rejects.toThrow("Provider unavailable");
    else await expect(scan).resolves.toMatchObject({ state: "completed" });
    const diagnostics = await state.diagnosticsLogStore.list("project-a");
    const providerEvents = diagnostics.filter(event => event.code === (failed ? "EXTRACTION_PROVIDER_ERROR" : "EXTRACTION_COMPLETE"));
    expect(providerEvents).toHaveLength(2);
    expect(JSON.stringify(providerEvents)).not.toContain("sk-proj-");
    if (failed) expect(providerEvents.map(event => event.details?.errors)).toEqual(expect.arrayContaining([
      [{ chunk: 0, message: "Repository provider request failed." }],
      [{ chunk: 1, message: "Repository provider request failed." }],
    ]));
  });

  it.each([".docker/config.json", "deploy/.docker/config.json", ".DOCKER/CONFIG.JSON", ".yarnrc.yml", "apps/web/.yarnrc.yaml", ".YARNRC.YML"])(
    "never makes registry credential config %s eligible for extraction",
    path => { expect(eligible(path)).toBe(false); },
  );

  it("enforces file count, per-file and total-byte caps and excludes tracked symlinks/generated files", async () => {
    const rows = [
      `120000 blob ${"a".repeat(40)} 10\tlink.ts`,
      `100644 blob ${"a".repeat(40)} 10\tdist/generated.ts`,
      `100644 blob ${"a".repeat(40)} 10\tnpm-shrinkwrap.json`,
      `100644 blob ${"a".repeat(40)} 10\tpackages/app/npm-shrinkwrap.json`,
      `100644 blob ${"a".repeat(40)} ${repositoryScanLimits.fileBytes + 1}\tlarge.ts`,
      ...Array.from({ length: 110 }, (_, i) => `100644 blob ${"a".repeat(40)} 1\tfile${i}.ts`),
    ];
    const runner: CommandRunner = { run: async command => ({
      exitCode: 0, stderr: "",
      stdout: command.args.includes("--show-toplevel") ? process.cwd() : rows.join("\0"),
    }) };
    const files = await new RepositoryScanner(process.cwd(), runner).files("a".repeat(40));
    expect(files).toMatchObject({ paths: expect.any(Array), skipped: 15 });
    expect(files.paths).not.toContain("npm-shrinkwrap.json");
    expect(files.paths).not.toContain("packages/app/npm-shrinkwrap.json");
    expect((await new RepositoryScanner(process.cwd(), runner).files("a".repeat(40))).paths).toHaveLength(100);
    const bigRows = Array.from({ length: 100 }, (_, i) => `100644 blob ${"a".repeat(40)} ${repositoryScanLimits.fileBytes}\tfile${i}.ts`);
    const bigRunner: CommandRunner = { run: async command => ({
      exitCode: 0, stderr: "",
      stdout: command.args.includes("--show-toplevel") ? process.cwd() : bigRows.join("\0"),
    }) };
    expect((await new RepositoryScanner(process.cwd(), bigRunner).files("a".repeat(40))).paths).toHaveLength(16);
  });
});

describe("repository bootstrap run history and outcomes", { timeout: 30_000 }, () => {
  const accept = async (bootstrap: RepositoryBootstrapService) =>
    bootstrap.decide({ decision: "accept", consentToken: (await bootstrap.status()).consentToken });

  it.each(["json", "sqlite"] as const)("persists bounded %s run history and baseline counts across restarts", async backend => {
    const { root, state, bootstrap } = await fixture(backend);
    expect(await bootstrap.listRuns()).toEqual({ runs: [] });
    expect((await bootstrap.status()).history).toEqual({ runCount: 0, activeBaselineMemories: 0, pendingBaselineCandidates: 0 });
    const result = await accept(bootstrap);
    expect(result).toMatchObject({ state: "completed", outcome: "findings", history: { runCount: 1, pendingBaselineCandidates: 1, activeBaselineMemories: 0 } });
    const [run] = (await bootstrap.listRuns()).runs;
    expect(run).toMatchObject({
      runId: result.runId, state: "completed", outcome: "findings", source: "working_tree", budget: "standard",
      startedAt: expect.any(String), endedAt: expect.any(String), partialCoverage: false, retryCount: 0,
      limits: { maxFiles: repositoryScanLimits.files, maxCandidates: 400, maxDurationSeconds: 300 },
      coverage: { planned: 1, analysed: 1, skipped: 0, failed: 0 },
      candidates: { extracted: 1, pending: 1, conflicts: 0, duplicates: 0, filtered: 0 },
    });
    const serialized = JSON.stringify(run);
    expect(serialized).not.toContain("maxOrderQuantity");
    expect(serialized).not.toContain("rules.ts");
    expect(serialized).not.toContain(root);
    const pending = (await state.pendingCandidateStore.list("project-a"))[0]!;
    await state.approvalService.approve("project-a", pending.id);
    const restarted = createOpenMembraneService();
    cleanup.push(() => restarted.close());
    const reopenedState = await restarted.projectState({ projectRoot: root, projectId: "project-a", storageBackend: backend });
    const reopened = new RepositoryBootstrapService(reopenedState, config, () => ({ extract: async () => [] }), new ExecFileCommandRunner());
    expect((await reopened.listRuns({ runId: result.runId! })).runs).toEqual([run]);
    expect((await reopened.status()).history).toMatchObject({ runCount: 1, activeBaselineMemories: 1, pendingBaselineCandidates: 0 });
    const [approved] = await reopenedState.memoryStore.list("project-a");
    await reopenedState.memoryStore.save({ ...approved!, source: { ...approved!.source, tool: "github" } });
    expect((await reopened.status()).history).toMatchObject({ activeBaselineMemories: 1 });
  });

  it.each([
    ["no_findings", async (): Promise<MemoryCandidate[]> => []],
    ["rate_limited", async () => { throw Object.assign(new Error("Too many requests"), { status: 429 }); }],
    ["timeout", async () => { throw Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" }); }],
    ["unsupported_capability", async () => { throw Object.assign(new Error("model not found"), { status: 404 }); }],
    ["invalid_provider_output", async () => {
      throw new OpenMembraneError({ code: "EXTRACTION_PROVIDER_ERROR", message: "Invalid JSON", details: { failureKind: "invalid_output" } });
    }],
    ["provider_error", async () => { throw new Error("Provider unavailable"); }],
  ] as const)("reports a distinct %s outcome in status and run history", async (outcome, behaviour) => {
    const { state, run } = await fixture();
    const bootstrap = scopedBootstrap(new RepositoryBootstrapService(state, config, () => ({ extract: vi.fn(behaviour) }), { run }));
    const scan = accept(bootstrap);
    if (outcome === "no_findings") await expect(scan).resolves.toMatchObject({ state: "completed", outcome });
    else if (outcome === "invalid_provider_output") await expect(scan).rejects.toMatchObject({ details: { outcome, runId: expect.any(String) } });
    else await expect(scan).rejects.toThrow();
    const status = await bootstrap.status();
    expect(status.outcome).toBe(outcome);
    expect(status.message).not.toBe("");
    const [summary] = (await bootstrap.listRuns()).runs;
    expect(summary).toMatchObject({ outcome, coverage: { planned: 1, failed: outcome === "no_findings" ? 0 : 1 } });
    if (outcome !== "no_findings") {
      expect(summary!.diagnosticId).toEqual(expect.any(String));
      expect((await state.diagnosticsLogStore.list("project-a")).find(event => event.id === summary!.diagnosticId))
        .toMatchObject({ code: "REPOSITORY_SCAN_FAILED", details: { outcome } });
    }
  });

  it("distinguishes all-filtered reruns, refused consent, missing providers, and no eligible files", async () => {
    const { state, run, extract, git, bootstrap } = await fixture();
    await accept(bootstrap);
    const rerun = await bootstrap.decide({ decision: "retry", consentToken: (await bootstrap.status()).consentToken });
    expect(rerun).toMatchObject({ state: "completed", outcome: "all_filtered", pendingCount: 0, history: { runCount: 2 } });

    const declined = await bootstrap.decide({ decision: "decline" });
    expect(declined).toMatchObject({ state: "completed" });
    const fresh = await fixture();
    expect(await fresh.bootstrap.decide({ decision: "decline" })).toMatchObject({ state: "declined", outcome: "consent_refused" });
    expect((await fresh.bootstrap.listRuns()).runs).toEqual([]);

    const disabled = scopedBootstrap(new RepositoryBootstrapService(state, { ...config, enabled: false }, () => ({ extract }), { run }));
    const disabledStatus = await disabled.status();
    expect(disabledStatus).toMatchObject({ canScan: false });
    const unconfigured = await fixture();
    const missing = scopedBootstrap(new RepositoryBootstrapService(unconfigured.state, { ...config, enabled: false }, () => ({ extract }), { run }));
    const missingStatus = await missing.status();
    expect(missingStatus.outcome).toBe("missing_provider");
    const selectedPaths = ["rules.ts"];
    const { selectionToken } = await missing.plan({ selectedPaths });
    await expect(missing.decide({ decision: "accept", consentToken: missingStatus.consentToken, selectedPaths, selectionToken }))
      .rejects.toMatchObject({ code: "BOOTSTRAP_PREREQUISITE", details: { outcome: "missing_provider" } });

    const empty = await fixture();
    await empty.git("rm", "-q", "--cached", "rules.ts");
    await empty.git("-c", "commit.gpgSign=false", "commit", "-m", "Remove rules");
    expect(await empty.bootstrap.status("snapshot")).toMatchObject({ state: "consent_required", outcome: "no_eligible_files" });
    expect(git).toBeTruthy();
  });

  it("repairs a running history summary from a terminal record after restart", async () => {
    const { state, bootstrap, extract, run } = await fixture();
    const store = state.repositoryBootstrapRunStore;
    const save = vi.spyOn(store, "save");
    const completed = await accept(bootstrap);
    const finalSummary = completed.history?.latestRun;
    expect(finalSummary).toMatchObject({ runId: completed.runId, state: "completed", outcome: "findings" });
    const [projectId, scope, running] = save.mock.calls[0]!;
    expect(running).toMatchObject({ runId: completed.runId, state: "running" });
    await store.save(projectId, scope, running);

    const restarted = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    expect((await restarted.listRuns({ runId: completed.runId! })).runs).toEqual([finalSummary]);
    expect(await restarted.status()).toMatchObject({ state: "completed", outcome: "findings", runId: completed.runId });
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("marks a run interrupted after a restart while keeping its pending candidates", async () => {
    const { state, root, git, run } = await fixture();
    await writeFile(join(root, "other.ts"), "export const shippingDays = 3;\n");
    await git("add", "other.ts");
    await git("-c", "commit.gpgSign=false", "commit", "-m", "Add shipping limit");
    let release!: (value: MemoryCandidate[]) => void;
    let blocked!: () => void;
    const blockedPromise = new Promise<void>(resolve => { blocked = resolve; });
    let calls = 0;
    const extract = vi.fn<MemoryExtractor["extract"]>(async input => {
      if (++calls === 2) {
        blocked();
        return new Promise(resolve => { release = resolve; });
      }
      return [candidate({
        content: "A repository fact is documented.",
        source: { kind: "session", excerpt: input.transcript!.trim(), evidenceClassification: "observed_implementation" },
      })];
    });
    const original = scopedBootstrap(new RepositoryBootstrapService(state, config, () => ({ extract }), { run }));
    const scan = accept(original);
    await blockedPromise;
    const runId = (await original.status()).runId!;

    const restarted = new RepositoryBootstrapService(state, config, () => ({ extract }), { run });
    let queued = false;
    const outsideQueue: string[] = [];
    const store = state.repositoryBootstrapRunStore;
    const originalSave = store.save.bind(store);
    const save = vi.spyOn(store, "save").mockImplementation(async (...args) => {
      if (!queued) outsideQueue.push("runStore.save");
      return originalSave(...args);
    });
    const serialize = async <T>(operation: () => Promise<T>): Promise<T> => {
      queued = true;
      try { return await operation(); } finally { queued = false; }
    };
    await expect(restarted.decide({ decision: "retry" }, serialize)).rejects.toMatchObject({ code: "BOOTSTRAP_CONSENT_REQUIRED" });
    expect(save).toHaveBeenCalled();
    save.mockRestore();
    expect(outsideQueue).toEqual([]);
    expect(await restarted.status()).toMatchObject({ state: "failed", outcome: "interrupted", pendingCount: 1, runId });
    expect((await restarted.listRuns()).runs[0]).toMatchObject({
      runId, state: "failed", outcome: "interrupted", partialCoverage: true,
      coverage: { planned: 2, analysed: 1 }, candidates: { pending: 1 },
    });
    expect(await state.pendingCandidateStore.list("project-a")).toHaveLength(1);
    expect((await state.diagnosticsLogStore.list("project-a")).some(event => event.code === "REPOSITORY_SCAN_INTERRUPTED")).toBe(true);

    await original.cancel(runId);
    release([]);
    await scan;
  });
});
