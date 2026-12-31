import { type ImportReference, scanHunkImports } from "./importScanner";
import { matchesPathPattern } from "./pathPattern";
import type { KnowledgeGateRuleEvaluator, RuleEvidence } from "./RuleEvaluator";

const supportedFilePattern = /\.[cm]?[jt]sx?$/i;
const moduleExtensionPattern = /(?:\.d)?\.[cm]?[jt]sx?$/i;

/** Schema v1 `forbidden_import` assertion: added JavaScript or TypeScript code must not import the listed modules. */
export const forbiddenImportEvaluator: KnowledgeGateRuleEvaluator = {
  id: "forbidden_import",
  deterministic: true,
  supports: (rule) => rule.assertion?.kind === "forbidden_import",
  evaluate(rule, files) {
    const assertion = rule.assertion;
    if (assertion?.kind !== "forbidden_import") return { outcome: "unable_to_evaluate", reason: "missing_assertion" };
    const changed = files.filter((file) => file.hunks.some((hunk) => hunk.lines.some((line) => line.kind === "added")));
    if (changed.length === 0) return { outcome: "not_applicable", reason: "no_added_lines" };

    const evidence = new Map<string, RuleEvidence>();
    const unsupported: string[] = [];
    const ambiguous = new Set<string>();
    for (const file of changed) {
      if (!supportedFilePattern.test(file.path)) {
        unsupported.push(file.path);
        continue;
      }
      for (const hunk of file.hunks) {
        for (const reference of scanHunkImports(hunk)) {
          const pattern = matchedPattern(reference, file.path, assertion.modules);
          if (reference.specifier === undefined || (pattern !== undefined && !reference.certain)) {
            ambiguous.add(file.path);
          } else if (pattern !== undefined) {
            evidence.set([file.path, reference.line, pattern].join("\u0000"), {
              path: file.path,
              line: reference.line,
              detail: `Added import matches the forbidden module pattern "${pattern}".`
            });
          }
        }
      }
    }
    const unevaluatedPaths = [...unsupported, ...ambiguous];
    if (evidence.size > 0) {
      return {
        outcome: "violations",
        evidence: [...evidence.values()],
        remediation: "Remove the import and use the alternative described by the rule, or propose a reviewed revision of the rule.",
        ...(unevaluatedPaths.length > 0 ? { unevaluatedPaths } : {})
      };
    }
    if (ambiguous.size > 0) return { outcome: "unable_to_evaluate", reason: "ambiguous_import", unevaluatedPaths };
    if (unsupported.length > 0) return { outcome: "unable_to_evaluate", reason: "unsupported_file_type", unevaluatedPaths };
    return { outcome: "compliant" };
  }
};

function matchedPattern(reference: ImportReference, importer: string, patterns: readonly string[]): string | undefined {
  if (reference.specifier === undefined) return undefined;
  const specifier = reference.specifier.replace(/\?.*$/s, "");
  if (!/^\.\.?(?:\/|$)/.test(specifier)) {
    return patterns.find((pattern) => !pattern.startsWith("./") && covers(pattern, specifier));
  }
  const resolved = resolveFromFile(importer, specifier);
  if (resolved === undefined) return undefined;
  const candidates = [resolved, resolved.replace(moduleExtensionPattern, "")];
  return patterns.find((pattern) => pattern.startsWith("./") && candidates.some((candidate) => covers(pattern.slice(2), candidate)));
}

/** A module pattern covers the module itself and everything below it. */
function covers(pattern: string, specifier: string): boolean {
  return matchesPathPattern(specifier, pattern) || matchesPathPattern(specifier, `${pattern}/**`);
}

/** Repository path of a relative specifier, or undefined when it leaves the repository. */
function resolveFromFile(importer: string, specifier: string): string | undefined {
  const segments = importer.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.pop() === undefined) return undefined;
  }
  return segments.join("/");
}
