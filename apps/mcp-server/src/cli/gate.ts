import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { formatKnowledgeGateIssues, KNOWLEDGE_GATE_PATH, loadKnowledgeGateBaseline } from "@openmembrane/core";
import type { KnowledgeGateBaseline } from "@openmembrane/core";
import { formatResult } from "./formatters";
import type { GateValidateCommand } from "./parseArgs";

const run = promisify(execFile);
export const maxSnapshotBytes = 16 * 1024 * 1024;

export const GATE_EXIT_CODES = { loaded: 0, invalid: 1, absent: 2 } as const;

export class GateSourceError extends Error {}

/** The input exists but exceeds a size limit, so it cannot be evaluated. */
export class InputTooLargeError extends GateSourceError {
  constructor(kind: "diff" | "snapshot" | "feedback file", maxBytes: number) {
    super(`The ${kind} exceeds the ${maxBytes / (1024 * 1024)} MiB limit.`);
  }
}

export async function readGateSnapshot(cmd: Pick<GateValidateCommand, "ref" | "file">, cwd: string): Promise<string | undefined> {
  return readCommittedFile(KNOWLEDGE_GATE_PATH, "snapshot", cmd, cwd);
}

export async function readCommittedFile(
  path: string, kind: "snapshot" | "feedback file", source: Pick<GateValidateCommand, "ref" | "file">, cwd: string
): Promise<string | undefined> {
  if (source.ref !== undefined) return readFromRef(source.ref, path, kind, cwd);
  try {
    return await readFile(resolve(cwd, source.file ?? path), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Resolves a user-supplied revision to a full commit ID so later git calls never see the raw value. */
export async function resolveCommit(ref: string, cwd: string): Promise<string> {
  if (ref.startsWith("-")) throw new GateSourceError(`Git revision "${ref}" must not start with "-".`);
  let commit = "";
  try {
    commit = (await run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd })).stdout.trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new GateSourceError("git was not found on PATH.");
  }
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    throw new GateSourceError(`Git revision "${ref}" was not found. Fetch it first (for example "git fetch origin <base>").`);
  }
  return commit;
}

/** The commit's own date as a UTC day, so that a rerun on the same commit gives the same answer on any day. */
export async function commitDay(commit: string, cwd: string): Promise<string> {
  // User configuration may add signature details to the output.
  const { stdout } = await run("git", ["show", "--no-show-signature", "--no-patch", "--format=%ct", commit, "--"], { cwd });
  const date = new Date(/^\d+$/.test(stdout.trim()) ? Number(stdout.trim()) * 1000 : Number.NaN);
  if (Number.isNaN(date.getTime())) throw new GateSourceError(`Could not read the date of commit ${commit}.`);
  return date.toISOString().slice(0, 10);
}

async function readFromRef(ref: string, path: string, kind: "snapshot" | "feedback file", cwd: string): Promise<string | undefined> {
  const commit = await resolveCommit(ref, cwd);
  // --full-tree and a root-relative object path keep the lookup independent of the cwd subdirectory.
  let entry: string;
  try {
    entry = (await run("git", ["ls-tree", "--full-tree", commit, "--", path], { cwd })).stdout.trim();
  } catch {
    throw new GateSourceError(`Could not read the tree of git revision "${ref}".`);
  }
  if (entry.length === 0) return undefined;
  if (!/^\d+ blob /.test(entry)) throw new GateSourceError(`${path} at "${ref}" is not a regular file.`);
  try {
    return (await run("git", ["cat-file", "blob", `${commit}:${path}`], { cwd, maxBuffer: maxSnapshotBytes })).stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new InputTooLargeError(kind, maxSnapshotBytes);
    throw new GateSourceError(`Could not read ${path} at git revision "${ref}".`);
  }
}

export function describeBaseline(baseline: KnowledgeGateBaseline, source: string): Record<string, unknown> {
  if (baseline.status === "absent") return { status: "absent", source, message: `No knowledge-gate snapshot at ${source}.` };
  if (baseline.status === "invalid") {
    return { status: "invalid", source, issues: baseline.issues, message: formatKnowledgeGateIssues(baseline.issues) };
  }
  const enforceable = baseline.activeRules.filter((rule) => rule.level === "enforceable").length;
  return {
    status: "loaded", source, schemaVersion: baseline.snapshot.schemaVersion, totalRules: baseline.snapshot.rules.length,
    activeRules: baseline.activeRules.length, enforceableRules: enforceable, advisoryRules: baseline.activeRules.length - enforceable,
  };
}

export async function runGateValidate(cmd: GateValidateCommand, cwd = process.cwd()): Promise<number> {
  const source = cmd.ref !== undefined ? `${cmd.ref}:${KNOWLEDGE_GATE_PATH}` : cmd.file ?? KNOWLEDGE_GATE_PATH;
  let text: string | undefined;
  try {
    text = await readGateSnapshot(cmd, cwd);
  } catch (error) {
    if (!(error instanceof GateSourceError)) throw error;
    process.stderr.write(`Error: ${error.message}\n`);
    return GATE_EXIT_CODES.invalid;
  }
  const baseline = loadKnowledgeGateBaseline(text);
  const report = describeBaseline(baseline, source);
  const stream = baseline.status === "invalid" ? process.stderr : process.stdout;
  stream.write(formatResult(report, cmd.output) + "\n");
  return GATE_EXIT_CODES[baseline.status];
}
