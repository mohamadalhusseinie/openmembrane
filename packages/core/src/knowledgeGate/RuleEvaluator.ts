import type { ChangedFile } from "./ChangeSet";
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
  | { outcome: "violations"; evidence: RuleEvidence[]; remediation?: string }
  | { outcome: "unable_to_evaluate"; reason: string };

/**
 * Judges one approved rule against the readable changed files the rule applies to. Evaluators are
 * read-only: they receive frozen inputs and must not persist anything.
 */
export interface KnowledgeGateRuleEvaluator {
  readonly id: string;
  /** Only deterministic evaluators can produce error-severity findings for enforceable rules. */
  readonly deterministic: boolean;
  supports(rule: KnowledgeGateRule): boolean;
  evaluate(rule: KnowledgeGateRule, files: readonly ChangedFile[]): RuleEvaluatorOutcome | Promise<RuleEvaluatorOutcome>;
}

/** Schema v1 `forbidden_regex` assertion: a violation is an added line that matches the pattern. */
export const forbiddenRegexEvaluator: KnowledgeGateRuleEvaluator = {
  id: "forbidden_regex",
  deterministic: true,
  supports: (rule) => rule.assertion?.kind === "forbidden_regex",
  evaluate(rule, files) {
    const assertion = rule.assertion;
    if (!assertion) return { outcome: "unable_to_evaluate", reason: "missing_assertion" };
    const regex = new RegExp(assertion.pattern, assertion.flags);
    const evidence: RuleEvidence[] = [];
    let addedLines = 0;
    for (const file of files) {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind !== "added" || line.newLine === undefined) continue;
          addedLines += 1;
          if (regex.test(line.content)) {
            evidence.push({ path: file.path, line: line.newLine, detail: "Added line matches the rule's forbidden pattern." });
          }
        }
      }
    }
    if (addedLines === 0) return { outcome: "not_applicable", reason: "no_added_lines" };
    if (evidence.length === 0) return { outcome: "compliant" };
    return { outcome: "violations", evidence, remediation: "Remove or rewrite the added code that matches the forbidden pattern, or propose a reviewed revision of the rule." };
  }
};

export const defaultKnowledgeGateEvaluators: readonly KnowledgeGateRuleEvaluator[] = [forbiddenRegexEvaluator];
