import { describe, expect, it } from "vitest";
import {
  approveKnowledgeGateRule, evaluateKnowledgeGate, loadKnowledgeGateBaseline, parseUnifiedDiff, serializeKnowledgeGateSnapshot
} from "@openmembrane/core";
import type { ChangedFile, ChangeSet, KnowledgeGateAssertion, KnowledgeGateLevel, KnowledgeGateSnapshot } from "@openmembrane/core";
import { entry } from "./helpers";

const revisions = { baseRevision: "base", headRevision: "head" };
const now = "2026-05-10T00:00:00.000Z";

function snapshot(assertion: KnowledgeGateAssertion | undefined, paths: string[], level: KnowledgeGateLevel = "enforceable"): KnowledgeGateSnapshot {
  const memory = entry({ id: "mem_1", content: "The approved rule." });
  return approveKnowledgeGateRule(undefined, memory, { now, level, paths, ...(assertion ? { assertion } : {}) }).snapshot;
}

async function run(rules: KnowledgeGateSnapshot, changeSet: ChangeSet, limits = {}) {
  const baseline = loadKnowledgeGateBaseline(serializeKnowledgeGateSnapshot(rules));
  const result = await evaluateKnowledgeGate({ baseline, baselineRevision: "base", changeSet, limits });
  const [rule] = result.rules;
  if (!rule) throw new Error("expected one rule result");
  return { result, rule };
}

function fromDiff(lines: string[]): ChangeSet {
  const parsed = parseUnifiedDiff(`${lines.join("\n")}\n`, revisions);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.changeSet;
}

const changes = (...files: ChangedFile[]): ChangeSet => ({ ...revisions, files });

/** A modified file with one hunk of lines prefixed with "+", "-" or " ". */
function edited(path: string, lines: string[], start = 10): ChangedFile {
  let oldLine = start;
  let newLine = start;
  const parsed = lines.map((line) => {
    const content = line.slice(1);
    if (line[0] === "+") return { kind: "added" as const, content, newLine: newLine++ };
    if (line[0] === "-") return { kind: "removed" as const, content, oldLine: oldLine++ };
    return { kind: "context" as const, content, oldLine: oldLine++, newLine: newLine++ };
  });
  return {
    path, status: "modified",
    hunks: [{ oldStart: start, oldLines: oldLine - start, newStart: start, newLines: newLine - start, lines: parsed }]
  };
}

function created(path: string, lines: string[]): ChangedFile {
  return {
    path, status: "added",
    hunks: [{
      oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length,
      lines: lines.map((content, index) => ({ kind: "added", content, newLine: index + 1 }))
    }]
  };
}

function deleted(path: string): ChangedFile {
  return {
    path, status: "deleted",
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: [{ kind: "removed", content: "old", oldLine: 1 }] }]
  };
}

const change = (path: string): ChangedFile => edited(path, ["-old value", "+new value"]);
const moved = (previousPath: string, path: string): ChangedFile => ({ path, previousPath, status: "renamed", hunks: [], noTextChanges: true });
const omitted = (path: string): ChangedFile => ({ path, status: "modified", hunks: [] });

describe("companion_change evaluator", () => {
  const rules = snapshot({ kind: "companion_change", companionPaths: ["docs/**", "src/**/*.test.ts"] }, ["src/**"]);

  it("reports each uncovered file of a real diff with rule revision and remediation", async () => {
    const { result, rule } = await run(rules, fromDiff([
      "diff --git a/src/api.ts b/src/api.ts", "index 1111111..2222222 100644", "--- a/src/api.ts", "+++ b/src/api.ts",
      "@@ -1 +1 @@", "-export const v = 1;", "+export const v = 2; // updated docs/api.md",
      "diff --git a/src/old.ts b/src/old.ts", "deleted file mode 100644", "index 1111111..0000000", "--- a/src/old.ts", "+++ /dev/null",
      "@@ -1 +0,0 @@", "-export {};"
    ]));
    expect(result).toMatchObject({ state: "findings", enforcement: "failed" });
    expect(rule.outcome).toBe("violations");
    expect(result.findings.map((finding) => finding.location)).toEqual([{ kind: "file", path: "src/api.ts" }, { kind: "file", path: "src/old.ts" }]);
    expect(result.findings[0]).toMatchObject({
      ruleId: rules.rules[0]?.id, ruleRevision: 1, sourceMemoryId: "mem_1", severity: "error", evaluator: "companion_change"
    });
    expect(result.findings[0]?.remediation).toContain("docs/**, src/**/*.test.ts");
  });

  it.each<[string, ChangedFile[], string, string | undefined]>([
    ["companion updated", [change("src/a.ts"), change("docs/a.md")], "compliant", undefined],
    ["companion inside the rule's own paths", [change("src/a.ts"), created("src/a.test.ts", ["test();"])], "compliant", undefined],
    ["generated companion", [change("src/a.ts"), { ...change("docs/api.md"), generated: true }], "compliant", undefined],
    ["binary companion", [change("src/a.ts"), { path: "docs/a.png", status: "modified", binary: true, hunks: [] }], "compliant", undefined],
    ["only companions changed", [change("src/a.test.ts")], "skipped", "no_triggering_changes"],
    ["nothing in scope changed", [change("lib/a.ts")], "skipped", undefined],
    ["pure rename within scope", [moved("src/a.ts", "src/b.ts")], "skipped", "no_triggering_changes"],
    ["file moved out of scope", [moved("src/a.ts", "lib/a.ts")], "violations", undefined],
    ["file moved into scope", [moved("lib/a.ts", "src/a.ts")], "violations", undefined],
    ["companion only deleted", [change("src/a.ts"), deleted("docs/a.md")], "violations", undefined],
    ["companion only renamed", [change("src/a.ts"), moved("docs/a.md", "docs/b.md")], "violations", undefined],
    ["companion only changed mode", [change("src/a.ts"), { ...omitted("docs/a.md"), noTextChanges: true }], "violations", undefined],
    ["binary trigger", [{ path: "src/a.wasm", status: "modified", binary: true, hunks: [] }], "violations", undefined],
    ["companion patch omitted", [change("src/a.ts"), omitted("docs/a.md")], "unable_to_evaluate", "ambiguous_companion_change"],
    ["empty companion added", [change("src/a.ts"), { path: "docs/a.md", status: "added", hunks: [], noTextChanges: true }], "unable_to_evaluate", "ambiguous_companion_change"],
    ["unchanged file moved to a companion path", [change("src/a.ts"), moved("notes/a.md", "docs/a.md")], "unable_to_evaluate", "ambiguous_companion_change"],
    ["trigger patch omitted", [omitted("src/a.ts")], "unable_to_evaluate", "ambiguous_triggering_change"]
  ])("judges: %s", async (_name, files, outcome, reason) => {
    const { result, rule } = await run(rules, changes(...files));
    expect(rule.outcome).toBe(outcome);
    if (reason) expect(rule.reason).toBe(reason);
    expect(result.enforcement).toBe(outcome === "violations" ? "failed" : outcome === "unable_to_evaluate" ? outcome : "passed");
  });

  it("names the files it could not judge and still judges oversized changes", async () => {
    const ambiguous = await run(rules, changes(change("src/a.ts"), omitted("docs/a.md")));
    expect(ambiguous.rule.unevaluatedPaths).toEqual(["docs/a.md"]);
    const oversized = await run(rules, changes(change("src/a.ts")), { maxChangedLinesPerFile: 1 });
    expect(oversized.rule.outcome).toBe("violations");
  });
});

describe("forbidden_import evaluator", () => {
  const rules = snapshot({ kind: "forbidden_import", modules: ["lodash", "@acme/*-internal", "./packages/storage"] }, ["apps/**"]);
  const file = "apps/cli/src/main.ts";

  it("links a finding to the added line, rule revision and matched pattern", async () => {
    const { result } = await run(rules, fromDiff([
      `diff --git a/${file} b/${file}`, "index 1111111..2222222 100644", `--- a/${file}`, `+++ b/${file}`,
      "@@ -20,2 +20,5 @@", " const a = 1;", "+import {", "+  debounce", "+} from \"lodash/debounce\";", " const b = 2;"
    ]));
    expect(result).toMatchObject({ state: "findings", enforcement: "failed" });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      ruleRevision: 1, severity: "error", evaluator: "forbidden_import", location: { kind: "line", path: file, line: 23 },
      evidence: "Added import matches the forbidden module pattern \"lodash\"."
    });
  });

  it.each<[string, string[]]>([
    ["default import", ["import _ from 'lodash';"]],
    ["side-effect import", ["import \"lodash\""]],
    ["type-only import", ["import type { Dictionary } from \"lodash\";"]],
    ["namespace import with comments", ["import /* a */ * as _ from /* b */ \"lodash\"; // c"]],
    ["re-export", ["export { debounce as wait } from \"lodash\";"]],
    ["star re-export", ["export * as _ from \"lodash\";"]],
    ["require", ["const _ = require(\"lodash\");"]],
    ["optional require", ["const _ = require?.(\"lodash\");"]],
    ["import-equals", ["import _ = require(\"lodash\");"]],
    ["dynamic import", ["const _ = await import(`lodash`);"]],
    ["dynamic import in a template substitution", ["const s = `${await import(\"lodash\")}`;"]],
    ["wildcard package", ["import x from \"@acme/core-internal/sub\";"]],
    ["import with a query", ["import x from \"lodash/x.js?raw\";"]],
    ["relative import into a forbidden directory", ["import x from \"../../../packages/storage/src/index.js\";"]],
    ["require after dividing a postfix increment", ["const n = a++ / b; const x = require(\"lodash/fp\");"]],
    ["require after dividing a non-null value", ["const n = a! / b; const x = require(\"lodash/fp\");"]],
    ["require after dividing a call", ["const n = f(a) / b; const x = require(\"lodash/fp\");"]],
    ["require after dividing a keyword-named property", ["const n = a.default / b; const x = require(\"lodash/fp\");"]],
    ["import after misleading literals", ["const url = \"http://x\"; const re = /[\"'`/]/;", "import _ from \"lodash\";"]]
  ])("reports an added %s", async (_name, lines) => {
    const { result, rule } = await run(rules, changes(created(file, lines)));
    expect(rule.outcome).toBe("violations");
    expect(result.findings[0]?.location).toEqual({ kind: "line", path: file, line: lines.length });
  });

  it.each<[string, string[]]>([
    ["line comment", ["// import _ from \"lodash\";"]],
    ["block comment", ["/*", "import _ from \"lodash\";", "*/"]],
    ["string", ["const s = 'import _ from \"lodash\"';", "const t = \"require('lodash')\";"]],
    ["template", ["const s = `", "import _ from \"lodash\";", "`;"]],
    ["regex after a condition", ["if (ok) /require(\"lodash\")/.test(s);", "while (f(a)) !/require(\"lodash\")/.test(s);"]],
    ["similar module name", ["import x from \"lodash-es\";", "import y from \"./lodash\";", "import z from \"@acme/internal\";"]],
    ["sibling of a forbidden directory", ["import x from \"../../../packages/storage-utils\";"]],
    ["method named require or import", ["loader.require(\"lodash\"); loader.import(\"lodash\");"]],
    ["declaration named require", ["class A {", "  require(id: string) { return id; }", "}"]],
    ["plain string value", ["const name = \"lodash\";"]],
    ["use of import.meta", ["const url = import.meta.url;"]]
  ])("does not mistake a %s for a forbidden import", async (_name, lines) => {
    expect((await run(rules, changes(created(file, lines)))).rule.outcome).toBe("compliant");
  });

  it("ignores existing and removed imports, deletions and files outside the rule's paths", async () => {
    const context = await run(rules, changes(edited(file, [" import _ from \"lodash\";", "+const a = 1;"])));
    expect(context.rule.outcome).toBe("compliant");
    for (const changed of [edited(file, ["-import _ from \"lodash\";", " const a = 1;"]), deleted(file), moved("apps/a.ts", "apps/b.ts")]) {
      expect((await run(rules, changes(changed))).rule).toMatchObject({ outcome: "skipped", reason: "no_added_lines" });
    }
    const outside = await run(rules, changes(created("lib/a.ts", ["import _ from \"lodash\";"])));
    expect(outside.rule.applicability).toEqual({ status: "skipped", reason: "no_matching_files" });
  });

  it.each<[string, ChangedFile, string]>([
    ["computed module name", created(file, ["await import(name);"]), "ambiguous_import"],
    ["computed module name in an optional require", created(file, ["require?.(name);"]), "ambiguous_import"],
    ["interpolated module name", created(file, ["require(`lodash/${name}`);"]), "ambiguous_import"],
    ["escaped module name", created(file, ["import _ from \"lod\\u0061sh\";"]), "ambiguous_import"],
    ["hunk that may start inside a comment", edited(file, ["+import _ from \"lodash\";", " */", " const a = 1;"]), "ambiguous_import"],
    ["hunk that may start inside a template", edited(file, ["+import _ from \"lodash\";", " `;", " const a = 1;"]), "ambiguous_import"],
    ["slash after a closing brace", created(file, ["if (ok) {} /require(\"lodash\")/.test(s);"]), "ambiguous_import"],
    ["slash after a parenthesis opened outside the hunk", edited(file, [" a", "+) /require(\"lodash\")/.test(s);"]), "ambiguous_import"],
    ["module name without its statement", edited(file, ["+  \"lodash\"", " );"]), "ambiguous_import"],
    ["file in an unsupported language", created("apps/tool.py", ["import lodash"]), "unsupported_file_type"],
    ["omitted patch", omitted(file), "unreadable_files"],
    ["file moved into scope", moved("lib/main.ts", "apps/main.ts"), "unreadable_files"]
  ])("never passes a %s", async (_name, changed, reason) => {
    const { result, rule } = await run(rules, changes(changed));
    expect(rule).toMatchObject({ outcome: "unable_to_evaluate", reason, unevaluatedPaths: [changed.path] });
    expect(result).toMatchObject({ findings: [], enforcement: "unable_to_evaluate" });
  });

  it("reports proven imports together with the files it could not judge", async () => {
    const { result, rule } = await run(rules, changes(created(file, ["import _ from \"lodash\";"]), created("apps/tool.py", ["x"])));
    expect(rule).toMatchObject({ outcome: "violations", unevaluatedPaths: ["apps/tool.py"] });
    expect(result.findings).toHaveLength(1);
  });

  it("judges the tail of an import whose beginning is outside the hunk", async () => {
    const { result } = await run(rules, changes(edited(file, ["   debounce,", "-} from \"lodash-es\";", "+} from \"lodash\";"])));
    expect(result.findings[0]?.location).toEqual({ kind: "line", path: file, line: 11 });
  });

  it.each(["\"", "`${", "import {", "/*", "require(", "import a,", "'\\", "export {", "export { a "])("scans repeated %j without stalling", async (unit) => {
    const lines = Array.from({ length: 4000 }, () => unit.repeat(Math.floor(200 / unit.length)));
    const started = Date.now();
    await run(rules, changes(created(file, lines)));
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe("knowledge rule assertions", () => {
  it("keeps rules without an assertion, and advisory violations, out of enforcement", async () => {
    const untyped = await run(snapshot(undefined, [], "advisory"), changes(change("src/a.ts")));
    expect(untyped.rule).toMatchObject({ outcome: "unable_to_evaluate", reason: "no_evaluator" });
    expect(untyped.result).toMatchObject({ state: "unable_to_evaluate", enforcement: "passed" });
    const advisory = await run(
      snapshot({ kind: "companion_change", companionPaths: ["docs/**"] }, ["src/**"], "advisory"), changes(change("src/a.ts"))
    );
    expect(advisory.result).toMatchObject({ state: "findings", enforcement: "passed", findings: [{ severity: "warning" }] });
  });

  const valid = snapshot({ kind: "forbidden_import", modules: ["lodash"] }, ["src/**"]);
  it.each<[string, Record<string, unknown>, string[], RegExp]>([
    ["an unknown kind", { kind: "natural_language", text: "be nice" }, ["src/**"], /kind must be one of/],
    ["fields of another kind", { kind: "forbidden_import", modules: ["a"], pattern: "x" }, ["src/**"], /Unknown field for a forbidden_import/],
    ["an empty list", { kind: "companion_change", companionPaths: [] }, ["src/**"], /array of 1-50/],
    ["duplicate entries", { kind: "forbidden_import", modules: ["a", "a"] }, ["src/**"], /duplicates/],
    ["an escaping companion path", { kind: "companion_change", companionPaths: ["../docs/**"] }, ["src/**"], /segment/],
    ["a parent-relative module", { kind: "forbidden_import", modules: ["../storage"] }, ["src/**"], /package name or a \.\/ path/],
    ["a module path with an extension", { kind: "forbidden_import", modules: ["./src/a.ts"] }, ["src/**"], /omit the JavaScript/],
    ["a credential", { kind: "forbidden_import", modules: ["ghp_123456789012345678901234567890123456"] }, ["src/**"], /secret/],
    ["no paths", { kind: "forbidden_import", modules: ["a"] }, [], /require paths/],
    ["a companion equal to a rule path", { kind: "companion_change", companionPaths: ["src/**"] }, ["src/**"], /must differ/]
  ])("rejects an assertion with %s", (_name, assertion, paths, message) => {
    const loaded = loadKnowledgeGateBaseline(JSON.stringify({ ...valid, rules: [{ ...valid.rules[0], assertion, paths }] }));
    expect(loaded.status === "invalid" ? loaded.issues.map((issue) => issue.message).join("\n") : loaded.status).toMatch(message);
  });

  it("applies the same validation when approving and stores lists sorted and unique", () => {
    expect(() => snapshot({ kind: "forbidden_import", modules: ["../storage"] }, ["src/**"])).toThrow();
    expect(() => snapshot({ kind: "forbidden_import", modules: ["a"] }, [])).toThrow();
    expect(snapshot({ kind: "forbidden_import", modules: ["b", "a", "b"] }, ["src/**"]).rules[0]?.assertion)
      .toEqual({ kind: "forbidden_import", modules: ["a", "b"] });
  });
});
