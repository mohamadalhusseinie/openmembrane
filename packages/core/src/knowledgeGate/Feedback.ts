import { createId } from "@openmembrane/shared";
import { OpenMembraneError } from "../errors/OpenMembraneError";
import { SecretDetector } from "../filtering/SecretDetector";
import type { KnowledgeGateFinding } from "./evaluateKnowledgeGate";
import {
  formatKnowledgeGateIssues, type KnowledgeGateIssue, type KnowledgeGateRule, type KnowledgeGateSnapshot
} from "./KnowledgeGate";
import { matchesPathPattern, pathPatternProblem } from "./pathPattern";
import {
  add, checkKeys, compare, includes, isPositiveInteger, isRecord, isTimestamp, reasonProblem, reject, ruleIdPattern, type Issues
} from "./validation";

export const KNOWLEDGE_FEEDBACK_PATH = "openmembrane/knowledge-feedback.json";
export const KNOWLEDGE_FEEDBACK_SCHEMA_VERSION = 1;
export const MAX_KNOWLEDGE_FEEDBACK_ENTRIES = 5000;
/** Keeps the whole file readable from a commit and through the daemon. */
export const MAX_KNOWLEDGE_FEEDBACK_BYTES = 4 * 1024 * 1024;
export const MAX_EXCEPTION_PATHS = 20;
export const MAX_EXCEPTION_DAYS = 180;

export const knowledgeFeedbackKinds = ["confirmed_violation", "false_positive", "exception", "knowledge_correction"] as const;
export type KnowledgeFeedbackKind = (typeof knowledgeFeedbackKinds)[number];

/** A person's judgement on one rule revision. Entries are withdrawn, never deleted. */
export interface KnowledgeFeedbackEntry {
  id: string;
  kind: KnowledgeFeedbackKind;
  ruleId: string;
  ruleRevision: number;
  findingId?: string;
  /** The checked revision the finding was reported for: the same ID can mean other code in another change. */
  headRevision?: string;
  /** Only for exceptions: the files whose findings are waived. */
  paths?: string[];
  /** Only for exceptions: the last UTC day on which it applies. */
  expiresOn?: string;
  reason: string;
  recordedAt: string;
  withdrawn?: { at: string; reason: string };
}

export interface KnowledgeFeedback {
  schemaVersion: typeof KNOWLEDGE_FEEDBACK_SCHEMA_VERSION;
  entries: KnowledgeFeedbackEntry[];
}

export type KnowledgeFeedbackParseResult =
  | { ok: true; feedback: KnowledgeFeedback }
  | { ok: false; issues: KnowledgeGateIssue[] };

export interface RecordKnowledgeFeedbackOptions {
  now: string;
  kind: KnowledgeFeedbackKind;
  ruleId: string;
  ruleRevision: number;
  reason: string;
  findingId?: string | undefined;
  headRevision?: string | undefined;
  paths?: readonly string[] | undefined;
  expiresOn?: string | undefined;
}

export interface KnowledgeFeedbackMutation {
  feedback: KnowledgeFeedback;
  entry: KnowledgeFeedbackEntry;
}

export const knowledgeExceptionStates = ["active", "expired", "rule_changed", "withdrawn"] as const;
export type KnowledgeExceptionState = (typeof knowledgeExceptionStates)[number];

const entryIdPattern = /^feedback_[A-Za-z0-9_-]{1,64}$/;
const findingIdPattern = /^finding_[0-9a-f]{16}$/;
const headRevisionPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|diff-sha256:[0-9a-f]{64})$/;
/** Control characters, line separators, and bidirectional controls. */
const unsafeReasonPattern = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const entryKeys = ["id", "kind", "ruleId", "ruleRevision", "findingId", "headRevision", "paths", "expiresOn", "reason", "recordedAt", "withdrawn"];
const dayMs = 24 * 60 * 60 * 1000;
const secretDetector = new SecretDetector();

export function parseKnowledgeFeedback(text: string): KnowledgeFeedbackParseResult {
  if (Buffer.byteLength(text, "utf8") > MAX_KNOWLEDGE_FEEDBACK_BYTES) {
    return { ok: false, issues: [{ path: "$", message: `The feedback file exceeds ${MAX_KNOWLEDGE_FEEDBACK_BYTES / (1024 * 1024)} MiB. Remove entries that are no longer needed through a reviewed change.` }] };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, issues: [{ path: "$", message: "The knowledge feedback file is not valid JSON." }] };
  }
  const issues: Issues = [];
  if (!isRecord(value)) return { ok: false, issues: [{ path: "$", message: "The feedback file must be a JSON object." }] };
  checkKeys(issues, value, ["schemaVersion", "entries"], "$");
  if (value.schemaVersion !== KNOWLEDGE_FEEDBACK_SCHEMA_VERSION) {
    add(issues, "$.schemaVersion", `schemaVersion must be ${KNOWLEDGE_FEEDBACK_SCHEMA_VERSION}; a newer file needs a newer OpenMembrane.`);
    return { ok: false, issues };
  }
  if (!Array.isArray(value.entries)) {
    add(issues, "$.entries", "entries must be an array.");
    return { ok: false, issues };
  }
  if (value.entries.length > MAX_KNOWLEDGE_FEEDBACK_ENTRIES) {
    add(issues, "$.entries", `The file may contain at most ${MAX_KNOWLEDGE_FEEDBACK_ENTRIES} entries.`);
    return { ok: false, issues };
  }
  const ids = new Set<unknown>();
  value.entries.forEach((entry: unknown, index: number) => {
    const path = `$.entries[${index}]`;
    if (!isRecord(entry)) {
      add(issues, path, "Each entry must be an object.");
      return;
    }
    validateEntry(issues, entry, path);
    if (ids.has(entry.id)) add(issues, `${path}.id`, "Entry IDs must be unique.");
    ids.add(entry.id);
  });
  return issues.length > 0
    ? { ok: false, issues }
    : { ok: true, feedback: { schemaVersion: KNOWLEDGE_FEEDBACK_SCHEMA_VERSION, entries: value.entries as KnowledgeFeedbackEntry[] } };
}

function validateEntry(issues: Issues, entry: Record<string, unknown>, path: string): void {
  checkKeys(issues, entry, entryKeys, path);
  const { id, kind, ruleId, ruleRevision, findingId, headRevision, paths, expiresOn, reason, recordedAt, withdrawn } = entry;
  if (typeof id !== "string" || !entryIdPattern.test(id)) add(issues, `${path}.id`, "id must match feedback_<letters, digits, _ or ->.");
  if (!includes(knowledgeFeedbackKinds, kind)) add(issues, `${path}.kind`, `kind must be one of: ${knowledgeFeedbackKinds.join(", ")}.`);
  if (typeof ruleId !== "string" || !ruleIdPattern.test(ruleId)) add(issues, `${path}.ruleId`, "ruleId must be a rule ID.");
  if (!isPositiveInteger(ruleRevision)) add(issues, `${path}.ruleRevision`, "ruleRevision must be a positive integer.");
  if (findingId !== undefined && (typeof findingId !== "string" || !findingIdPattern.test(findingId))) {
    add(issues, `${path}.findingId`, "findingId must be a finding ID from a check report.");
  }
  if (headRevision !== undefined && (typeof headRevision !== "string" || !headRevisionPattern.test(headRevision))) {
    add(issues, `${path}.headRevision`, "headRevision must be the full head revision from a check report.");
  }
  if (isVerdict(kind)) {
    if (findingId === undefined) add(issues, `${path}.findingId`, `${kind} requires the finding ID it judges.`);
    if (headRevision === undefined) add(issues, `${path}.headRevision`, `${kind} requires the head revision of the report with the finding.`);
  }
  validateReason(issues, reason, `${path}.reason`);
  if (!isTimestamp(recordedAt)) add(issues, `${path}.recordedAt`, "recordedAt must be an ISO-8601 UTC timestamp.");
  if (withdrawn !== undefined) {
    if (!isRecord(withdrawn)) {
      add(issues, `${path}.withdrawn`, "withdrawn must be an object.");
    } else {
      checkKeys(issues, withdrawn, ["at", "reason"], `${path}.withdrawn`);
      if (!isTimestamp(withdrawn.at)) add(issues, `${path}.withdrawn.at`, "at must be an ISO-8601 UTC timestamp.");
      validateReason(issues, withdrawn.reason, `${path}.withdrawn.reason`);
    }
  }
  if (kind !== "exception") {
    if (paths !== undefined) add(issues, `${path}.paths`, "Only exceptions have paths.");
    if (expiresOn !== undefined) add(issues, `${path}.expiresOn`, "Only exceptions expire.");
    return;
  }
  validateExceptionPaths(issues, paths, `${path}.paths`);
  const problem = expiryProblem(expiresOn, recordedAt);
  if (problem) add(issues, `${path}.expiresOn`, problem);
}

function isVerdict(kind: unknown): kind is "confirmed_violation" | "false_positive" {
  return kind === "confirmed_violation" || kind === "false_positive";
}

function validateReason(issues: Issues, reason: unknown, path: string): void {
  const problem = typeof reason !== "string" ? "A reason is required."
    : unsafeReasonPattern.test(reason) ? "reason must be a single line without control characters."
    : reasonProblem(reason);
  if (problem) add(issues, path, problem);
}

/** An exception must name a place in the repository, so that it cannot switch a rule off everywhere. */
function validateExceptionPaths(issues: Issues, paths: unknown, path: string): void {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_EXCEPTION_PATHS) {
    add(issues, path, `An exception requires 1 to ${MAX_EXCEPTION_PATHS} path patterns.`);
    return;
  }
  if (new Set(paths).size !== paths.length) add(issues, path, "paths must not contain duplicates.");
  paths.forEach((pattern: unknown, index: number) => {
    const problem = typeof pattern !== "string" ? "Path patterns must be strings."
      : pathPatternProblem(pattern)
        ?? (secretDetector.containsSecretInAnyCase(pattern) ? "The pattern appears to contain a secret or credential." : undefined)
        ?? (/[*?]/.test(pattern.split("/")[0] ?? "") ? "An exception pattern must start with a literal file or directory name." : undefined);
    if (problem) add(issues, `${path}[${index}]`, problem);
  });
}

function expiryProblem(expiresOn: unknown, recordedAt: unknown): string | undefined {
  const end = typeof expiresOn === "string" && datePattern.test(expiresOn) ? Date.parse(`${expiresOn}T00:00:00.000Z`) : Number.NaN;
  // Some engines roll an impossible day over into the next month.
  if (Number.isNaN(end) || new Date(end).toISOString().slice(0, 10) !== expiresOn) return "An exception requires an expiry date as YYYY-MM-DD.";
  if (!isTimestamp(recordedAt)) return undefined;
  const days = (end - Date.parse(`${recordedAt.slice(0, 10)}T00:00:00.000Z`)) / dayMs;
  if (days < 0) return "The expiry date is before the day the exception was recorded.";
  return days > MAX_EXCEPTION_DAYS ? `An exception may last at most ${MAX_EXCEPTION_DAYS} days; record a new one to renew it.` : undefined;
}

/** Records a judgement. It never changes the rule: that stays a separate, reviewed snapshot edit. */
export function recordKnowledgeFeedback(
  feedback: KnowledgeFeedback | undefined,
  snapshot: KnowledgeGateSnapshot | undefined,
  options: RecordKnowledgeFeedbackOptions
): KnowledgeFeedbackMutation & { rule: KnowledgeGateRule } {
  const rule = snapshot?.rules.find((item) => item.id === options.ruleId);
  if (!rule) {
    const message = `Knowledge gate rule ${options.ruleId} was not found.`;
    throw new OpenMembraneError({ code: "KNOWLEDGE_GATE_RULE_NOT_FOUND", message, safeMessage: message, details: { ruleId: options.ruleId } });
  }
  if (options.ruleRevision > rule.revision) reject(`Rule ${rule.id} has no revision ${options.ruleRevision}; the latest is ${rule.revision}.`);
  if (options.kind === "exception" && (rule.status !== "active" || options.ruleRevision !== rule.revision)) {
    reject(`An exception applies to the current revision of an active rule; ${rule.id} is ${rule.status} at revision ${rule.revision}.`);
  }
  const entries = feedback?.entries ?? [];
  const earlier = isVerdict(options.kind)
    ? entries.find((entry) => !entry.withdrawn && isVerdict(entry.kind)
      && entry.findingId === options.findingId && entry.headRevision === options.headRevision)
    : undefined;
  if (earlier) reject(`Finding ${earlier.findingId} is already recorded as ${earlier.kind} (${earlier.id}); withdraw that entry first.`);
  const entry: KnowledgeFeedbackEntry = {
    id: createId("feedback"),
    kind: options.kind,
    ruleId: rule.id,
    ruleRevision: options.ruleRevision,
    ...(options.findingId === undefined ? {} : { findingId: options.findingId }),
    ...(options.headRevision === undefined ? {} : { headRevision: options.headRevision }),
    ...(options.paths === undefined ? {} : { paths: [...new Set(options.paths)].sort() }),
    ...(options.expiresOn === undefined ? {} : { expiresOn: options.expiresOn }),
    reason: options.reason.trim(),
    recordedAt: options.now
  };
  return { ...finalize([...entries, entry], entry), rule };
}

export function withdrawKnowledgeFeedback(
  feedback: KnowledgeFeedback | undefined, feedbackId: string, reason: string, now: string
): KnowledgeFeedbackMutation {
  const entries = feedback?.entries ?? [];
  const existing = entries.find((entry) => entry.id === feedbackId);
  if (!existing) {
    const message = `Knowledge feedback ${feedbackId} was not found in ${KNOWLEDGE_FEEDBACK_PATH}.`;
    throw new OpenMembraneError({ code: "KNOWLEDGE_FEEDBACK_NOT_FOUND", message, safeMessage: message, details: { feedbackId } });
  }
  if (existing.withdrawn) reject(`Knowledge feedback ${feedbackId} is already withdrawn.`);
  const entry = { ...existing, withdrawn: { at: now, reason: reason.trim() } };
  return finalize(entries.map((item) => item.id === feedbackId ? entry : item), entry);
}

function finalize(entries: KnowledgeFeedbackEntry[], entry: KnowledgeFeedbackEntry): KnowledgeFeedbackMutation {
  const parsed = parseKnowledgeFeedback(serializeKnowledgeFeedback({ schemaVersion: KNOWLEDGE_FEEDBACK_SCHEMA_VERSION, entries }));
  if (!parsed.ok) reject(`The feedback was refused: ${formatKnowledgeGateIssues(parsed.issues)}`);
  return { feedback: parsed.feedback, entry };
}

/** Deterministic serialization: entries sorted by ID, which also keeps parallel additions apart. */
export function serializeKnowledgeFeedback(feedback: KnowledgeFeedback): string {
  const entries = [...feedback.entries]
    .sort((left, right) => compare(left.id, right.id))
    .map((entry) => Object.fromEntries(entryKeys.flatMap((key) => {
      const value = entry[key as keyof KnowledgeFeedbackEntry];
      return value === undefined ? [] : [[key, value]];
    })));
  return `${JSON.stringify({ schemaVersion: feedback.schemaVersion, entries }, null, 2)}\n`;
}

/** `on` is a UTC day (YYYY-MM-DD). An exception dies with the rule revision it was made for. */
export function knowledgeExceptionState(
  entry: KnowledgeFeedbackEntry, rules: readonly KnowledgeGateRule[], on: string
): KnowledgeExceptionState {
  if (entry.withdrawn) return "withdrawn";
  const rule = rules.find((item) => item.id === entry.ruleId);
  if (rule?.status !== "active" || rule.revision !== entry.ruleRevision) return "rule_changed";
  return entry.expiresOn !== undefined && on <= entry.expiresOn ? "active" : "expired";
}

/**
 * Finds the exception that waives a finding. A finding without a file is never waived. A finding about a renamed
 * file as a whole may come from either path, so one exception must cover both.
 */
export function findWaiver(
  finding: Pick<KnowledgeGateFinding, "ruleId" | "ruleRevision" | "location">, exceptions: readonly KnowledgeFeedbackEntry[], renamedFrom?: string
): KnowledgeFeedbackEntry | undefined {
  const { location } = finding;
  if (location.kind === "change_set") return undefined;
  const affected = location.kind === "file" && renamedFrom !== undefined ? [location.path, renamedFrom] : [location.path];
  return exceptions.find((entry) => entry.kind === "exception" && entry.ruleId === finding.ruleId
    && entry.ruleRevision === finding.ruleRevision
    && affected.every((path) => (entry.paths ?? []).some((pattern) => matchesPathPattern(path, pattern))));
}

/** A wrong finding or rule is corrected by a person through the normal reviewed path; nothing here runs by itself. */
export function proposeRuleCorrection(entry: KnowledgeFeedbackEntry, rule: KnowledgeGateRule): string[] {
  if ((entry.kind !== "false_positive" && entry.kind !== "knowledge_correction") || rule.status !== "active") return [];
  const level = rule.level === "enforceable" ? " --enforceable" : "";
  return [
    `Narrow or reword the rule: update memory ${rule.sourceMemoryId} if its content is wrong, then run "openmembrane gate approve ${rule.sourceMemoryId}${level} --preview" with the corrected --paths and assertion options. Repeat every option the rule should keep; omitted ones are reset.`,
    `Replace the rule: approve the corrected memory as a new rule${level && ` with${level}`}, then run "openmembrane gate supersede ${rule.id} --replacement-id <ruleId> --preview".`,
    `Retire the rule: run "openmembrane gate revoke ${rule.id} --reason <text> --preview".`,
    "Rerun the chosen command without --preview and merge the snapshot change through a reviewed pull request. Until then the rule applies unchanged."
  ];
}

/**
 * Active verdicts, one per finding and head revision. Parallel branches can each add one, which the recording command
 * cannot see: the latest one stands for the finding. If they contradict each other, neither counts until one is withdrawn.
 */
export function settledVerdicts(entries: readonly KnowledgeFeedbackEntry[]): { verdicts: KnowledgeFeedbackEntry[]; conflicting: KnowledgeFeedbackEntry[] } {
  const byFinding = new Map<string, KnowledgeFeedbackEntry[]>();
  for (const entry of entries) {
    if (entry.withdrawn || !isVerdict(entry.kind)) continue;
    const key = `${entry.headRevision ?? ""} ${entry.findingId ?? ""}`;
    byFinding.set(key, [...byFinding.get(key) ?? [], entry]);
  }
  const groups = [...byFinding.values()];
  const agree = (group: readonly KnowledgeFeedbackEntry[]) => group.every((entry) =>
    entry.kind === group[0]!.kind && entry.ruleId === group[0]!.ruleId && entry.ruleRevision === group[0]!.ruleRevision);
  return {
    verdicts: groups.filter(agree).map((group) => group.reduce((latest, entry) => entry.recordedAt > latest.recordedAt ? entry : latest)),
    conflicting: groups.filter((group) => !agree(group)).flat(),
  };
}

/** Counts only entries about the rule's current revision, because earlier ones judge a rule that no longer exists. */
export interface KnowledgeFeedbackRuleSummary {
  ruleId: string;
  currentRevision: number;
  confirmedViolations: number;
  falsePositives: number;
  /** UTC day on which the latest false positive was recorded. */
  lastFalsePositiveOn?: string;
  activeExceptions: number;
  knowledgeCorrections: number;
}

export interface KnowledgeFeedbackSummary {
  confirmedViolations: number;
  falsePositives: number;
  /** False positives among all judged findings; absent until one was judged. */
  falsePositiveRate?: number;
  exceptions: Record<KnowledgeExceptionState, number>;
  activeExceptions: { feedbackId: string; ruleId: string; paths: string[]; recordedAt: string; expiresOn: string; reason: string }[];
  knowledgeCorrections: number;
  /** Contradictory verdicts about one finding; not counted until all but one are withdrawn. */
  conflictingVerdicts: { feedbackId: string; kind: KnowledgeFeedbackKind; findingId: string; headRevision: string }[];
  withdrawn: number;
  /** False positives and corrections whose rule was not revised since. */
  openProposals: { feedbackId: string; kind: KnowledgeFeedbackKind; ruleId: string; ruleRevision: number; reason: string }[];
  rules: KnowledgeFeedbackRuleSummary[];
}

export function summarizeKnowledgeFeedback(
  feedback: KnowledgeFeedback, rules: readonly KnowledgeGateRule[], on: string
): KnowledgeFeedbackSummary {
  const { verdicts, conflicting } = settledVerdicts(feedback.entries);
  const current = feedback.entries.filter((entry) => !entry.withdrawn && (!isVerdict(entry.kind) || verdicts.includes(entry)));
  const count = (entries: readonly KnowledgeFeedbackEntry[], kind: KnowledgeFeedbackKind) => entries.filter((entry) => entry.kind === kind).length;
  const isActive = (entry: KnowledgeFeedbackEntry) => entry.kind === "exception" && knowledgeExceptionState(entry, rules, on) === "active";
  const exceptions: Record<KnowledgeExceptionState, number> = { active: 0, expired: 0, rule_changed: 0, withdrawn: 0 };
  for (const entry of feedback.entries) if (entry.kind === "exception") exceptions[knowledgeExceptionState(entry, rules, on)] += 1;
  const confirmedViolations = count(current, "confirmed_violation");
  const falsePositives = count(current, "false_positive");
  const judged = confirmedViolations + falsePositives;
  return {
    confirmedViolations,
    falsePositives,
    ...(judged > 0 ? { falsePositiveRate: Math.round(falsePositives / judged * 1000) / 1000 } : {}),
    exceptions,
    activeExceptions: current.filter(isActive).map(({ id, ruleId, paths = [], recordedAt, expiresOn = "", reason }) =>
      ({ feedbackId: id, ruleId, paths, recordedAt, expiresOn, reason })),
    knowledgeCorrections: count(current, "knowledge_correction"),
    conflictingVerdicts: conflicting.map(({ id, kind, findingId = "", headRevision = "" }) => ({ feedbackId: id, kind, findingId, headRevision })),
    withdrawn: feedback.entries.filter((entry) => entry.withdrawn).length,
    openProposals: current
      .filter((entry) => (entry.kind === "false_positive" || entry.kind === "knowledge_correction")
        && rules.some((rule) => rule.id === entry.ruleId && rule.status === "active" && rule.revision === entry.ruleRevision))
      .map(({ id, kind, ruleId, ruleRevision, reason }) => ({ feedbackId: id, kind, ruleId, ruleRevision, reason })),
    rules: [...rules].sort((left, right) => compare(left.id, right.id)).flatMap(({ id: ruleId, revision }) => {
      const own = current.filter((entry) => entry.ruleId === ruleId && entry.ruleRevision === revision);
      if (own.length === 0) return [];
      const lastFalsePositive = own.filter((entry) => entry.kind === "false_positive").map((entry) => entry.recordedAt).sort().at(-1);
      return [{
        ruleId,
        currentRevision: revision,
        confirmedViolations: count(own, "confirmed_violation"),
        falsePositives: count(own, "false_positive"),
        ...(lastFalsePositive === undefined ? {} : { lastFalsePositiveOn: lastFalsePositive.slice(0, 10) }),
        activeExceptions: own.filter(isActive).length,
        knowledgeCorrections: count(own, "knowledge_correction")
      }];
    })
  };
}
