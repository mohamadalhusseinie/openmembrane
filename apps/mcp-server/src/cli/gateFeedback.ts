import {
  formatKnowledgeGateIssues, KNOWLEDGE_FEEDBACK_PATH, knowledgeExceptionState, loadKnowledgeGateBaseline, parseKnowledgeFeedback, settledVerdicts,
  summarizeKnowledgeFeedback,
} from "@openmembrane/core";
import type { KnowledgeFeedback, KnowledgeFeedbackEntry, KnowledgeGateBaseline, KnowledgeGateEvaluation } from "@openmembrane/core";
import { commitDay, GATE_EXIT_CODES, GateSourceError, InputTooLargeError, readCommittedFile, readGateSnapshot, resolveCommit } from "./gate";
import type { GateValidateCommand } from "./parseArgs";
import { formatSafely, printable } from "./reportText";

/** What the base commit's feedback file contributed to a check. */
export interface CheckPrFeedback {
  readonly status: "absent" | "invalid" | "loaded";
  readonly source: string;
  /** UTC day of the base commit; exceptions are compared with it instead of today's date. */
  readonly evaluatedOn: string;
  readonly activeExceptions: number;
  readonly message?: string;
}

export interface CheckPrMetrics {
  readonly findings: number;
  /** Findings that are neither waived nor recorded as false positives. */
  readonly actionable: number;
  readonly waived: number;
  /** Findings of this head revision that the base commit records as false positives. They still count against the check until the rule changes. */
  readonly falsePositives: number;
  /** Applicable rules with a complete result. */
  readonly evaluatedRules: number;
  /** Applicable rules without a complete result. */
  readonly unavailableRules: number;
}

export interface BaseFeedback {
  readonly summary: CheckPrFeedback;
  readonly exceptions: readonly KnowledgeFeedbackEntry[];
  /** Judged findings, as `findingKey`. */
  readonly falsePositives: ReadonlySet<string>;
}

/** Includes the rule, because a verdict may name the wrong one. */
const findingKey = (ruleId: string, ruleRevision: number, findingId: string | undefined, headRevision: string | undefined): string =>
  JSON.stringify([ruleId, ruleRevision, findingId, headRevision]);

/** Reads approved feedback from the base commit only, so a change can never waive its own findings. */
export async function readBaseFeedback(
  base: { readonly ref: string; readonly revision: string }, baseline: KnowledgeGateBaseline, cwd: string
): Promise<BaseFeedback> {
  const source = `${base.ref}:${KNOWLEDGE_FEEDBACK_PATH}`;
  const evaluatedOn = await commitDay(base.revision, cwd);
  const without = (status: "absent" | "invalid", message?: string): BaseFeedback => ({
    summary: { status, source, evaluatedOn, activeExceptions: 0, ...(message === undefined ? {} : { message }) },
    exceptions: [], falsePositives: new Set(),
  });
  let loaded: KnowledgeFeedback | string | undefined;
  try {
    loaded = await load(base.revision, cwd);
  } catch (error) {
    // An unreadable file only takes exceptions away, so the check goes on without them.
    if (!(error instanceof GateSourceError)) throw error;
    loaded = error.message;
  }
  if (loaded === undefined) return without("absent");
  if (typeof loaded === "string") return without("invalid", loaded);
  const rules = baseline.status === "loaded" ? baseline.activeRules : [];
  const exceptions = loaded.entries.filter((entry) => entry.kind === "exception" && knowledgeExceptionState(entry, rules, evaluatedOn) === "active");
  return {
    summary: { status: "loaded", source, evaluatedOn, activeExceptions: exceptions.length },
    exceptions,
    falsePositives: new Set(settledVerdicts(loaded.entries).verdicts
      .filter((entry) => entry.kind === "false_positive")
      .map((entry) => findingKey(entry.ruleId, entry.ruleRevision, entry.findingId, entry.headRevision))),
  };
}

/** Returns a string with the reasons if the file is invalid. */
async function load(ref: string | undefined, cwd: string): Promise<KnowledgeFeedback | string | undefined> {
  let text: string | undefined;
  try {
    text = await readCommittedFile(KNOWLEDGE_FEEDBACK_PATH, "feedback file", { ref }, cwd);
  } catch (error) {
    if (error instanceof InputTooLargeError) return error.message;
    throw error;
  }
  if (text === undefined) return undefined;
  const parsed = parseKnowledgeFeedback(text);
  return parsed.ok ? parsed.feedback : formatKnowledgeGateIssues(parsed.issues);
}

export function measure(evaluation: KnowledgeGateEvaluation, falsePositives: ReadonlySet<string>): CheckPrMetrics {
  const { findings, rules } = evaluation;
  const waived = findings.filter((finding) => finding.waiver).length;
  const rejected = findings.filter((finding) => falsePositives.has(findingKey(finding.ruleId, finding.ruleRevision, finding.id, evaluation.headRevision)));
  const applicable = rules.filter((rule) => rule.outcome !== "skipped");
  const unavailable = applicable.filter((rule) => rule.outcome === "unable_to_evaluate" || (rule.unevaluatedPaths?.length ?? 0) > 0).length;
  return {
    findings: findings.length,
    actionable: findings.length - waived - rejected.filter((finding) => !finding.waiver).length,
    waived,
    falsePositives: rejected.length,
    evaluatedRules: applicable.length - unavailable,
    unavailableRules: unavailable,
  };
}

/** `gate feedback-summary`: reads the working tree, or a commit together with that commit's date. */
export async function runFeedbackSummary(cmd: GateValidateCommand, cwd = process.cwd()): Promise<number> {
  const fail = (message: string): number => {
    process.stderr.write(`Error: ${printable(message)}\n`);
    return GATE_EXIT_CODES.invalid;
  };
  try {
    const ref = cmd.ref === undefined ? undefined : await resolveCommit(cmd.ref, cwd);
    const baseline = loadKnowledgeGateBaseline(await readGateSnapshot({ ref }, cwd));
    if (baseline.status === "invalid") return fail(`The knowledge-gate snapshot is invalid: ${formatKnowledgeGateIssues(baseline.issues)}`);
    const feedback = await load(ref, cwd);
    if (typeof feedback === "string") return fail(`${KNOWLEDGE_FEEDBACK_PATH} is invalid: ${feedback}`);
    if (!feedback) {
      process.stdout.write(formatSafely({ status: "absent", message: `No feedback at ${KNOWLEDGE_FEEDBACK_PATH}.` }, cmd.output) + "\n");
      return GATE_EXIT_CODES.absent;
    }
    const on = ref === undefined ? new Date().toISOString().slice(0, 10) : await commitDay(ref, cwd);
    const rules = baseline.status === "loaded" ? baseline.snapshot.rules : [];
    process.stdout.write(formatSafely({ status: "loaded", on, ...summarizeKnowledgeFeedback(feedback, rules, on) }, cmd.output) + "\n");
    return GATE_EXIT_CODES.loaded;
  } catch (error) {
    if (!(error instanceof GateSourceError)) throw error;
    return fail(error.message);
  }
}
