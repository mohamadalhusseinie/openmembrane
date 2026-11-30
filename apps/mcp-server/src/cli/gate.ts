import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { formatKnowledgeGateIssues, KNOWLEDGE_GATE_PATH, loadKnowledgeGateBaseline } from "@openmembrane/core";
import type { KnowledgeGateBaseline } from "@openmembrane/core";
import { formatResult } from "./formatters";
import type { GateValidateCommand } from "./parseArgs";

const run = promisify(execFile);
const maxSnapshotBytes = 16 * 1024 * 1024;

export const GATE_EXIT_CODES = { loaded: 0, invalid: 1, absent: 2 } as const;

export class GateSourceError extends Error {}

export async function readGateSnapshot(cmd: Pick<GateValidateCommand, "ref" | "file">, cwd: string): Promise<string | undefined> {
  if (cmd.ref !== undefined) return readFromRef(cmd.ref, cwd);
  try {
    return await readFile(resolve(cwd, cmd.file ?? KNOWLEDGE_GATE_PATH), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readFromRef(ref: string, cwd: string): Promise<string | undefined> {
  if (ref.startsWith("-")) throw new GateSourceError(`Git revision "${ref}" must not start with "-".`);
  let commit: string;
  try {
    commit = (await run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd })).stdout.trim();
  } catch {
    throw new GateSourceError(`Git revision "${ref}" was not found. Fetch it first (for example "git fetch origin <base>").`);
  }
  const object = `${commit}:./${KNOWLEDGE_GATE_PATH}`;
  try {
    await run("git", ["cat-file", "-e", object], { cwd });
  } catch {
    return undefined;
  }
  return (await run("git", ["cat-file", "blob", object], { cwd, maxBuffer: maxSnapshotBytes })).stdout;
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
