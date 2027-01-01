import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  createAdvisoryReviewEvaluator, defaultKnowledgeGateEvaluators, evaluateKnowledgeGate, KNOWLEDGE_GATE_PATH, loadKnowledgeGateBaseline, parseUnifiedDiff, SecretDetector,
} from "@openmembrane/core";
import type { AdvisoryReviewRecord, ChangeSetIssue, KnowledgeGateBaseline, KnowledgeGateEvaluation, KnowledgeGateFinding } from "@openmembrane/core";
import { EXIT_CODES } from "./exitCodes";
import type { ExitCode } from "./exitCodes";
import { formatResult } from "./formatters";
import { describeBaseline, GateSourceError, InputTooLargeError, maxSnapshotBytes, readGateSnapshot, resolveCommit } from "./gate";
import { measure, readBaseFeedback } from "./gateFeedback";
import type { CheckPrFeedback, CheckPrMetrics } from "./gateFeedback";
import { createConfiguredReviewer, REVIEW_API_KEY_VARIABLE } from "./modelReview";
import type { ModelReviewOptions, ReviewerFactory } from "./modelReview";
import type { CheckPrCommand, GitHubCheckMode } from "./parseArgs";

const run = promisify(execFile);
const maxDiffBytes = 64 * 1024 * 1024;
const maxListedItems = 50;
/** Wide context lets import checks see comments and template literals that open above a change. */
const contextLines = 50;

export const CHECK_PR_SCHEMA_VERSION = 1;

export const checkPrStatuses = ["clean", "advisory", "advisory_incomplete", "violation", "unable_to_evaluate"] as const;
export type CheckPrStatus = (typeof checkPrStatuses)[number];

const statusExitCodes: Readonly<Record<CheckPrStatus, ExitCode>> = {
  clean: EXIT_CODES.success,
  advisory: EXIT_CODES.success,
  advisory_incomplete: EXIT_CODES.success,
  violation: EXIT_CODES.violation,
  unable_to_evaluate: EXIT_CODES.partial,
};

export interface CheckPrComparison {
  readonly source: "git" | "diff_file";
  readonly base?: { readonly ref: string; readonly revision: string };
  readonly head?: { readonly ref: string; readonly revision: string };
  /** Commit the diff starts from; the snapshot still comes from `base`. */
  readonly mergeBase?: string;
}

export interface CheckPrModelReview {
  readonly provider: ModelReviewOptions["provider"];
  readonly model: string;
  readonly includeConfidentialRules: boolean;
  /** False if no API key was set, so nothing was sent. */
  readonly available: boolean;
  /** One entry per rule that was considered for review. Suggestions are unverified model output. */
  readonly reviews: readonly AdvisoryReviewRecord[];
}

export interface CheckPrReport {
  readonly schemaVersion: typeof CHECK_PR_SCHEMA_VERSION;
  readonly status: CheckPrStatus;
  readonly exitCode: ExitCode;
  readonly comparison: CheckPrComparison;
  readonly baseline: Record<string, unknown>;
  readonly evaluation: KnowledgeGateEvaluation;
  /** Present only if the snapshot came from the base commit; exceptions are not read from anywhere else. */
  readonly feedback?: CheckPrFeedback;
  readonly metrics: CheckPrMetrics;
  /** Present only if model review was requested. It never affects `exitCode`. */
  readonly modelReview?: CheckPrModelReview;
}

export type CheckPrOutcome =
  | { readonly exitCode: ExitCode }
  | { readonly exitCode: ExitCode; readonly error: { readonly code: string; readonly message: string } };

/** Writes the report to stdout, or returns an error for the caller to write to stderr. */
export async function runCheckPr(cmd: CheckPrCommand, cwd = process.cwd()): Promise<CheckPrOutcome> {
  try {
    const report = await checkPr(cmd, cwd);
    // The runner takes "##[" anywhere in a line for a command; inside JSON it can be escaped without changing the value.
    process.stdout.write((cmd.output === "text" ? formatCheckPrText(report) : formatResult(report, cmd.output).replaceAll("##[", "##\\u005b")) + "\n");
    if (!cmd.githubCheck) return { exitCode: report.exitCode };
    return await publish(report, cmd.githubCheck);
  } catch (error) {
    if (error instanceof GateSourceError) {
      return { exitCode: EXIT_CODES.invalid, error: { code: "CHECK_PR_INPUT_ERROR", message: printable(error.message) } };
    }
    // Unexpected errors may carry diff text (for example captured process output), so only the class is reported.
    const name = error instanceof Error ? error.name : "unknown";
    return { exitCode: EXIT_CODES.failure, error: { code: "CHECK_PR_FAILED", message: `The check failed unexpectedly (${name}); nothing was evaluated.` } };
  }
}

/**
 * In required mode the job fails with the verdict, because branch protection does not reliably count a check run
 * created with the workflow token.
 */
async function publish(report: CheckPrReport, mode: GitHubCheckMode): Promise<CheckPrOutcome> {
  const { GitHubCheckError, publishGitHubCheck } = await import("./githubCheck");
  try {
    const result = await publishGitHubCheck(report, mode);
    process.stderr.write(`GitHub check ${result === "published" ? "published" : "already up to date"}.\n`);
    return { exitCode: mode === "required" ? report.exitCode : EXIT_CODES.success };
  } catch (error) {
    if (!(error instanceof GitHubCheckError)) throw error;
    return { exitCode: EXIT_CODES.failure, error: { code: "GITHUB_CHECK_NOT_PUBLISHED", message: error.message } };
  }
}

export async function checkPr(
  cmd: CheckPrCommand, cwd: string, createReviewer: ReviewerFactory = createConfiguredReviewer
): Promise<CheckPrReport> {
  const base = cmd.base === undefined ? undefined : { ref: cmd.base, revision: await resolveCommit(cmd.base, cwd) };

  let readSnapshot: () => Promise<string | undefined>;
  let baselineSource: string;
  if (cmd.snapshot !== undefined) {
    const path = resolve(cwd, cmd.snapshot);
    baselineSource = cmd.snapshot;
    readSnapshot = () => readBoundedFile(path, "snapshot", maxSnapshotBytes);
  } else if (base) {
    baselineSource = `${base.ref}:${KNOWLEDGE_GATE_PATH}`;
    readSnapshot = () => readGateSnapshot({ ref: base.revision }, cwd);
  } else {
    throw new GateSourceError("Provide --base or --snapshot to locate the approved snapshot.");
  }

  const snapshotText = await orTooLarge(readSnapshot());
  const baseline: KnowledgeGateBaseline = snapshotText instanceof InputTooLargeError
    ? { status: "invalid", issues: [{ path: "$", message: snapshotText.message }] }
    : loadKnowledgeGateBaseline(snapshotText);
  const feedback = base && cmd.snapshot === undefined ? await readBaseFeedback(base, baseline, cwd) : undefined;

  let diff: string | InputTooLargeError;
  let headRevision: string;
  let comparison: CheckPrComparison;
  if (cmd.diff !== undefined) {
    const text = await orTooLarge(readBoundedFile(resolve(cwd, cmd.diff), "diff", maxDiffBytes));
    if (text === undefined) throw new GateSourceError(`Diff file "${cmd.diff}" was not found.`);
    // An empty file usually means the command that produced it failed.
    if (typeof text === "string" && text.trim() === "") throw new GateSourceError(`Diff file "${cmd.diff}" is empty.`);
    diff = text;
    headRevision = contentRevision("diff", typeof text === "string" ? text : "");
    comparison = { source: "diff_file", ...(base ? { base } : {}) };
  } else {
    if (!base) throw new GateSourceError("Provide --base or --diff to select the change.");
    const headRef = cmd.head ?? "HEAD";
    const head = { ref: headRef, revision: await resolveCommit(headRef, cwd) };
    const mergeBase = await findMergeBase(base, head, cwd);
    diff = await orTooLarge(readGitDiff(mergeBase, head.revision, cwd));
    headRevision = head.revision;
    comparison = { source: "git", base, head, mergeBase };
  }

  const baseRevision = base?.revision ?? contentRevision("snapshot", typeof snapshotText === "string" ? snapshotText : "");
  const parsed = diff instanceof InputTooLargeError
    ? { ok: false as const, issues: [{ path: "$.diff", message: diff.message }] }
    : parseUnifiedDiff(diff, { baseRevision, headRevision });
  const reviews: AdvisoryReviewRecord[] = [];
  const reviewer = cmd.review && createReviewer(cmd.review);
  let evaluation = await evaluateKnowledgeGate({
    baseline, baselineRevision: baseRevision, changeSet: parsed.ok ? parsed.changeSet : undefined,
    exceptions: feedback?.exceptions ?? [],
    ...(cmd.review ? {
      evaluators: [...defaultKnowledgeGateEvaluators, createAdvisoryReviewEvaluator({
        sendRulesAndDiffsToReviewer: true, reviewer, includeConfidentialRules: cmd.review.includeConfidentialRules,
        onReview: (record) => reviews.push(record),
      })],
    } : {}),
  });
  // The evaluator only sees that the input is unusable; the issues say why.
  if (!parsed.ok && evaluation.reason === "unsupported_input") evaluation = { ...evaluation, issues: parsed.issues };

  const status = statusOf(evaluation);
  return {
    schemaVersion: CHECK_PR_SCHEMA_VERSION, status, exitCode: statusExitCodes[status], comparison,
    baseline: describeBaseline(baseline, baselineSource), evaluation,
    ...(feedback ? { feedback: feedback.summary } : {}), metrics: measure(evaluation, feedback?.falsePositives ?? new Set()),
    ...(cmd.review ? {
      modelReview: {
        provider: cmd.review.provider, model: cmd.review.model, includeConfidentialRules: cmd.review.includeConfidentialRules,
        available: reviewer !== undefined, reviews,
      },
    } : {}),
  };
}

function statusOf(evaluation: KnowledgeGateEvaluation): CheckPrStatus {
  if (evaluation.enforcement === "failed") return "violation";
  if (evaluation.enforcement === "unable_to_evaluate") return "unable_to_evaluate";
  if (evaluation.state === "findings") return "advisory";
  return evaluation.state === "passed" ? "clean" : "advisory_incomplete";
}

/** Returns a size-limit failure as a value, because it is reported as unevaluable rather than as invalid input. */
async function orTooLarge<T>(read: Promise<T>): Promise<T | InputTooLargeError> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof InputTooLargeError) return error;
    throw error;
  }
}

function contentRevision(kind: string, text: string): string {
  return `${kind}-sha256:${createHash("sha256").update(text).digest("hex")}`;
}

async function findMergeBase(
  base: { ref: string; revision: string }, head: { ref: string; revision: string }, cwd: string
): Promise<string> {
  try {
    const { stdout } = await run("git", ["merge-base", base.revision, head.revision], { cwd });
    return stdout.trim();
  } catch {
    throw new GateSourceError(`No common ancestor of "${base.ref}" and "${head.ref}" is available. In a shallow clone, fetch the full history first.`);
  }
}

async function readGitDiff(from: string, to: string, cwd: string): Promise<string> {
  // Every option pins the format or stops user config from running external programs or hiding changes.
  const args = [
    "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/",
    "--find-renames", "--submodule=short", "--ignore-submodules=none", `--unified=${contextLines}`, from, to, "--",
  ];
  try {
    return (await run("git", args, { cwd, maxBuffer: maxDiffBytes })).stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new InputTooLargeError("diff", maxDiffBytes);
    throw new GateSourceError("git could not produce a diff between the merge base and the head revision.");
  }
}

async function readBoundedFile(path: string, kind: "diff" | "snapshot", maxBytes: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw new InputTooLargeError(kind, maxBytes);
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof GateSourceError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new GateSourceError(`Could not read the ${kind} file.`);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const secretDetector = new SecretDetector();

const headlines: Readonly<Record<CheckPrStatus, string>> = {
  clean: "passed",
  advisory: "passed, but there are findings to read",
  advisory_incomplete: "no enforceable violations, but some advisory rules could not be evaluated",
  violation: "FAILED, enforceable rule violated",
  unable_to_evaluate: "UNABLE TO EVALUATE, this is not a pass",
};

export function formatCheckPrText(report: CheckPrReport): string {
  const { evaluation, comparison, baseline } = report;
  const lines = [`Knowledge check: ${headlines[report.status]}`];
  if (comparison.base) lines.push(`Base: ${comparison.base.ref} (${comparison.base.revision})`);
  if (comparison.head) lines.push(`Head: ${comparison.head.ref} (${comparison.head.revision})`);
  lines.push(`Snapshot: ${String(baseline.source)} (${String(baseline.status)})`);
  if (report.feedback?.status === "invalid") lines.push(`Feedback: ignored because the file is invalid, so no exception applies: ${withoutSecret(String(report.feedback.message))}`);
  if (evaluation.reason) {
    lines.push(`Reason: ${evaluation.reason}`);
    if (evaluation.reason === "baseline_invalid") lines.push(`Details: ${withoutSecret(String(baseline.message))}`);
    lines.push(...listed(evaluation.issues ?? [], (issue: ChangeSetIssue) => [`Issue: ${withoutSecret(issue.path)}: ${withoutSecret(issue.message)}`]));
    return lines.map(printable).join("\n");
  }
  lines.push(`Checked: ${evaluation.files.length} changed file(s), ${evaluation.rules.length} active rule(s)`);
  if (report.modelReview) lines.push(describeModelReview(report.modelReview));
  const { actionable, waived, falsePositives, unavailableRules } = report.metrics;
  lines.push(`Result: ${actionable} actionable, ${waived} waived, ${falsePositives} recorded as false positive, ${unavailableRules} rule(s) not fully evaluated`);
  const findings = [...evaluation.findings].sort(byUrgency);
  if (findings.length > 0) lines.push("", `Findings (${findings.length}):`, ...listed(findings, describeFinding));
  const incomplete = evaluation.rules
    .filter((rule) => rule.outcome === "unable_to_evaluate" || (rule.unevaluatedPaths?.length ?? 0) > 0)
    .sort((left, right) => Number(right.level === "enforceable") - Number(left.level === "enforceable"));
  if (incomplete.length > 0) {
    lines.push("", `Not fully evaluated (${incomplete.length}):`, ...listed(incomplete, (rule) => {
      const paths = rule.unevaluatedPaths ?? [];
      const shown = paths.slice(0, 5).map(withoutSecret).join(", ") + (paths.length > 5 ? `, and ${paths.length - 5} more` : "");
      return [`- ${rule.ruleId} revision ${rule.ruleRevision} (${rule.level}): ${rule.reason ?? "some files were not evaluated"}${shown ? ` [${shown}]` : ""}`];
    }));
  }
  return lines.map(printable).join("\n");
}

function describeModelReview({ provider, model, available, reviews }: CheckPrModelReview): string {
  if (!available) return `Model review: not run, because ${REVIEW_API_KEY_VARIABLE} is not set`;
  const suggestions = reviews.reduce((count, review) => count + review.suggestions.length, 0);
  return `Model review (${provider}, ${model}): ${suggestions} unverified suggestion(s) for ${reviews.length} rule(s); they never fail the check`;
}

/** Unwaived errors first, so a truncated list never hides why the check failed. */
export function byUrgency(left: KnowledgeGateFinding, right: KnowledgeGateFinding): number {
  const rank = (finding: KnowledgeGateFinding) => finding.waiver ? 2 : finding.severity === "error" ? 0 : 1;
  return rank(left) - rank(right);
}

export function describeWaiver({ waiver }: Pick<KnowledgeGateFinding, "waiver">): string[] {
  return waiver ? [`Waived until ${waiver.expiresOn} by ${waiver.feedbackId}: ${waiver.reason}`] : [];
}

function describeFinding(finding: KnowledgeGateFinding): string[] {
  const { location } = finding;
  const where = location.kind === "line" ? `${withoutSecret(location.path)}:${location.line}` : location.kind === "file" ? withoutSecret(location.path) : "whole change";
  return [
    `- [${finding.waiver ? "waived" : finding.severity}] ${finding.ruleId} revision ${finding.ruleRevision} (${finding.level}) at ${where}`,
    `  Rule: ${finding.rationale}`,
    `  Evidence: ${finding.evidence}`,
    `  Remediation: ${finding.remediation}`,
    `  Finding: ${finding.id}`,
    ...describeWaiver(finding).map((line) => `  ${line}`),
  ];
}

function listed<T>(items: readonly T[], describe: (item: T) => string[]): string[] {
  const lines = items.slice(0, maxListedItems).flatMap(describe);
  return items.length > maxListedItems ? [...lines, `... and ${items.length - maxListedItems} more; use --output json for the full list.`] : lines;
}

/**
 * For file names and for messages that quote the input: the report may end up in a log or a check that others can
 * read.
 */
function withoutSecret(text: string): string {
  return hasSecret(text) ? "[hidden: looks like a credential]" : text;
}

export function hasSecret(text: string): boolean {
  return secretDetector.containsSecretInAnyCase(text);
}

/**
 * Paths and refs come from the change, so line breaks, terminal or bidi controls, and the "##[" that starts a
 * GitHub Actions command must not reach a log.
 */
export function printable(line: string): string {
  return line.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, " ").replaceAll("##[", "## [");
}
