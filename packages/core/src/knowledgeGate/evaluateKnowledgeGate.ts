import { createHash } from "node:crypto";
import { SecretDetector } from "../filtering/SecretDetector";
import type { MemoryScope } from "../types/MemoryCandidate";
import { type ChangedFile, type ChangedFileStatus, type ChangeSetIssue, validateChangeSet } from "./ChangeSet";
import { diffLineQuoteDetector } from "./diffQuotes";
import { findWaiver, type KnowledgeFeedbackEntry } from "./Feedback";
import type { KnowledgeGateBaseline, KnowledgeGateLevel, KnowledgeGateRule, KnowledgeGateRuleType } from "./KnowledgeGate";
import { matchesAnyPathPattern } from "./pathPattern";
import { defaultKnowledgeGateEvaluators, type KnowledgeGateRuleEvaluator, type RuleEvaluatorOutcome, type RuleEvidence } from "./RuleEvaluator";

export const knowledgeGateEvaluationStates = ["passed", "findings", "unable_to_evaluate"] as const;
export type KnowledgeGateEvaluationState = (typeof knowledgeGateEvaluationStates)[number];

export const knowledgeGateEnforcements = ["passed", "failed", "unable_to_evaluate"] as const;
export type KnowledgeGateEnforcement = (typeof knowledgeGateEnforcements)[number];

export const fileCoverages = ["text", "no_text_changes", "unavailable", "binary", "generated", "oversized"] as const;
export type FileCoverage = (typeof fileCoverages)[number];

export interface KnowledgeGateEvaluationLimits {
  maxFiles: number;
  /** Total hunk lines (added, removed, and context) across the whole change set. */
  maxTotalDiffLines: number;
  maxChangedLinesPerFile: number;
  maxLineLength: number;
}

export const defaultKnowledgeGateEvaluationLimits: KnowledgeGateEvaluationLimits = {
  maxFiles: 1000,
  maxTotalDiffLines: 100_000,
  maxChangedLinesPerFile: 5000,
  maxLineLength: 2000
};

export interface EvaluateKnowledgeGateInput {
  /** Snapshot loaded from the change's base revision. */
  baseline: KnowledgeGateBaseline;
  /** Revision the baseline was loaded from; must equal the change set's base revision. */
  baselineRevision: string;
  /** Untrusted change set; validated before evaluation. */
  changeSet: unknown;
  evaluators?: readonly KnowledgeGateRuleEvaluator[];
  /** Restricts scoped rules to these scopes; `global` and `unknown` rules always apply. */
  scopes?: readonly MemoryScope[];
  limits?: Partial<KnowledgeGateEvaluationLimits>;
  /** Exceptions in force, from the same approved revision as the baseline. They waive findings but never hide them. */
  exceptions?: readonly KnowledgeFeedbackEntry[];
}

export type FindingLocation =
  | { kind: "line"; path: string; line: number }
  | { kind: "file"; path: string }
  | { kind: "change_set" };

export interface KnowledgeGateFinding {
  id: string;
  ruleId: string;
  ruleRevision: number;
  sourceMemoryId: string;
  ruleType: KnowledgeGateRuleType;
  level: KnowledgeGateLevel;
  /** `error` only for enforceable rules judged by a deterministic evaluator; otherwise `warning`. */
  severity: "error" | "warning";
  evaluator: string;
  location: FindingLocation;
  evidence: string;
  rationale: string;
  remediation: string;
  /** The approved exception that keeps this finding from failing the check. */
  waiver?: { feedbackId: string; expiresOn: string };
}

export const ruleSkipReasons = ["scope_excluded", "no_matching_files", "generated_files_only", "no_content_changes"] as const;
export type RuleSkipReason = (typeof ruleSkipReasons)[number];

export type RuleApplicability =
  | { status: "applicable"; paths: string[] }
  | { status: "skipped"; reason: RuleSkipReason };

export interface KnowledgeGateRuleResult {
  ruleId: string;
  ruleRevision: number;
  sourceMemoryId: string;
  level: KnowledgeGateLevel;
  applicability: RuleApplicability;
  outcome: "skipped" | "compliant" | "violations" | "unable_to_evaluate";
  reason?: string;
  evaluator?: string;
  /**
   * Applicable files whose relevant content is not in the evaluated diff: binary, oversized or
   * omitted patches, renamed or copied files that moved into the rule's paths, and files the
   * evaluator could not judge.
   */
  unevaluatedPaths?: string[];
}

export interface KnowledgeGateFileCoverage {
  path: string;
  previousPath?: string;
  status: ChangedFileStatus;
  coverage: FileCoverage;
}

export interface KnowledgeGateEvaluation {
  state: KnowledgeGateEvaluationState;
  /**
   * Verdict for a required check, from enforceable rules only: advisory rules never affect it, and it
   * is `passed` only when every applicable enforceable rule was evaluated without an unwaived violation.
   */
  enforcement: KnowledgeGateEnforcement;
  /** Set when the whole change set could not be evaluated. */
  reason?: "baseline_absent" | "baseline_invalid" | "baseline_revision_mismatch" | "unsupported_input" | "too_many_files" | "too_many_lines";
  issues?: ChangeSetIssue[];
  baselineRevision: string;
  baseRevision?: string;
  headRevision?: string;
  findings: KnowledgeGateFinding[];
  rules: KnowledgeGateRuleResult[];
  files: KnowledgeGateFileCoverage[];
}

const defaultRemediation = "Change the code to follow the approved rule, or propose a reviewed revision of the rule.";
const defaultEvidence = "The evaluator reported a violation of this rule.";
const maxOutputLength = 500;
const secretDetector = new SecretDetector();

/**
 * Read-only evaluation of a change set against an approved baseline. It never writes to storage,
 * never mutates its inputs, and never treats the change itself as approved knowledge.
 */
export async function evaluateKnowledgeGate(input: EvaluateKnowledgeGateInput): Promise<KnowledgeGateEvaluation> {
  const empty = { enforcement: "unable_to_evaluate" as const, baselineRevision: input.baselineRevision, findings: [], rules: [], files: [] };
  if (input.baseline.status === "absent") return { state: "unable_to_evaluate", reason: "baseline_absent", ...empty };
  if (input.baseline.status === "invalid") return { state: "unable_to_evaluate", reason: "baseline_invalid", ...empty };

  const validated = validateChangeSet(input.changeSet);
  if (!validated.ok) return { state: "unable_to_evaluate", reason: "unsupported_input", issues: validated.issues, ...empty };
  const revisions = { baseRevision: validated.changeSet.baseRevision, headRevision: validated.changeSet.headRevision };
  if (input.baselineRevision !== revisions.baseRevision) {
    return { state: "unable_to_evaluate", reason: "baseline_revision_mismatch", ...empty, ...revisions };
  }
  const limits = { ...defaultKnowledgeGateEvaluationLimits, ...input.limits };
  if (validated.changeSet.files.length > limits.maxFiles) {
    return { state: "unable_to_evaluate", reason: "too_many_files", ...empty, ...revisions };
  }
  const totalLines = validated.changeSet.files.reduce((sum, file) => sum + file.hunks.reduce((lines, hunk) => lines + hunk.lines.length, 0), 0);
  if (totalLines > limits.maxTotalDiffLines) {
    return { state: "unable_to_evaluate", reason: "too_many_lines", ...empty, ...revisions };
  }
  const changeSet = deepFreeze(structuredClone(validated.changeSet));

  const coverage = new Map(changeSet.files.map((file) => [file, classifyFile(file, limits)]));
  const files = changeSet.files.map((file) => fileCoverageEntry(file, coverage.get(file) ?? "text"));
  const evaluators = input.evaluators ?? defaultKnowledgeGateEvaluators;
  const findings: KnowledgeGateFinding[] = [];
  const rules: KnowledgeGateRuleResult[] = [];
  for (const rule of [...input.baseline.activeRules].sort((left, right) => compare(left.id, right.id))) {
    const result = await evaluateRule(rule, changeSet.files, coverage, evaluators, input.scopes, findings);
    rules.push(result);
  }
  for (const finding of findings) {
    const { location } = finding;
    const renamed = location.kind === "file" ? changeSet.files.find((file) => file.path === location.path && file.status === "renamed") : undefined;
    const waiver = findWaiver(finding, input.exceptions ?? [], renamed?.previousPath);
    if (waiver?.expiresOn) finding.waiver = { feedbackId: waiver.id, expiresOn: waiver.expiresOn };
  }

  const state: KnowledgeGateEvaluationState = findings.length > 0
    ? "findings"
    : rules.some((rule) => rule.outcome === "unable_to_evaluate") ? "unable_to_evaluate" : "passed";
  return { state, enforcement: enforcementOf(rules, findings), baselineRevision: input.baselineRevision, ...revisions, findings, rules, files };
}

function enforcementOf(rules: readonly KnowledgeGateRuleResult[], findings: readonly KnowledgeGateFinding[]): KnowledgeGateEnforcement {
  if (findings.some((finding) => finding.severity === "error" && !finding.waiver)) return "failed";
  return rules.some((rule) => rule.level === "enforceable"
    && (rule.outcome === "unable_to_evaluate" || (rule.outcome === "violations" && !isSettledByWaivers(rule, findings))))
    ? "unable_to_evaluate"
    : "passed";
}

/**
 * Waived violations only settle a rule that was fully evaluated. Violations without an error come from a
 * non-deterministic evaluator, which cannot settle an enforceable rule either way.
 */
function isSettledByWaivers(rule: KnowledgeGateRuleResult, findings: readonly KnowledgeGateFinding[]): boolean {
  return (rule.unevaluatedPaths?.length ?? 0) === 0
    && findings.every((finding) => finding.ruleId !== rule.ruleId || (finding.severity === "error" && finding.waiver !== undefined));
}

async function evaluateRule(
  rule: KnowledgeGateRule,
  files: readonly ChangedFile[],
  coverage: ReadonlyMap<ChangedFile, FileCoverage>,
  evaluators: readonly KnowledgeGateRuleEvaluator[],
  scopes: readonly MemoryScope[] | undefined,
  findings: KnowledgeGateFinding[]
): Promise<KnowledgeGateRuleResult> {
  const base = { ruleId: rule.id, ruleRevision: rule.revision, sourceMemoryId: rule.sourceMemoryId, level: rule.level };
  const skip = (reason: RuleSkipReason): KnowledgeGateRuleResult =>
    ({ ...base, applicability: { status: "skipped", reason }, outcome: "skipped" });

  if (scopes && rule.scope !== "global" && rule.scope !== "unknown" && !scopes.includes(rule.scope)) return skip("scope_excluded");
  const matched = files.filter((file) => matchesAnyPathPattern(file.path, rule.paths)
    || (file.previousPath !== undefined && matchesAnyPathPattern(file.previousPath, rule.paths)));
  const relevant = matched.filter((file) => coverage.get(file) !== "generated" && !isModeOnly(file));
  if (matched.length === 0) return skip("no_matching_files");
  if (relevant.length === 0) return skip(matched.every((file) => coverage.get(file) === "generated") ? "generated_files_only" : "no_content_changes");

  const readable = Object.freeze(relevant.filter((file) => isReadable(coverage.get(file))));
  const unreadable = relevant
    .filter((file) => !isReadable(coverage.get(file)) || movedIntoPaths(file, rule.paths))
    .map((file) => file.path);
  const applicable = {
    ...base,
    applicability: { status: "applicable", paths: relevant.map((file) => file.path) } as RuleApplicability
  };
  const listUnevaluated = (paths: readonly string[]) => {
    const known = files.filter((file) => paths.includes(file.path)).map((file) => file.path);
    return known.length > 0 ? { unevaluatedPaths: known } : {};
  };
  // Evaluators are untrusted callbacks; they must never be able to alter the approved rule.
  const isolatedRule = deepFreeze(structuredClone(rule));
  let evaluator: KnowledgeGateRuleEvaluator | undefined;
  let identity: { id: string; deterministic: boolean; pathBased: boolean } | undefined;
  try {
    evaluator = evaluators.find((candidate) => candidate.supports(isolatedRule));
    if (evaluator) identity = { id: String(evaluator.id), deterministic: evaluator.deterministic === true, pathBased: evaluator.basis === "paths" };
  } catch {
    return { ...applicable, ...listUnevaluated(unreadable), outcome: "unable_to_evaluate", reason: "evaluator_error" };
  }
  if (!evaluator || !identity) return { ...applicable, ...listUnevaluated(unreadable), outcome: "unable_to_evaluate", reason: "no_evaluator" };

  const evaluated = identity.pathBased ? Object.freeze(relevant) : readable;
  const visible = identity.pathBased ? files : readable;
  const skippedPaths = identity.pathBased ? [] : unreadable;
  const withEvaluator = { ...applicable, ...listUnevaluated(skippedPaths), evaluator: identity.id };
  if (evaluated.length === 0) return { ...withEvaluator, outcome: "unable_to_evaluate", reason: "unreadable_files" };
  let outcome: RuleEvaluatorOutcome | undefined;
  try {
    outcome = normalizeOutcome(await evaluator.evaluate(isolatedRule, evaluated, visible));
  } catch {
    outcome = undefined;
  }
  if (!outcome) return { ...withEvaluator, outcome: "unable_to_evaluate", reason: "evaluator_error" };
  const reportedPaths = "unevaluatedPaths" in outcome ? listUnevaluated([...skippedPaths, ...(outcome.unevaluatedPaths ?? [])]) : {};

  switch (outcome.outcome) {
    case "violations": {
      if (outcome.evidence.length === 0) return { ...withEvaluator, outcome: "unable_to_evaluate", reason: "violation_without_evidence" };
      const safe = safeOutput(visible);
      const remediation = safe(outcome.remediation, defaultRemediation);
      for (const evidence of outcome.evidence) {
        findings.push(toFinding(rule, identity, locate(evidence.path, evidence.line, evaluated), safe(evidence.detail, defaultEvidence), remediation));
      }
      return { ...withEvaluator, ...reportedPaths, outcome: "violations" };
    }
    case "unable_to_evaluate":
      return { ...withEvaluator, ...reportedPaths, outcome: "unable_to_evaluate", reason: reasonCode(outcome.reason) };
    case "compliant":
    case "not_applicable":
      if (skippedPaths.length > 0) return { ...withEvaluator, outcome: "unable_to_evaluate", reason: "unreadable_files" };
      return outcome.outcome === "compliant"
        ? { ...withEvaluator, outcome: "compliant" }
        : { ...withEvaluator, outcome: "skipped", reason: reasonCode(outcome.reason) };
  }
}

/** Evaluator reasons are surfaced only as short snake_case codes, so they cannot carry source text or credentials. */
function reasonCode(reason: unknown): string {
  return typeof reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : "unspecified";
}

/**
 * Copies an untrusted evaluator result into plain data, or returns undefined when it is malformed.
 * Runs inside the per-rule error boundary, so throwing getters are contained too.
 */
function normalizeOutcome(raw: unknown): RuleEvaluatorOutcome | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw.outcome) {
    case "compliant":
      return { outcome: "compliant" };
    case "not_applicable":
      return { outcome: "not_applicable", reason: reasonCode(raw.reason) };
    case "unable_to_evaluate":
      return { outcome: "unable_to_evaluate", reason: reasonCode(raw.reason), ...unevaluatedPathsOf(raw) };
    case "violations": {
      if (!Array.isArray(raw.evidence)) return undefined;
      const evidence: RuleEvidence[] = [];
      for (const item of raw.evidence as unknown[]) {
        if (!isRecord(item)) return undefined;
        const { path, line, detail } = item;
        evidence.push({
          ...(typeof path === "string" ? { path } : {}),
          ...(Number.isSafeInteger(line) ? { line: line as number } : {}),
          detail: typeof detail === "string" ? detail : ""
        });
      }
      const remediation = raw.remediation;
      return { outcome: "violations", evidence, ...(typeof remediation === "string" ? { remediation } : {}), ...unevaluatedPathsOf(raw) };
    }
    default:
      return undefined;
  }
}

function unevaluatedPathsOf(raw: Record<string, unknown>): { unevaluatedPaths?: string[] } {
  const paths = raw.unevaluatedPaths;
  return Array.isArray(paths) ? { unevaluatedPaths: paths.filter((path): path is string => typeof path === "string") } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Findings must stay source-free and secret-free even when an evaluator misbehaves: evaluator text
 * that quotes a diff line, looks like a credential, or is not a short string is replaced.
 */
function safeOutput(files: readonly ChangedFile[]): (text: string | undefined, fallback: string) => string {
  const quotesLine = diffLineQuoteDetector(files);
  const cache = new Map<string, boolean>();
  return (text, fallback) => {
    if (typeof text !== "string" || text.trim().length === 0 || text.length > maxOutputLength) return fallback;
    let safe = cache.get(text);
    if (safe === undefined) {
      safe = !secretDetector.containsSecret(text) && !quotesLine(text);
      cache.set(text, safe);
    }
    return safe ? text : fallback;
  };
}

/** Keeps exact coordinates only when they point at an added line of an evaluated file. */
function locate(path: string | undefined, line: number | undefined, files: readonly ChangedFile[]): FindingLocation {
  const file = path === undefined ? undefined : files.find((candidate) => candidate.path === path);
  if (!file) return { kind: "change_set" };
  const added = line !== undefined && file.hunks.some((hunk) => hunk.lines.some((item) => item.kind === "added" && item.newLine === line));
  return added && line !== undefined ? { kind: "line", path: file.path, line } : { kind: "file", path: file.path };
}

function toFinding(
  rule: KnowledgeGateRule,
  evaluator: { readonly id: string; readonly deterministic: boolean },
  location: FindingLocation,
  evidence: string,
  remediation: string | undefined
): KnowledgeGateFinding {
  const where = location.kind === "line" ? `${location.path}:${location.line}` : location.kind === "file" ? location.path : "";
  const id = createHash("sha256").update([rule.id, rule.revision, evaluator.id, where, evidence].join("\u0000")).digest("hex").slice(0, 16);
  return {
    id: `finding_${id}`,
    ruleId: rule.id,
    ruleRevision: rule.revision,
    sourceMemoryId: rule.sourceMemoryId,
    ruleType: rule.type,
    level: rule.level,
    severity: rule.level === "enforceable" && evaluator.deterministic ? "error" : "warning",
    evaluator: evaluator.id,
    location,
    evidence,
    rationale: rule.content,
    remediation: remediation ?? defaultRemediation
  };
}

function classifyFile(file: ChangedFile, limits: KnowledgeGateEvaluationLimits): FileCoverage {
  if (file.generated) return "generated";
  if (file.binary) return "binary";
  if (file.hunks.length === 0 && file.status !== "deleted" && file.noTextChanges !== true) return "unavailable";
  const changed = file.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.kind !== "context");
  if (changed.length === 0) return "no_text_changes";
  if (changed.length > limits.maxChangedLinesPerFile) return "oversized";
  if (file.hunks.some((hunk) => hunk.lines.some((line) => line.content.length > limits.maxLineLength))) return "oversized";
  return "text";
}

function isReadable(coverage: FileCoverage | undefined): boolean {
  return coverage === "text" || coverage === "no_text_changes";
}

/** A modified file asserted to have no text changes only changed its mode. */
function isModeOnly(file: ChangedFile): boolean {
  return file.status === "modified" && file.noTextChanges === true;
}

/** Unchanged content of a file renamed or copied into the rule's paths is not part of the diff. */
function movedIntoPaths(file: ChangedFile, paths: readonly string[]): boolean {
  return file.previousPath !== undefined
    && matchesAnyPathPattern(file.path, paths)
    && !matchesAnyPathPattern(file.previousPath, paths);
}

function fileCoverageEntry(file: ChangedFile, coverage: FileCoverage): KnowledgeGateFileCoverage {
  return { path: file.path, ...(file.previousPath !== undefined ? { previousPath: file.previousPath } : {}), status: file.status, coverage };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
