import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  approveKnowledgeGateRule, formatKnowledgeGateIssues, KNOWLEDGE_GATE_PATH, OpenMembraneError, parseKnowledgeGateSnapshot,
  revokeKnowledgeGateRule, serializeKnowledgeGateSnapshot, supersedeKnowledgeGateRule,
  type KnowledgeGateAssertion, type KnowledgeGateLevel, type KnowledgeGateMutation, type KnowledgeGateSnapshot,
} from "@openmembrane/core";
import { nowIso } from "@openmembrane/shared";
import type { ProjectState } from "./factory";

interface KnowledgeGateWriteInput {
  projectId?: string | undefined;
  preview?: boolean | undefined;
}

export interface ApproveKnowledgeGateRuleInput extends KnowledgeGateWriteInput {
  memoryId: string;
  paths?: string[] | undefined;
  level?: KnowledgeGateLevel | undefined;
  assertion?: KnowledgeGateAssertion | undefined;
}

export interface RevokeKnowledgeGateRuleInput extends KnowledgeGateWriteInput {
  ruleId: string;
  reason: string;
}

export interface SupersedeKnowledgeGateRuleInput extends KnowledgeGateWriteInput {
  ruleId: string;
  replacementRuleId: string;
  reason?: string | undefined;
}

export interface KnowledgeGateUpdateResult {
  path: string;
  change: KnowledgeGateMutation["change"];
  written: boolean;
  rule: KnowledgeGateMutation["rule"];
  content: string;
}

export function createKnowledgeGateOperations(context: ProjectState) {
  return {
    approveKnowledgeGateRule: async (input: ApproveKnowledgeGateRuleInput): Promise<KnowledgeGateUpdateResult> => {
      const projectId = context.defaultProjectId;
      await context.githubTeamService.refreshBeforeRetrieval(projectId);
      const memory = await context.memoryStore.findById(projectId, input.memoryId);
      if (memory === undefined) {
        throw new OpenMembraneError({
          code: "MEMORY_NOT_FOUND",
          message: `Memory ${input.memoryId} was not found.`,
          safeMessage: "The memory was not found.",
          details: { memoryId: input.memoryId },
        });
      }
      return applyMutation(context, input.preview, (snapshot) => approveKnowledgeGateRule(snapshot, memory, {
        now: nowIso(),
        paths: input.paths,
        level: input.level,
        assertion: input.assertion,
      }));
    },

    revokeKnowledgeGateRule: async (input: RevokeKnowledgeGateRuleInput): Promise<KnowledgeGateUpdateResult> =>
      applyMutation(context, input.preview, (snapshot) => revokeKnowledgeGateRule(snapshot, input.ruleId, input.reason, nowIso())),

    supersedeKnowledgeGateRule: async (input: SupersedeKnowledgeGateRuleInput): Promise<KnowledgeGateUpdateResult> =>
      applyMutation(context, input.preview, (snapshot) =>
        supersedeKnowledgeGateRule(snapshot, input.ruleId, input.replacementRuleId, nowIso(), input.reason)),
  };
}

async function applyMutation(
  context: ProjectState,
  preview: boolean | undefined,
  mutate: (snapshot: KnowledgeGateSnapshot | undefined) => KnowledgeGateMutation,
): Promise<KnowledgeGateUpdateResult> {
  const path = join(context.projectRoot, KNOWLEDGE_GATE_PATH);
  return withSnapshotLock(await realpath(context.projectRoot), async () => {
    const mutation = mutate(await readSnapshot(path));
    const content = serializeKnowledgeGateSnapshot(mutation.snapshot);
    const written = preview !== true && mutation.change !== "unchanged";
    if (written) await writeAtomically(path, content);
    return { path: KNOWLEDGE_GATE_PATH, change: mutation.change, written, rule: mutation.rule, content };
  });
}

// Keyed by project root rather than storage directory: projects sharing a root share one snapshot file.
const snapshotQueues = new Map<string, Promise<void>>();

async function withSnapshotLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  const previous = snapshotQueues.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const completion = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => completion);
  snapshotQueues.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (snapshotQueues.get(key) === tail) snapshotQueues.delete(key);
  }
}

async function readSnapshot(path: string): Promise<KnowledgeGateSnapshot | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = parseKnowledgeGateSnapshot(text);
  if (parsed.ok) return parsed.snapshot;
  const summary = formatKnowledgeGateIssues(parsed.issues);
  throw new OpenMembraneError({
    code: "KNOWLEDGE_GATE_INVALID",
    message: `${KNOWLEDGE_GATE_PATH} is invalid: ${summary}`,
    safeMessage: `${KNOWLEDGE_GATE_PATH} is invalid and was not changed. Fix or restore it from version control, then retry: ${summary}`,
    details: { issues: parsed.issues },
  });
}

async function writeAtomically(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, "utf8");
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
