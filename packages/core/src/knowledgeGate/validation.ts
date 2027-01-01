import { OpenMembraneError } from "../errors/OpenMembraneError";
import { SecretDetector } from "../filtering/SecretDetector";
import type { KnowledgeGateIssue } from "./KnowledgeGate";

/** Shared by the committed knowledge-gate files; not part of the package's public API. */
export type Issues = KnowledgeGateIssue[];

export const ruleIdPattern = /^rule_[A-Za-z0-9_-]{1,64}$/;
const isoTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const maxReasonLength = 500;
const secretDetector = new SecretDetector();

export function reasonProblem(reason: string): string | undefined {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return "reason must not be empty.";
  if (trimmed.length > maxReasonLength) return `reason must be at most ${maxReasonLength} characters.`;
  if (secretDetector.containsSecretInAnyCase(trimmed)) return "reason appears to contain a secret or credential.";
  return undefined;
}

export function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function reject(message: string): never {
  throw new OpenMembraneError({ code: "KNOWLEDGE_GATE_REJECTED", message, safeMessage: message });
}

export function add(issues: Issues, path: string, message: string): void {
  issues.push({ path, message });
}

export function checkKeys(issues: Issues, value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) add(issues, `${path}.${key}`, "Unknown field; the snapshot only allows documented fields.");
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && isoTimestampPattern.test(value) && !Number.isNaN(Date.parse(value));
}

export function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}
