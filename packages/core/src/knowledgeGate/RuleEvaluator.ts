import { Script } from "node:vm";
import type { ChangedFile } from "./ChangeSet";
import { companionChangeEvaluator } from "./companionChange";
import { forbiddenImportEvaluator } from "./forbiddenImport";
import type { KnowledgeGateRule } from "./KnowledgeGate";

/** Evidence an evaluator reports for a violation; `line` must be an added line in the head file. */
export interface RuleEvidence {
  path?: string;
  line?: number;
  /** Short, source-free explanation of what was observed. */
  detail: string;
}

export type RuleEvaluatorOutcome =
  | { outcome: "not_applicable"; reason: string }
  | { outcome: "compliant" }
  | { outcome: "violations"; evidence: RuleEvidence[]; remediation?: string; unevaluatedPaths?: string[] }
  | { outcome: "unable_to_evaluate"; reason: string; unevaluatedPaths?: string[] };

/**
 * Judges one approved rule against the changed files the rule applies to. Evaluators are read-only:
 * they receive frozen inputs and must not persist anything.
 */
export interface KnowledgeGateRuleEvaluator {
  readonly id: string;
  /** Only deterministic evaluators can produce error-severity findings for enforceable rules. */
  readonly deterministic: boolean;
  /**
   * What the verdict depends on. `content` (default) evaluators receive only readable files, and the
   * rule cannot pass while an applicable file is unreadable. `paths` evaluators also receive binary,
   * oversized, and omitted files, and must report ambiguity themselves.
   */
  readonly basis?: "content" | "paths";
  supports(rule: KnowledgeGateRule): boolean;
  /** `changedFiles` is every changed file for `paths` evaluators and equals `files` otherwise. */
  evaluate(
    rule: KnowledgeGateRule,
    files: readonly ChangedFile[],
    changedFiles: readonly ChangedFile[]
  ): RuleEvaluatorOutcome | Promise<RuleEvaluatorOutcome>;
}

/** Schema v1 `forbidden_regex` assertion: a violation is an added line that matches the pattern. */
export const forbiddenRegexEvaluator: KnowledgeGateRuleEvaluator = {
  id: "forbidden_regex",
  deterministic: true,
  supports: (rule) => rule.assertion?.kind === "forbidden_regex",
  evaluate(rule, files) {
    const assertion = rule.assertion;
    if (assertion?.kind !== "forbidden_regex") return { outcome: "unable_to_evaluate", reason: "missing_assertion" };
    const added: { path: string; line: number; content: string }[] = [];
    for (const file of files) {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind === "added" && line.newLine !== undefined) added.push({ path: file.path, line: line.newLine, content: line.content });
        }
      }
    }
    if (added.length === 0) return { outcome: "not_applicable", reason: "no_added_lines" };
    const matches = matchLines(assertion.pattern, assertion.flags, added.map((item) => item.content));
    if (matches === "timeout") return { outcome: "unable_to_evaluate", reason: "evaluation_timeout" };
    const evidence: RuleEvidence[] = matches.map((index) => {
      const item = added[index];
      return { ...(item ? { path: item.path, line: item.line } : {}), detail: "Added line matches the rule's forbidden pattern." };
    });
    if (evidence.length === 0) return { outcome: "compliant" };
    return { outcome: "violations", evidence, remediation: "Remove or rewrite the added code that matches the forbidden pattern, or propose a reviewed revision of the rule." };
  }
};

/** Time budget for one rule's pattern across all added lines; guards against catastrophic backtracking. */
export const forbiddenRegexTimeoutMs = 1000;

const matchScript = new Script(
  "(() => { const regex = new RegExp(pattern, flags); const out = []; "
  + "for (let i = 0; i < lines.length; i += 1) { regex.lastIndex = 0; if (regex.test(lines[i])) out.push(i); } "
  + "return out; })()"
);

/** Runs the match in a separate context so V8 can interrupt it when the time budget is exceeded. */
function matchLines(pattern: string, flags: string | undefined, lines: readonly string[]): number[] | "timeout" {
  try {
    const result: unknown = matchScript.runInNewContext({ pattern, flags: flags ?? "", lines: [...lines] }, { timeout: forbiddenRegexTimeoutMs });
    return Array.isArray(result) ? result.filter((index): index is number => typeof index === "number") : [];
  } catch (error) {
    if (isRecord(error) && error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return "timeout";
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export const defaultKnowledgeGateEvaluators: readonly KnowledgeGateRuleEvaluator[] = [
  forbiddenRegexEvaluator, companionChangeEvaluator, forbiddenImportEvaluator
];
