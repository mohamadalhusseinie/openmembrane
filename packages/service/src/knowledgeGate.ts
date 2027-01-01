import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  approveKnowledgeGateRule, formatKnowledgeGateIssues, KNOWLEDGE_FEEDBACK_PATH, KNOWLEDGE_GATE_PATH, OpenMembraneError,
  parseKnowledgeFeedback, parseKnowledgeGateSnapshot, proposeRuleCorrection, recordKnowledgeFeedback, revokeKnowledgeGateRule,
  serializeKnowledgeFeedback, serializeKnowledgeGateSnapshot, supersedeKnowledgeGateRule, withdrawKnowledgeFeedback,
  type KnowledgeFeedback, type KnowledgeFeedbackEntry, type KnowledgeFeedbackKind, type KnowledgeFeedbackMutation,
  type KnowledgeGateAssertion, type KnowledgeGateIssue, type KnowledgeGateLevel, type KnowledgeGateMutation, type KnowledgeGateSnapshot,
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

export interface RecordKnowledgeFeedbackInput extends KnowledgeGateWriteInput {
  ruleId: string;
  ruleRevision: number;
  kind: KnowledgeFeedbackKind;
  reason: string;
  findingId?: string | undefined;
  headRevision?: string | undefined;
  paths?: string[] | undefined;
  expiresOn?: string | undefined;
}

export interface WithdrawKnowledgeFeedbackInput extends KnowledgeGateWriteInput {
  feedbackId: string;
  reason: string;
}

export interface KnowledgeFeedbackUpdateResult {
  path: string;
  written: boolean;
  entry: KnowledgeFeedbackEntry;
  /** The rule the entry judges, so that its content and current revision are visible; absent on withdrawal. */
  rule?: KnowledgeGateMutation["rule"];
  /** How to propose a correction of the rule. */
  nextSteps: string[];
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

    recordKnowledgeFeedback: async (input: RecordKnowledgeFeedbackInput): Promise<KnowledgeFeedbackUpdateResult> =>
      applyFeedback(context, input.preview, async (feedback) =>
        recordKnowledgeFeedback(feedback, await readSnapshot(join(context.projectRoot, KNOWLEDGE_GATE_PATH)), {
          now: nowIso(),
          kind: input.kind,
          ruleId: input.ruleId,
          ruleRevision: input.ruleRevision,
          reason: input.reason,
          findingId: input.findingId,
          headRevision: input.headRevision,
          paths: input.paths,
          expiresOn: input.expiresOn,
        })),

    withdrawKnowledgeFeedback: async (input: WithdrawKnowledgeFeedbackInput): Promise<KnowledgeFeedbackUpdateResult> =>
      applyFeedback(context, input.preview, async (feedback) => withdrawKnowledgeFeedback(feedback, input.feedbackId, input.reason, nowIso())),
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

async function applyFeedback(
  context: ProjectState,
  preview: boolean | undefined,
  mutate: (feedback: KnowledgeFeedback | undefined) => Promise<KnowledgeFeedbackMutation & { rule?: KnowledgeGateMutation["rule"] }>,
): Promise<KnowledgeFeedbackUpdateResult> {
  const path = join(context.projectRoot, KNOWLEDGE_FEEDBACK_PATH);
  return withSnapshotLock(await realpath(context.projectRoot), async () => {
    const { feedback, entry, rule } = await mutate(await readFeedback(path));
    const written = preview !== true;
    if (written) await writeAtomically(path, serializeKnowledgeFeedback(feedback));
    return {
      path: KNOWLEDGE_FEEDBACK_PATH, written, entry, ...(rule ? { rule } : {}), nextSteps: rule ? proposeRuleCorrection(entry, rule) : [],
    };
  });
}

// Keyed by project root rather than storage directory: projects sharing a root share the committed files.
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
  const text = await readOptional(path);
  if (text === undefined) return undefined;
  const parsed = parseKnowledgeGateSnapshot(text);
  return parsed.ok ? parsed.snapshot : invalidFile(KNOWLEDGE_GATE_PATH, parsed.issues);
}

async function readFeedback(path: string): Promise<KnowledgeFeedback | undefined> {
  const text = await readOptional(path);
  if (text === undefined) return undefined;
  const parsed = parseKnowledgeFeedback(text);
  return parsed.ok ? parsed.feedback : invalidFile(KNOWLEDGE_FEEDBACK_PATH, parsed.issues);
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function invalidFile(path: string, issues: KnowledgeGateIssue[]): never {
  const summary = formatKnowledgeGateIssues(issues);
  throw new OpenMembraneError({
    code: "KNOWLEDGE_GATE_INVALID",
    message: `${path} is invalid: ${summary}`,
    safeMessage: `${path} is invalid and was not changed. Fix or restore it from version control, then retry: ${summary}`,
    details: { issues },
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
