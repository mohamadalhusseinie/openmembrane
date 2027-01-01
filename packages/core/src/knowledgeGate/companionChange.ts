import type { ChangedFile } from "./ChangeSet";
import { matchesPathPattern } from "./pathPattern";
import type { KnowledgeGateRuleEvaluator } from "./RuleEvaluator";

type Verdict = "yes" | "no" | "ambiguous";

const maxListedPaths = 3;
const maxListedLength = 240;

/** Schema v1 `companion_change` assertion: changing the rule's paths requires changing a companion path. */
export const companionChangeEvaluator: KnowledgeGateRuleEvaluator = {
  id: "companion_change",
  deterministic: true,
  basis: "paths",
  supports: (rule) => rule.assertion?.kind === "companion_change",
  evaluate(rule, files, changedFiles) {
    const assertion = rule.assertion;
    if (assertion?.kind !== "companion_change" || rule.paths.length === 0) return { outcome: "unable_to_evaluate", reason: "missing_assertion" };
    const matches = (path: string, patterns: readonly string[]) => patterns.some((pattern) => matchesPathPattern(path, pattern));
    const isCompanion = (path: string) => matches(path, assertion.companionPaths);
    const isTrigger = (path: string) => matches(path, rule.paths) && !isCompanion(path);

    const triggers: string[] = [];
    const ambiguousTriggers: string[] = [];
    for (const file of files) {
      const verdict = triggerVerdict(file, isTrigger);
      if (verdict === "yes") triggers.push(file.path);
      else if (verdict === "ambiguous") ambiguousTriggers.push(file.path);
    }
    if (triggers.length === 0 && ambiguousTriggers.length === 0) return { outcome: "not_applicable", reason: "no_triggering_changes" };

    const ambiguousCompanions: string[] = [];
    for (const file of changedFiles) {
      const verdict = companionVerdict(file, isCompanion);
      if (verdict === "yes") return { outcome: "compliant" };
      if (verdict === "ambiguous") ambiguousCompanions.push(file.path);
    }
    if (ambiguousCompanions.length > 0) {
      return { outcome: "unable_to_evaluate", reason: "ambiguous_companion_change", unevaluatedPaths: ambiguousCompanions };
    }
    if (triggers.length === 0) {
      return { outcome: "unable_to_evaluate", reason: "ambiguous_triggering_change", unevaluatedPaths: ambiguousTriggers };
    }
    return {
      outcome: "violations",
      evidence: triggers.map((path) => ({ path, detail: "This file changed, but no companion path required by the rule changed with it." })),
      remediation: `Update a companion file in the same change (${listPaths(assertion.companionPaths)}), or propose a reviewed revision of the rule.`,
      ...(ambiguousTriggers.length > 0 ? { unevaluatedPaths: ambiguousTriggers } : {})
    };
  }
};

function triggerVerdict(file: ChangedFile, inScope: (path: string) => boolean): Verdict {
  const head = inScope(file.path);
  const base = file.previousPath !== undefined && inScope(file.previousPath);
  switch (file.status) {
    case "added":
    case "deleted":
    case "copied":
      return head ? "yes" : "no";
    case "renamed":
      return head !== base ? "yes" : head ? contentVerdict(file) : "no";
    case "modified":
      return head ? contentVerdict(file) : "no";
  }
}

function companionVerdict(file: ChangedFile, isCompanion: (path: string) => boolean): Verdict {
  if (file.status === "deleted" || !isCompanion(file.path)) return "no";
  const verdict = contentVerdict(file);
  // An empty new file, or unchanged content arriving at a companion path, does not show an update.
  const arrived = file.status === "added" || file.status === "copied"
    || (file.previousPath !== undefined && !isCompanion(file.previousPath));
  return verdict === "no" && arrived ? "ambiguous" : verdict;
}

/** An omitted patch (no hunks and no assertion that the text is unchanged) cannot be judged. */
function contentVerdict(file: ChangedFile): Verdict {
  if (file.noTextChanges === true) return "no";
  return file.hunks.length > 0 || file.binary === true ? "yes" : "ambiguous";
}

function listPaths(paths: readonly string[]): string {
  const listed: string[] = [];
  let length = 0;
  for (const path of paths.slice(0, maxListedPaths)) {
    length += path.length;
    if (listed.length > 0 && length > maxListedLength) break;
    listed.push(path);
  }
  const more = paths.length - listed.length;
  return listed.join(", ") + (more > 0 ? ` and ${more} more` : "");
}
