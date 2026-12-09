import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractionConfig, MemoryEntry } from "@openmembrane/core";
import { createOpenMembraneService, ExecFileCommandRunner } from "@openmembrane/service";
import type { CommandRunner } from "@openmembrane/service";
import type { Command, CommandResult } from "../packages/service/src/collaboration/GitHubCli";
import { RepositoryBootstrapService } from "../packages/service/src/RepositoryBootstrapService";
import { bootstrapFixtures, fixtureExtract, materializeFixture } from "./fixtures/repositoryBootstrap";
import type { BootstrapFixtureName } from "./fixtures/repositoryBootstrap";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

const config: ExtractionConfig = { provider: "llm", enabled: true, baseUrl: "http://localhost:11434/v1", model: "local-test" };
const backends = ["json", "sqlite"] as const;
const layouts = Object.keys(bootstrapFixtures) as BootstrapFixtureName[];
const matrix = backends.flatMap(backend => layouts.map(layout => [layout, backend] as const));

/** Fakes `gh` and Team checkout commands while repository scans use real Git. */
class TeamRunner implements CommandRunner {
  readonly commands: Command[] = [];
  private readonly git = new ExecFileCommandRunner();

  async run(command: Command): Promise<CommandResult> {
    this.commands.push(command);
    const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
    if (command.executable === "gh") {
      if (command.args[0] === "repo") return ok(JSON.stringify({
        nameWithOwner: "team/memory", isPrivate: true, defaultBranchRef: null, url: "https://github.example.test/team/memory",
      }));
      if (command.args[1] === "list") return ok("[]");
      if (command.args[1] === "create") return ok("https://github.example.test/team/memory/pull/42\n");
      return ok();
    }
    if (command.executable === "git" && command.args[0] === "clone") {
      await mkdir(command.args[command.args.length - 1]!, { recursive: true });
      return ok();
    }
    if (command.executable === "git" && command.args[0] === "-C" && command.args[1]?.includes(join("collaboration", "repos"))) {
      if (command.args[2] === "show") return { exitCode: 1, stdout: "", stderr: "file not found" };
      if (command.args[2] === "rev-parse") return ok("a".repeat(40));
      if (command.args[2] === "remote") return ok("https://github.example.test/team/memory.git");
      return ok();
    }
    return this.git.run(command);
  }
}

async function setup(layout: BootstrapFixtureName, backend: "json" | "sqlite", runner?: CommandRunner) {
  const fixture = bootstrapFixtures[layout];
  const repository = await materializeFixture(fixture);
  cleanup.push(() => repository.close());
  const storageDir = await mkdtemp(join(tmpdir(), "om-bootstrap-store-"));
  cleanup.push(() => rm(storageDir, { recursive: true, force: true }));
  const service = createOpenMembraneService(runner ? { githubRunner: runner } : {});
  cleanup.push(() => service.close());
  const ref = { projectRoot: repository.projectRoot, projectId: "fixture-project", storageBackend: backend, storageDir };
  const state = await service.projectState(ref);
  const extract = vi.fn(fixtureExtract(fixture));
  const bootstrap = new RepositoryBootstrapService(state, config, () => ({ extract }), runner ?? new ExecFileCommandRunner());
  const project = await service.forProject(ref);
  return { fixture, repository, storageDir, service, ref, state, extract, bootstrap, project };
}

async function scan(bootstrap: RepositoryBootstrapService, selectedPaths: readonly string[], decision: "accept" | "retry" = "accept") {
  const status = await bootstrap.status();
  const plan = await bootstrap.plan({ selectedPaths: [...selectedPaths] });
  return bootstrap.decide({
    decision, consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths: plan.files.map(file => file.path),
  });
}

function expectNoLocalProvenance(serialized: string, roots: readonly string[]): void {
  // The sync manifest legitimately carries its own shared-memory `contentHash`; provenance hash values are checked separately.
  for (const forbidden of ["\"source\"", "\"repository\"", "repository-bootstrap", "runId", "filePath", "evidenceHash", "snapshotCommit"]) {
    expect(serialized).not.toContain(forbidden);
  }
  for (const root of roots) {
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(JSON.stringify(root).slice(1, -1));
  }
}

describe("repository bootstrap end to end", { timeout: 60_000 }, () => {
  it.each(matrix)("onboards a %s selection on %s without disturbing existing behaviour", async (layout, backend) => {
    const { fixture, repository, storageDir, service, ref, extract, bootstrap, project } = await setup(layout, backend);

    // Existing transcript ingestion still produces an ordinary, session-sourced review item.
    const ingested = await project.proposeMemoryFromSession({
      transcript: "decision: Database migrations must be reversible and reviewed.", extractionEnabled: false,
    });
    expect(ingested.pendingCount + ingested.savedCount).toBe(1);

    const status = await bootstrap.status();
    expect(status).toMatchObject({ state: "consent_required", canScan: true, source: "working_tree" });
    const offered = status.availableFiles.map(file => file.path);
    expect(offered).toEqual(expect.arrayContaining([...fixture.selection]));
    for (const path of offered) expect(path.startsWith("..") || isAbsolute(path)).toBe(false);
    for (const path of fixture.excluded) expect(offered).not.toContain(path);
    expect(extract).not.toHaveBeenCalled();

    const plan = await bootstrap.plan({ selectedPaths: [...fixture.selection] });
    expect(plan.files.map(file => file.path).sort()).toEqual([...fixture.selection].sort());
    expect(plan).toMatchObject({ budget: "standard", source: "working_tree" });
    expect(extract).not.toHaveBeenCalled();

    const completed = await bootstrap.decide({
      decision: "accept", consentToken: status.consentToken, selectionToken: plan.selectionToken, selectedPaths: [...fixture.selection],
    });
    expect(completed).toMatchObject({ state: "completed", scannedFiles: fixture.selection.length, pendingCount: fixture.selection.length });
    expect(extract).toHaveBeenCalledTimes(fixture.selection.length);
    const sent = extract.mock.calls.map(([input]) => input.transcript ?? "").join("\n");
    expect(sent).not.toContain("fixture-excluded-value");
    for (const fact of fixture.facts.slice(fixture.selection.length)) expect(sent).not.toContain(fact.excerpt);

    const runId = completed.runId!;
    const { runs } = await bootstrap.listRuns();
    expect(runs).toMatchObject([{ runId, state: "completed", source: "working_tree", budget: "standard" }]);

    const proposals = await project.listMemoryCandidates({ runId });
    expect(proposals).toHaveLength(fixture.selection.length);
    for (const proposal of proposals) {
      expect(proposal.source).toMatchObject({ kind: "import", tool: "repository-bootstrap", repository: { runId } });
      expect(fixture.selection).toContain(proposal.source.repository?.filePath);
      expect(proposal.source.excerpt).toBeUndefined();
      expect(proposal.evidenceFreshness).toBe("unchanged");
    }
    const queue = await project.listMemoryCandidates({});
    const unrelated = queue.filter(item => item.source.repository === undefined);
    expect(unrelated).toHaveLength(ingested.pendingCount);

    const [first] = proposals;
    // Pending proposals are not memories, so they cannot enter the committed knowledge gate.
    await expect(project.approveKnowledgeGateRule({ memoryId: first!.id })).rejects.toMatchObject({ code: "MEMORY_NOT_FOUND" });
    const edited = await project.updateMemoryCandidate({
      candidateId: first!.id, runId, expectedUpdatedAt: first!.updatedAt, tags: ["onboarding"],
    });
    expect(edited.tags).toEqual(["onboarding"]);
    const approved = await project.approveAllCandidates({ runId });
    expect(approved.approved).toHaveLength(fixture.selection.length);
    expect((await project.listMemoryCandidates({})).map(item => item.id)).toEqual(unrelated.map(item => item.id));

    // A rerun over the same evidence produces no duplicate proposals or memories.
    const rerun = await scan(bootstrap, fixture.selection, "retry");
    expect(rerun).toMatchObject({ state: "completed", pendingCount: 0 });
    expect(await project.listMemoryCandidates({ runId: rerun.runId! })).toEqual([]);
    expect((await bootstrap.listRuns()).runs).toHaveLength(2);
    const repositoryMemories = (await project.listMemories({})).filter((memory: MemoryEntry) => memory.source.repository !== undefined);
    expect(repositoryMemories).toHaveLength(fixture.selection.length);

    // Approving a bootstrapped memory into the gate snapshot copies its rule text, never its local provenance.
    const gated = repositoryMemories[0]!;
    const gate = await project.approveKnowledgeGateRule({ memoryId: gated.id });
    expect(gate).toMatchObject({ change: "created", written: true, rule: { sourceMemoryId: gated.id, content: gated.content } });
    const snapshot = await readFile(join(repository.projectRoot, gate.path), "utf8");
    expect(snapshot).toBe(gate.content);
    expectNoLocalProvenance(snapshot, provenanceValues(gated, [repository.repositoryRoot, repository.projectRoot, storageDir]));
    expect(snapshot).not.toContain(runId);

    // Manual remember, ordinary review, and retrieval keep working alongside bootstrapped knowledge.
    expect((await project.remember({
      content: "Use isolated integration fixtures for every daemon test.", type: "testing_rule", confidence: "high",
    })).savedCount).toBe(1);
    for (const item of unrelated) await project.approveMemoryCandidate({ candidateId: item.id });
    expect(await project.listMemoryCandidates({})).toEqual([]);
    const bootstrapped = fixture.facts[0]!.content;
    const context = await project.getRelevantContext({ query: bootstrapped });
    expect(context.memories.map(memory => memory.content)).toContain(bootstrapped);
    expect((await project.searchMemory({ query: "integration fixtures" })).map(memory => memory.content))
      .toContain("Use isolated integration fixtures for every daemon test.");
    expect((await project.getProjectRules({})).rules.map(memory => memory.content))
      .toContain("Use isolated integration fixtures for every daemon test.");

    // Static exports carry approved knowledge but never local provenance or paths.
    const preview = await project.exportStaticMemoryFiles({ preview: true });
    const exported = JSON.stringify(preview);
    expect(exported).toContain(bootstrapped);
    expect(exported).not.toContain("repository-bootstrap");
    expect(exported).not.toContain(runId);
    expect(exported).not.toContain(repository.repositoryRoot);
    expect(exported).not.toContain(JSON.stringify(repository.repositoryRoot).slice(1, -1));

    // Project isolation: another project in the same store sees none of this project's knowledge or runs.
    const otherRoot = join(storageDir, "other-project");
    await mkdir(otherRoot);
    const other = await service.forProject({ ...ref, projectRoot: otherRoot, projectId: "other-project" });
    expect(await other.listMemoryCandidates({})).toEqual([]);
    expect(await other.listMemories({})).toEqual([]);
    expect((await other.listRepositoryBootstrapRuns({})).runs).toEqual([]);

    // State survives a restart on the same backend.
    const reopened = createOpenMembraneService();
    cleanup.push(() => reopened.close());
    const restored = await reopened.forProject(ref);
    expect((await restored.listRepositoryBootstrapRuns({})).runs.map(run => run.runId)).toEqual(expect.arrayContaining([runId, rerun.runId!]));
    expect((await restored.listMemories({})).filter((memory: MemoryEntry) => memory.source.repository !== undefined))
      .toHaveLength(fixture.selection.length);
  });

  it.each(backends)("keeps pending findings, run records and provenance out of GitHub Team sync on %s", async backend => {
    const runner = new TeamRunner();
    const { fixture, repository, storageDir, state, bootstrap, project } = await setup("monorepo", backend, runner);
    expect(await project.configureGitHubTeamMode({ repository: { host: "github.example.test", owner: "team", name: "memory" } }))
      .toMatchObject({ kind: "configured" });
    const publications = () => runner.commands.filter(command => command.executable === "gh" && command.args[1] === "create");

    const completed = await scan(bootstrap, fixture.selection);
    expect(completed).toMatchObject({ state: "completed", pendingCount: fixture.selection.length });
    expect(publications()).toHaveLength(0);
    expect(await state.collaborationStore.listProposals("fixture-project")).toEqual([]);

    const checkout = join(storageDir, "collaboration", "repos", "fixture-project");
    const checkoutFiles = async (): Promise<string[]> => {
      const files: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (item.isDirectory()) await walk(join(dir, item.name));
          else files.push(join(dir, item.name));
        }
      };
      await walk(checkout);
      return files;
    };
    expect(await checkoutFiles()).toEqual([]);

    // Approval follows the normal per-memory proposal flow: one pull request per approved memory.
    const [proposal] = await project.listMemoryCandidates({ runId: completed.runId! });
    const approved = await project.approveMemoryCandidate({ candidateId: proposal!.id });
    expect(approved).toMatchObject({ kind: "published" });
    expect(publications()).toHaveLength(1);
    expect(await project.listMemoryCandidates({ runId: completed.runId! })).toHaveLength(fixture.selection.length - 1);

    const written = await checkoutFiles();
    const [shared] = await state.collaborationStore.listProposals("fixture-project");
    const memoryFile = join(checkout, ".openmembrane", "memories", `${shared!.memory.id}.json`);
    expect(written).toContain(memoryFile);
    const published = JSON.parse(await readFile(memoryFile, "utf8")) as Record<string, unknown>;
    expect(published).toMatchObject({
      id: shared!.memory.id, content: proposal!.content, type: proposal!.type, scope: proposal!.scope, tags: proposal!.tags,
    });
    expect(published).not.toHaveProperty("source");
    const roots = provenanceValues(proposal!, [repository.repositoryRoot, repository.projectRoot, storageDir]);
    for (const file of written) {
      const content = await readFile(file, "utf8");
      expectNoLocalProvenance(content, roots);
      expect(content).not.toContain(completed.runId!);
    }
    const body = publications()[0]!.args.join("\n");
    expectNoLocalProvenance(body, roots);
    expect(body).not.toContain(completed.runId!);

    expectNoLocalProvenance(JSON.stringify(shared?.memory), roots);
    expect(shared?.memory.content).toBe(proposal!.content);

    // An unmerged Team proposal is not active shared memory, so the gate refuses it and the attempt publishes nothing.
    await expect(project.approveKnowledgeGateRule({ memoryId: shared!.memory.id })).rejects.toMatchObject({ code: "KNOWLEDGE_GATE_REJECTED" });
    await expect(readFile(join(repository.projectRoot, "openmembrane", "knowledge-gate.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(publications()).toHaveLength(1);
    expect((await checkoutFiles()).some(file => file.endsWith("knowledge-gate.json"))).toBe(false);
  });
});

function provenanceValues(item: Pick<MemoryEntry, "source">, roots: readonly string[]): string[] {
  const provenance = item.source.repository;
  return [...roots, provenance?.contentHash, provenance?.evidenceHash, provenance?.snapshotCommit, provenance?.filePath]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}
