import type { KnowledgeGateRule } from "./KnowledgeGate";

export const advisoryConfidences = ["low", "medium", "high"] as const;
export type AdvisoryConfidence = (typeof advisoryConfidences)[number];

export interface AdvisoryCitation {
  path: string;
  side: "added" | "removed";
  /** Line number in the head file for added lines and in the base file for removed lines. */
  line: number;
}

export interface ParsedAdvisorySuggestion {
  citation: AdvisoryCitation;
  rationale: string;
  confidence: AdvisoryConfidence;
}

const maxResponseLength = 64_000;
const maxSuggestions = 20;
const maxRationaleLength = 400;

/** Strictly validates a model response; any deviation from the schema rejects the whole response. */
export function parseAdvisoryReview(raw: unknown, rule: KnowledgeGateRule): ParsedAdvisorySuggestion[] | undefined {
  if (typeof raw !== "string" || raw.length > maxResponseLength) return undefined;
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*)\n```$/.exec(trimmed);
  let value: unknown;
  try {
    value = JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    return undefined;
  }
  if (!hasExactKeys(value, ["ruleId", "ruleRevision", "suggestions"])) return undefined;
  if (value.ruleId !== rule.id || value.ruleRevision !== rule.revision) return undefined;
  if (!Array.isArray(value.suggestions) || value.suggestions.length > maxSuggestions) return undefined;
  const suggestions: ParsedAdvisorySuggestion[] = [];
  for (const item of value.suggestions as unknown[]) {
    if (!hasExactKeys(item, ["path", "side", "line", "rationale", "confidence"])) return undefined;
    const { path, side, line, rationale } = item;
    const confidence = advisoryConfidences.find((level) => level === item.confidence);
    if (typeof path !== "string" || (side !== "added" && side !== "removed") || !Number.isSafeInteger(line)) return undefined;
    if (typeof rationale !== "string" || rationale.trim().length === 0 || rationale.length > maxRationaleLength || !confidence) return undefined;
    suggestions.push({ citation: { path, side, line: line as number }, rationale: rationale.replace(/\s+/g, " ").trim(), confidence });
  }
  return suggestions;
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
