import { SecretDetector } from "../filtering/SecretDetector";
import { pathPatternProblem } from "./pathPattern";

export const knowledgeGateAssertionKinds = ["forbidden_regex", "companion_change", "forbidden_import"] as const;
export type KnowledgeGateAssertionKind = (typeof knowledgeGateAssertionKinds)[number];

/** A violation is an added line that matches the pattern. */
export interface ForbiddenRegexAssertion {
  kind: "forbidden_regex";
  pattern: string;
  flags?: string;
}

/** A violation is a change inside the rule's `paths` without a content change in any companion path. */
export interface CompanionChangeAssertion {
  kind: "companion_change";
  companionPaths: string[];
}

/** A violation is an added JavaScript or TypeScript import of a listed module. */
export interface ForbiddenImportAssertion {
  kind: "forbidden_import";
  modules: string[];
}

export type KnowledgeGateAssertion = ForbiddenRegexAssertion | CompanionChangeAssertion | ForbiddenImportAssertion;

export interface AssertionProblem {
  /** Field path relative to the assertion, for example `modules[0]`. */
  field: string;
  message: string;
}

export const maxAssertionListEntries = 50;
const allowedRegexFlags = "imsu";
const maxPatternLength = 500;
const maxModuleLength = 256;
const secretDetector = new SecretDetector();

const assertionKeys: Record<KnowledgeGateAssertionKind, readonly string[]> = {
  forbidden_regex: ["kind", "pattern", "flags"],
  companion_change: ["kind", "companionPaths"],
  forbidden_import: ["kind", "modules"]
};

/** Validates one untrusted assertion object without looking at the rule that carries it. */
export function assertionProblems(assertion: Readonly<Record<string, unknown>>): AssertionProblem[] {
  const kind = knowledgeGateAssertionKinds.find((item) => item === assertion.kind);
  if (!kind) return [{ field: "kind", message: `kind must be one of: ${knowledgeGateAssertionKinds.join(", ")}.` }];
  const unknownFields = Object.keys(assertion)
    .filter((key) => !assertionKeys[kind].includes(key))
    .map((field) => ({ field, message: `Unknown field for a ${kind} assertion.` }));
  switch (kind) {
    case "forbidden_regex":
      return [...unknownFields, ...regexProblems(assertion.pattern, assertion.flags)];
    case "companion_change":
      return [...unknownFields, ...listProblems("companionPaths", assertion.companionPaths, pathPatternProblem)];
    case "forbidden_import":
      return [...unknownFields, ...listProblems("modules", assertion.modules, modulePatternProblem)];
  }
}

/** Checks a valid assertion against the `paths` of the rule that carries it. */
export function assertionPathsProblem(assertion: KnowledgeGateAssertion, paths: readonly string[]): string | undefined {
  if (assertion.kind === "forbidden_regex") return undefined;
  if (paths.length === 0) {
    return assertion.kind === "companion_change"
      ? "companion_change assertions require paths naming the files that need a companion change."
      : "forbidden_import assertions require paths naming the JavaScript or TypeScript files to check.";
  }
  if (assertion.kind === "companion_change" && assertion.companionPaths.some((path) => paths.includes(path))) {
    return "companionPaths must differ from the rule's paths.";
  }
  return undefined;
}

/** Canonical field order and list order, so equivalent assertions serialize identically. */
export function normalizeAssertion(assertion: KnowledgeGateAssertion): KnowledgeGateAssertion {
  switch (assertion.kind) {
    case "forbidden_regex": {
      const flags = assertion.flags ? [...assertion.flags].sort().join("") : "";
      return { kind: assertion.kind, pattern: assertion.pattern, ...(flags ? { flags } : {}) };
    }
    case "companion_change":
      return { kind: assertion.kind, companionPaths: [...new Set(assertion.companionPaths)].sort() };
    case "forbidden_import":
      return { kind: assertion.kind, modules: [...new Set(assertion.modules)].sort() };
    default:
      return assertion;
  }
}

function regexProblems(pattern: unknown, flags: unknown): AssertionProblem[] {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > maxPatternLength) {
    return [{ field: "pattern", message: `pattern must be a non-empty string of at most ${maxPatternLength} characters.` }];
  }
  if (flags !== undefined
    && (typeof flags !== "string" || [...flags].some((flag) => !allowedRegexFlags.includes(flag)) || new Set(flags).size !== flags.length)) {
    return [{ field: "flags", message: `flags may only contain unique characters from "${allowedRegexFlags}".` }];
  }
  try {
    new RegExp(pattern, typeof flags === "string" ? flags : undefined);
  } catch {
    return [{ field: "pattern", message: "pattern must be a valid regular expression." }];
  }
  if (secretDetector.containsSecretInAnyCase(pattern)) return [{ field: "pattern", message: "pattern appears to contain a secret or credential." }];
  return [];
}

function listProblems(field: string, value: unknown, problemOf: (item: string) => string | undefined): AssertionProblem[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxAssertionListEntries) {
    return [{ field, message: `${field} must be an array of 1-${maxAssertionListEntries} patterns.` }];
  }
  const problems: AssertionProblem[] = [];
  value.forEach((item: unknown, index: number) => {
    const problem = typeof item !== "string"
      ? "Patterns must be strings."
      : problemOf(item) ?? (secretDetector.containsSecretInAnyCase(item) ? "The pattern appears to contain a secret or credential." : undefined);
    if (problem) problems.push({ field: `${field}[${index}]`, message: problem });
  });
  if (new Set(value).size !== value.length) problems.push({ field, message: `${field} must not contain duplicates.` });
  return problems;
}

function modulePatternProblem(pattern: string): string | undefined {
  if (pattern.length === 0 || pattern.length > maxModuleLength) return `Module patterns must be 1-${maxModuleLength} characters.`;
  if (/[\\\s]/.test(pattern)) return "Module patterns must not contain backslashes or whitespace.";
  const local = pattern.startsWith("./");
  if ((local ? pattern.slice(2) : pattern).split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "Module patterns must be a package name or a ./ path from the repository root, without empty, \".\" or \"..\" segments.";
  }
  if (local && (/\.[cm]?[jt]sx?$/i.test(pattern) || pattern.endsWith("/index"))) {
    return "Repository module patterns must omit the JavaScript or TypeScript extension and a trailing /index.";
  }
  return undefined;
}
