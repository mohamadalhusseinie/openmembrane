import { createId } from "@openmembrane/shared";
import { OpenMembraneError } from "../errors/OpenMembraneError";
import { SecretDetector } from "../filtering/SecretDetector";
import { defaultMemoryPolicy } from "../policy/Policy";
import { memoryScopes, type MemoryScope, type MemoryType } from "../types/MemoryCandidate";
import type { MemoryEntry } from "../types/MemoryEntry";

export const KNOWLEDGE_GATE_PATH = "openmembrane/knowledge-gate.json";
export const KNOWLEDGE_GATE_SCHEMA_VERSION = 1;
export const MAX_KNOWLEDGE_GATE_RULES = 1000;

export const knowledgeGateLevels = ["advisory", "enforceable"] as const;
export type KnowledgeGateLevel = (typeof knowledgeGateLevels)[number];

export const knowledgeGateRuleStatuses = ["active", "superseded", "revoked"] as const;
export type KnowledgeGateRuleStatus = (typeof knowledgeGateRuleStatuses)[number];

export const knowledgeGateChanges = ["created", "updated", "superseded", "revoked"] as const;
export type KnowledgeGateChange = (typeof knowledgeGateChanges)[number];

export const knowledgeGateRuleTypes = [
  "coding_rule",
  "architecture_decision",
  "known_gotcha",
  "testing_rule",
  "deployment_rule",
  "security_rule",
  "forbidden_pattern",
  "domain_knowledge"
] as const satisfies readonly MemoryType[];
export type KnowledgeGateRuleType = (typeof knowledgeGateRuleTypes)[number];

export const knowledgeGateAssertionKinds = ["forbidden_regex"] as const;
export type KnowledgeGateAssertionKind = (typeof knowledgeGateAssertionKinds)[number];

export interface KnowledgeGateAssertion {
  kind: KnowledgeGateAssertionKind;
  pattern: string;
  flags?: string;
}

export interface KnowledgeGateApproval {
  approvedAt: string;
  enforcementApprovedAt?: string;
}

export interface KnowledgeGateRevision {
  revision: number;
  change: KnowledgeGateChange;
  at: string;
  reason?: string;
}

export interface KnowledgeGateRule {
  id: string;
  revision: number;
  status: KnowledgeGateRuleStatus;
  sourceMemoryId: string;
  type: KnowledgeGateRuleType;
  content: string;
  scope: MemoryScope;
  paths: string[];
  level: KnowledgeGateLevel;
  assertion?: KnowledgeGateAssertion;
  approval: KnowledgeGateApproval;
  supersededBy?: string;
  history: KnowledgeGateRevision[];
}

export interface KnowledgeGateSnapshot {
  schemaVersion: typeof KNOWLEDGE_GATE_SCHEMA_VERSION;
  rules: KnowledgeGateRule[];
}

export interface KnowledgeGateIssue {
  path: string;
  message: string;
}

export type KnowledgeGateParseResult =
  | { ok: true; snapshot: KnowledgeGateSnapshot }
  | { ok: false; issues: KnowledgeGateIssue[] };

/**
 * Outcome of loading the pinned baseline. Only `loaded` may be evaluated; callers must report
 * `absent` and `invalid` as distinct non-passing outcomes.
 */
export type KnowledgeGateBaseline =
  | { status: "absent" }
  | { status: "invalid"; issues: KnowledgeGateIssue[] }
  | { status: "loaded"; snapshot: KnowledgeGateSnapshot; activeRules: KnowledgeGateRule[] };

export interface ApproveKnowledgeGateRuleOptions {
  now: string;
  paths?: readonly string[] | undefined;
  level?: KnowledgeGateLevel | undefined;
  assertion?: KnowledgeGateAssertion | undefined;
}

export interface KnowledgeGateMutation {
  snapshot: KnowledgeGateSnapshot;
  rule: KnowledgeGateRule;
  change: KnowledgeGateChange | "unchanged";
}

type Issues = KnowledgeGateIssue[];
type RuleFields = Pick<KnowledgeGateRule, "type" | "content" | "scope" | "paths" | "level" | "assertion">;

const ruleIdPattern = /^rule_[A-Za-z0-9_-]{1,64}$/;
const memoryIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const isoTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const allowedRegexFlags = "imsu";
const maxPathLength = 256;
const maxPatternLength = 500;
const maxReasonLength = 500;
const secretDetector = new SecretDetector();

const snapshotKeys = ["schemaVersion", "rules"];
const ruleKeys = [
  "id", "revision", "status", "sourceMemoryId", "type", "content", "scope", "paths", "level",
  "assertion", "approval", "supersededBy", "history"
];
const assertionKeys = ["kind", "pattern", "flags"];
const approvalKeys = ["approvedAt", "enforcementApprovedAt"];
const revisionKeys = ["revision", "change", "at", "reason"];

export function emptyKnowledgeGateSnapshot(): KnowledgeGateSnapshot {
  return { schemaVersion: KNOWLEDGE_GATE_SCHEMA_VERSION, rules: [] };
}

export function parseKnowledgeGateSnapshot(text: string): KnowledgeGateParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, issues: [{ path: "$", message: "The knowledge gate snapshot is not valid JSON." }] };
  }
  return validateKnowledgeGateSnapshot(value);
}

export function loadKnowledgeGateBaseline(text: string | undefined): KnowledgeGateBaseline {
  if (text === undefined) return { status: "absent" };
  const parsed = parseKnowledgeGateSnapshot(text);
  if (!parsed.ok) return { status: "invalid", issues: parsed.issues };
  return {
    status: "loaded",
    snapshot: parsed.snapshot,
    activeRules: parsed.snapshot.rules.filter((rule) => rule.status === "active")
  };
}

export function validateKnowledgeGateSnapshot(value: unknown): KnowledgeGateParseResult {
  const issues: Issues = [];
  if (!isRecord(value)) return { ok: false, issues: [{ path: "$", message: "The snapshot must be a JSON object." }] };
  checkKeys(issues, value, snapshotKeys, "$");

  const version = value.schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    add(issues, "$.schemaVersion", "schemaVersion must be an integer.");
    return { ok: false, issues };
  }
  if (version > KNOWLEDGE_GATE_SCHEMA_VERSION) {
    add(issues, "$.schemaVersion", `schemaVersion ${version} is newer than supported version ${KNOWLEDGE_GATE_SCHEMA_VERSION}; upgrade OpenMembrane.`);
    return { ok: false, issues };
  }
  if (version !== KNOWLEDGE_GATE_SCHEMA_VERSION) {
    add(issues, "$.schemaVersion", `schemaVersion ${version} is not supported; regenerate the snapshot with OpenMembrane.`);
    return { ok: false, issues };
  }
  if (!Array.isArray(value.rules)) {
    add(issues, "$.rules", "rules must be an array.");
    return { ok: false, issues };
  }
  if (value.rules.length > MAX_KNOWLEDGE_GATE_RULES) {
    add(issues, "$.rules", `A snapshot may contain at most ${MAX_KNOWLEDGE_GATE_RULES} rules.`);
  }

  const rules: KnowledgeGateRule[] = [];
  value.rules.forEach((raw: unknown, index: number) => {
    const rule = validateRule(issues, raw, `$.rules[${index}]`);
    if (rule) rules.push(rule);
  });
  if (issues.length === 0) checkRuleSet(issues, rules);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, snapshot: { schemaVersion: KNOWLEDGE_GATE_SCHEMA_VERSION, rules } };
}

function validateRule(issues: Issues, raw: unknown, path: string): KnowledgeGateRule | undefined {
  if (!isRecord(raw)) {
    add(issues, path, "Each rule must be an object.");
    return undefined;
  }
  const before = issues.length;
  checkKeys(issues, raw, ruleKeys, path);

  const { id, revision, status, sourceMemoryId, type, content, scope, paths, level, assertion, approval, supersededBy, history } = raw;
  if (typeof id !== "string" || !ruleIdPattern.test(id)) add(issues, `${path}.id`, "id must match rule_<letters, digits, _ or -> (at most 64 characters after the prefix).");
  if (!isPositiveInteger(revision)) add(issues, `${path}.revision`, "revision must be a positive integer.");
  if (!includes(knowledgeGateRuleStatuses, status)) add(issues, `${path}.status`, `status must be one of: ${knowledgeGateRuleStatuses.join(", ")}.`);
  if (typeof sourceMemoryId !== "string" || !memoryIdPattern.test(sourceMemoryId)) add(issues, `${path}.sourceMemoryId`, "sourceMemoryId must be a memory ID.");
  if (!includes(knowledgeGateRuleTypes, type)) add(issues, `${path}.type`, `type must be one of: ${knowledgeGateRuleTypes.join(", ")}.`);
  const contentIssue = typeof content === "string" ? contentProblem(content) : "content must be a string.";
  if (contentIssue) add(issues, `${path}.content`, contentIssue);
  if (!includes(memoryScopes, scope)) add(issues, `${path}.scope`, `scope must be one of: ${memoryScopes.join(", ")}.`);
  if (!Array.isArray(paths)) {
    add(issues, `${path}.paths`, "paths must be an array of repository-relative glob patterns.");
  } else {
    paths.forEach((item: unknown, index: number) => {
      const problem = typeof item === "string" ? pathPatternProblem(item) : "Path patterns must be strings.";
      if (problem) add(issues, `${path}.paths[${index}]`, problem);
    });
    if (new Set(paths).size !== paths.length) add(issues, `${path}.paths`, "paths must not contain duplicates.");
  }
  if (!includes(knowledgeGateLevels, level)) add(issues, `${path}.level`, `level must be one of: ${knowledgeGateLevels.join(", ")}.`);
  if (assertion !== undefined) validateAssertion(issues, assertion, `${path}.assertion`);
  validateApproval(issues, approval, `${path}.approval`);
  if (supersededBy !== undefined && (typeof supersededBy !== "string" || !ruleIdPattern.test(supersededBy))) {
    add(issues, `${path}.supersededBy`, "supersededBy must be a rule ID.");
  }
  validateHistory(issues, history, `${path}.history`);
  if (issues.length !== before) return undefined;

  const rule = raw as unknown as KnowledgeGateRule;
  if (rule.level === "enforceable") {
    if (rule.assertion === undefined) add(issues, `${path}.assertion`, "Enforceable rules require a verifiable assertion.");
    if (rule.approval.enforcementApprovedAt === undefined) {
      add(issues, `${path}.approval.enforcementApprovedAt`, "Enforceable rules require an explicit enforcement approval.");
    }
  } else if (rule.approval.enforcementApprovedAt !== undefined) {
    add(issues, `${path}.approval.enforcementApprovedAt`, "Advisory rules must not carry an enforcement approval.");
  }
  if ((rule.status === "superseded") !== (rule.supersededBy !== undefined)) {
    add(issues, `${path}.supersededBy`, "supersededBy is required for superseded rules and forbidden otherwise.");
  }
  const last = rule.history[rule.history.length - 1];
  if (last && last.revision !== rule.revision) {
    add(issues, `${path}.revision`, `revision ${rule.revision} is stale; the latest history entry is revision ${last.revision}.`);
  }
  if (last && statusForChange(last.change) !== rule.status) {
    add(issues, `${path}.status`, `status ${rule.status} does not match the latest history change "${last.change}".`);
  }
  return issues.length === before ? rule : undefined;
}

function validateAssertion(issues: Issues, raw: unknown, path: string): void {
  if (!isRecord(raw)) {
    add(issues, path, "assertion must be an object.");
    return;
  }
  checkKeys(issues, raw, assertionKeys, path);
  if (!includes(knowledgeGateAssertionKinds, raw.kind)) add(issues, `${path}.kind`, `kind must be one of: ${knowledgeGateAssertionKinds.join(", ")}.`);
  const problem = assertionProblem(raw.pattern, raw.flags);
  if (problem) add(issues, `${path}.${problem.field}`, problem.message);
}

function validateApproval(issues: Issues, raw: unknown, path: string): void {
  if (!isRecord(raw)) {
    add(issues, path, "approval must be an object.");
    return;
  }
  checkKeys(issues, raw, approvalKeys, path);
  if (!isTimestamp(raw.approvedAt)) add(issues, `${path}.approvedAt`, "approvedAt must be an ISO-8601 UTC timestamp.");
  if (raw.enforcementApprovedAt !== undefined && !isTimestamp(raw.enforcementApprovedAt)) {
    add(issues, `${path}.enforcementApprovedAt`, "enforcementApprovedAt must be an ISO-8601 UTC timestamp.");
  }
}

function validateHistory(issues: Issues, raw: unknown, path: string): void {
  if (!Array.isArray(raw) || raw.length === 0) {
    add(issues, path, "history must be a non-empty array of revisions.");
    return;
  }
  raw.forEach((item: unknown, index: number) => {
    const itemPath = `${path}[${index}]`;
    if (!isRecord(item)) {
      add(issues, itemPath, "Each history entry must be an object.");
      return;
    }
    checkKeys(issues, item, revisionKeys, itemPath);
    if (item.revision !== index + 1) add(issues, `${itemPath}.revision`, `History revisions must be contiguous; expected ${index + 1}.`);
    if (!includes(knowledgeGateChanges, item.change)) {
      add(issues, `${itemPath}.change`, `change must be one of: ${knowledgeGateChanges.join(", ")}.`);
    } else if ((index === 0) !== (item.change === "created")) {
      add(issues, `${itemPath}.change`, "The first history entry, and only the first, must be \"created\".");
    } else if (index < raw.length - 1 && (item.change === "superseded" || item.change === "revoked")) {
      add(issues, `${itemPath}.change`, "Superseded or revoked rules cannot be revised again; approve a new rule instead.");
    }
    if (!isTimestamp(item.at)) add(issues, `${itemPath}.at`, "at must be an ISO-8601 UTC timestamp.");
    if (item.reason !== undefined) {
      const problem = typeof item.reason === "string" ? reasonProblem(item.reason) : "reason must be a string.";
      if (problem) add(issues, `${itemPath}.reason`, problem);
    } else if (item.change === "revoked") {
      add(issues, `${itemPath}.reason`, "Revocations require a reason.");
    }
  });
}

function checkRuleSet(issues: Issues, rules: readonly KnowledgeGateRule[]): void {
  const byId = new Map<string, KnowledgeGateRule>();
  const activeBySource = new Map<string, string>();
  const activeByContent = new Map<string, string>();
  for (const rule of rules) {
    if (byId.has(rule.id)) add(issues, `$.rules[${rule.id}]`, `Duplicate rule ID ${rule.id}.`);
    byId.set(rule.id, rule);
    if (rule.status !== "active") continue;
    const sourceDuplicate = activeBySource.get(rule.sourceMemoryId);
    if (sourceDuplicate) {
      add(issues, `$.rules[${rule.id}].sourceMemoryId`, `Memory ${rule.sourceMemoryId} is already approved as active rule ${sourceDuplicate}.`);
    }
    activeBySource.set(rule.sourceMemoryId, rule.id);
    const contentKey = normalizeContent(rule.content);
    const contentDuplicate = activeByContent.get(contentKey);
    if (contentDuplicate) add(issues, `$.rules[${rule.id}].content`, `Active rule duplicates the content of active rule ${contentDuplicate}.`);
    activeByContent.set(contentKey, rule.id);
  }
  for (const rule of rules) {
    if (rule.supersededBy === undefined) continue;
    if (rule.supersededBy === rule.id || !byId.has(rule.supersededBy)) {
      add(issues, `$.rules[${rule.id}].supersededBy`, "supersededBy must reference another rule in this snapshot.");
      continue;
    }
    const seen = new Set<string>([rule.id]);
    let next = byId.get(rule.supersededBy);
    while (next?.supersededBy !== undefined) {
      if (seen.has(next.id)) {
        add(issues, `$.rules[${rule.id}].supersededBy`, "Supersession chains must not form a cycle.");
        break;
      }
      seen.add(next.id);
      next = byId.get(next.supersededBy);
    }
  }
}

/**
 * Explicitly approves a saved memory as a gate rule. Every approval fully restates the rule: omitted
 * options fall back to advisory, unscoped, assertion-free defaults rather than inheriting earlier values.
 */
export function approveKnowledgeGateRule(
  snapshot: KnowledgeGateSnapshot | undefined,
  memory: MemoryEntry,
  options: ApproveKnowledgeGateRuleOptions
): KnowledgeGateMutation {
  const current = snapshot ?? emptyKnowledgeGateSnapshot();
  if (memory.status !== "active") {
    reject(`Memory ${memory.id} is superseded. Approve its replacement memory, then run "openmembrane gate supersede" for the old rule.`);
  }
  if ((memory.sensitivity as string) === "secret" || memory.sensitivity === "confidential") {
    reject(`Memory ${memory.id} is ${memory.sensitivity} and cannot be published to the committed knowledge gate.`);
  }
  if (!includes(knowledgeGateRuleTypes, memory.type)) {
    reject(`Memory type ${memory.type} is not a reviewable constraint. Supported types: ${knowledgeGateRuleTypes.join(", ")}.`);
  }
  const contentIssue = contentProblem(memory.content.trim());
  if (contentIssue) reject(`Memory ${memory.id} cannot be published: ${contentIssue}`);

  const level = options.level ?? "advisory";
  const paths = [...new Set(options.paths ?? [])].sort();
  for (const path of paths) {
    const problem = pathPatternProblem(path);
    if (problem) reject(`Invalid path pattern "${path}": ${problem}`);
  }
  const assertion = options.assertion === undefined ? undefined : normalizeAssertion(options.assertion);
  if (assertion) {
    if (!includes(knowledgeGateAssertionKinds, assertion.kind)) reject(`Unsupported assertion kind ${String(assertion.kind)}.`);
    const problem = assertionProblem(assertion.pattern, assertion.flags);
    if (problem) reject(`Invalid assertion ${problem.field}: ${problem.message}`);
  }
  if (level === "enforceable" && !assertion) {
    reject("Enforceable rules require an explicit verifiable assertion (for example --forbidden-regex <pattern>).");
  }

  const fields: RuleFields = {
    type: memory.type as KnowledgeGateRuleType,
    content: memory.content.trim(),
    scope: memory.scope,
    paths,
    level,
    ...(assertion ? { assertion } : {})
  };
  const approval: KnowledgeGateApproval = {
    approvedAt: options.now,
    ...(level === "enforceable" ? { enforcementApprovedAt: options.now } : {})
  };
  const existing = current.rules.find((rule) => rule.status === "active" && rule.sourceMemoryId === memory.id);

  if (!existing) {
    return finalize(current, {
      id: createId("rule"),
      revision: 1,
      status: "active",
      sourceMemoryId: memory.id,
      ...fields,
      approval,
      history: [{ revision: 1, change: "created", at: options.now }]
    }, "created");
  }

  if (sameRuleFields(existing, fields)) return { snapshot: current, rule: existing, change: "unchanged" };
  const revision = existing.revision + 1;
  const { assertion: _previousAssertion, ...base } = existing;
  return finalize(current, {
    ...base,
    ...fields,
    revision,
    approval,
    history: [...existing.history, { revision, change: "updated", at: options.now }]
  }, "updated");
}

export function revokeKnowledgeGateRule(
  snapshot: KnowledgeGateSnapshot | undefined,
  ruleId: string,
  reason: string,
  now: string
): KnowledgeGateMutation {
  const existing = activeRule(snapshot, ruleId);
  const problem = reasonProblem(reason);
  if (problem) reject(`Invalid revocation reason: ${problem}`);
  const revision = existing.revision + 1;
  return finalize(snapshot ?? emptyKnowledgeGateSnapshot(), {
    ...existing,
    status: "revoked",
    revision,
    history: [...existing.history, { revision, change: "revoked", at: now, reason: reason.trim() }]
  }, "revoked");
}

export function supersedeKnowledgeGateRule(
  snapshot: KnowledgeGateSnapshot | undefined,
  ruleId: string,
  replacementRuleId: string,
  now: string,
  reason?: string
): KnowledgeGateMutation {
  if (ruleId === replacementRuleId) reject("A rule cannot supersede itself.");
  const existing = activeRule(snapshot, ruleId);
  activeRule(snapshot, replacementRuleId);
  if (reason !== undefined) {
    const problem = reasonProblem(reason);
    if (problem) reject(`Invalid supersession reason: ${problem}`);
  }
  const revision = existing.revision + 1;
  return finalize(snapshot ?? emptyKnowledgeGateSnapshot(), {
    ...existing,
    status: "superseded",
    supersededBy: replacementRuleId,
    revision,
    history: [...existing.history, {
      revision, change: "superseded", at: now, ...(reason === undefined ? {} : { reason: reason.trim() })
    }]
  }, "superseded");
}

/** Deterministic, reviewable serialization: rules sorted by ID with a fixed key order. */
export function serializeKnowledgeGateSnapshot(snapshot: KnowledgeGateSnapshot): string {
  const rules = [...snapshot.rules]
    .sort((left, right) => compare(left.id, right.id))
    .map((rule) => ({
      id: rule.id,
      revision: rule.revision,
      status: rule.status,
      sourceMemoryId: rule.sourceMemoryId,
      type: rule.type,
      content: rule.content,
      scope: rule.scope,
      paths: rule.paths,
      level: rule.level,
      ...(rule.assertion ? { assertion: normalizeAssertion(rule.assertion) } : {}),
      approval: {
        approvedAt: rule.approval.approvedAt,
        ...(rule.approval.enforcementApprovedAt ? { enforcementApprovedAt: rule.approval.enforcementApprovedAt } : {})
      },
      ...(rule.supersededBy ? { supersededBy: rule.supersededBy } : {}),
      history: rule.history.map((entry) => ({
        revision: entry.revision,
        change: entry.change,
        at: entry.at,
        ...(entry.reason === undefined ? {} : { reason: entry.reason })
      }))
    }));
  return `${JSON.stringify({ schemaVersion: snapshot.schemaVersion, rules }, null, 2)}\n`;
}

export function formatKnowledgeGateIssues(issues: readonly KnowledgeGateIssue[]): string {
  return issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
}

function finalize(snapshot: KnowledgeGateSnapshot, rule: KnowledgeGateRule, change: KnowledgeGateChange): KnowledgeGateMutation {
  const next: KnowledgeGateSnapshot = {
    schemaVersion: KNOWLEDGE_GATE_SCHEMA_VERSION,
    rules: [...snapshot.rules.filter((item) => item.id !== rule.id), rule]
  };
  const validated = validateKnowledgeGateSnapshot(JSON.parse(serializeKnowledgeGateSnapshot(next)));
  if (!validated.ok) {
    const summary = formatKnowledgeGateIssues(validated.issues);
    throw new OpenMembraneError({
      code: "KNOWLEDGE_GATE_INVALID",
      message: `The updated knowledge gate snapshot is invalid: ${summary}`,
      safeMessage: `The knowledge gate update was refused because the result would be invalid: ${summary}`,
      details: { issues: validated.issues }
    });
  }
  const saved = validated.snapshot.rules.find((item) => item.id === rule.id) ?? rule;
  return { snapshot: validated.snapshot, rule: saved, change };
}

function activeRule(snapshot: KnowledgeGateSnapshot | undefined, ruleId: string): KnowledgeGateRule {
  const rule = snapshot?.rules.find((item) => item.id === ruleId);
  if (!rule) {
    const message = `Knowledge gate rule ${ruleId} was not found in ${KNOWLEDGE_GATE_PATH}.`;
    throw new OpenMembraneError({ code: "KNOWLEDGE_GATE_RULE_NOT_FOUND", message, safeMessage: message, details: { ruleId } });
  }
  if (rule.status !== "active") reject(`Knowledge gate rule ${ruleId} is already ${rule.status}; approve a new rule instead.`);
  return rule;
}

function sameRuleFields(rule: KnowledgeGateRule, fields: RuleFields): boolean {
  return rule.type === fields.type
    && rule.content === fields.content
    && rule.scope === fields.scope
    && rule.level === fields.level
    && JSON.stringify([...rule.paths].sort()) === JSON.stringify(fields.paths)
    && JSON.stringify(rule.assertion ? normalizeAssertion(rule.assertion) : null)
      === JSON.stringify(fields.assertion ?? null);
}

function normalizeAssertion(assertion: KnowledgeGateAssertion): KnowledgeGateAssertion {
  const flags = assertion.flags ? [...assertion.flags].sort().join("") : "";
  return { kind: assertion.kind, pattern: assertion.pattern, ...(flags ? { flags } : {}) };
}

function assertionProblem(pattern: unknown, flags: unknown): { field: "pattern" | "flags"; message: string } | undefined {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > maxPatternLength) {
    return { field: "pattern", message: `pattern must be a non-empty string of at most ${maxPatternLength} characters.` };
  }
  if (flags !== undefined
    && (typeof flags !== "string" || [...flags].some((flag) => !allowedRegexFlags.includes(flag)) || new Set(flags).size !== flags.length)) {
    return { field: "flags", message: `flags may only contain unique characters from "${allowedRegexFlags}".` };
  }
  try {
    new RegExp(pattern, typeof flags === "string" ? flags : undefined);
  } catch {
    return { field: "pattern", message: "pattern must be a valid regular expression." };
  }
  if (secretDetector.containsSecretInAnyCase(pattern)) return { field: "pattern", message: "pattern appears to contain a secret or credential." };
  return undefined;
}

function contentProblem(content: string): string | undefined {
  if (content.trim().length === 0) return "content must not be empty.";
  if (content.trim() !== content) return "content must not have leading or trailing whitespace.";
  if (content.length > defaultMemoryPolicy.maxContentLength) return `content must be at most ${defaultMemoryPolicy.maxContentLength} characters.`;
  if (secretDetector.containsSecretInAnyCase(content)) return "content appears to contain a secret or credential.";
  return undefined;
}

function reasonProblem(reason: string): string | undefined {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return "reason must not be empty.";
  if (trimmed.length > maxReasonLength) return `reason must be at most ${maxReasonLength} characters.`;
  if (secretDetector.containsSecretInAnyCase(trimmed)) return "reason appears to contain a secret or credential.";
  return undefined;
}

function pathPatternProblem(path: string): string | undefined {
  if (path.length === 0 || path.length > maxPathLength) return `Path patterns must be 1-${maxPathLength} characters.`;
  if (path.includes("\\")) return "Path patterns must use forward slashes.";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "Path patterns must be repository-relative.";
  if (path.split("/").some((segment) => segment === ".." || segment === "." || segment === "")) {
    return "Path patterns must not contain empty, \".\" or \"..\" segments.";
  }
  return undefined;
}

function statusForChange(change: KnowledgeGateChange): KnowledgeGateRuleStatus {
  return change === "superseded" ? "superseded" : change === "revoked" ? "revoked" : "active";
}

function normalizeContent(content: string): string {
  return content.toLowerCase().replace(/\s+/g, " ").trim();
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function reject(message: string): never {
  throw new OpenMembraneError({ code: "KNOWLEDGE_GATE_REJECTED", message, safeMessage: message });
}

function add(issues: Issues, path: string, message: string): void {
  issues.push({ path, message });
}

function checkKeys(issues: Issues, value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) add(issues, `${path}.${key}`, "Unknown field; the snapshot only allows documented fields.");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && isoTimestampPattern.test(value) && !Number.isNaN(Date.parse(value));
}

function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}
