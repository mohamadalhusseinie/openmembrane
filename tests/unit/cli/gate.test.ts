import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GATE_EXIT_CODES, readGateSnapshot, runGateValidate } from "../../../apps/mcp-server/src/cli/gate";

const fixture = join(__dirname, "..", "fixtures", "knowledge-gate", "valid.json");
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
}

async function repository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "openmembrane-gate-"));
  dirs.push(root);
  git(root, "init", "-q");
  await writeFile(join(root, "README.md"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "empty");
  git(root, "tag", "no-gate");
  await mkdir(join(root, "openmembrane"));
  await writeFile(join(root, "openmembrane", "knowledge-gate.json"), await readFile(fixture, "utf8"));
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "gate");
  git(root, "tag", "base");
  return root;
}

function silence(): void {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

describe("gate validate", () => {
  it("reads the snapshot pinned at a git revision, ignoring working-tree edits", async () => {
    const root = await repository();
    await writeFile(join(root, "openmembrane", "knowledge-gate.json"), "{\"schemaVersion\":1,\"rules\":[],\"head\":true}\n");
    silence();

    expect(JSON.parse((await readGateSnapshot({ ref: "base" }, root)) ?? "null")).toEqual(JSON.parse(await readFile(fixture, "utf8")));
    expect(await runGateValidate({ command: "gate-validate", ref: "base", output: "json" }, root)).toBe(GATE_EXIT_CODES.loaded);
    expect(await runGateValidate({ command: "gate-validate", output: "json" }, root)).toBe(GATE_EXIT_CODES.invalid);
  });

  it("resolves the pinned snapshot from the repository root when run in a subdirectory", async () => {
    const root = await repository();
    await mkdir(join(root, "nested", "dir"), { recursive: true });
    silence();

    const nested = join(root, "nested", "dir");
    expect(JSON.parse((await readGateSnapshot({ ref: "base" }, nested)) ?? "null")).toEqual(JSON.parse(await readFile(fixture, "utf8")));
    expect(await runGateValidate({ command: "gate-validate", ref: "base", output: "json" }, nested)).toBe(GATE_EXIT_CODES.loaded);
    expect(await readGateSnapshot({ ref: "no-gate" }, nested)).toBeUndefined();
  });

  it("reports an absent snapshot and an unknown revision distinctly", async () => {
    const root = await repository();
    silence();

    expect(await readGateSnapshot({ ref: "no-gate" }, root)).toBeUndefined();
    expect(await runGateValidate({ command: "gate-validate", ref: "no-gate", output: "text" }, root)).toBe(GATE_EXIT_CODES.absent);
    expect(await runGateValidate({ command: "gate-validate", ref: "missing-ref", output: "text" }, root)).toBe(GATE_EXIT_CODES.invalid);
    expect(await runGateValidate({ command: "gate-validate", file: "nope.json", output: "text" }, root)).toBe(GATE_EXIT_CODES.absent);
  });
});
