import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateKnowledgeGate, loadKnowledgeGateBaseline, matchesPathPattern, parseUnifiedDiff
} from "@openmembrane/core";
import type { ChangeSet, KnowledgeGateBaseline, KnowledgeGateRuleEvaluator } from "@openmembrane/core";

const fixtures = join(__dirname, "fixtures", "knowledge-gate");
const snapshotText = readFileSync(join(fixtures, "evaluation.json"), "utf8");
const revisions = { baseRevision: "base123", headRevision: "head456" };

function baseline(): KnowledgeGateBaseline {
  return loadKnowledgeGateBaseline(snapshotText);
}

function diffFixture(name: string): ChangeSet {
  const parsed = parseUnifiedDiff(readFileSync(join(fixtures, "diffs", `${name}.diff`), "utf8"), revisions);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.changeSet;
}

function evaluate(changeSet: unknown, extra: Partial<Parameters<typeof evaluateKnowledgeGate>[0]> = {}) {
  return evaluateKnowledgeGate({ baseline: baseline(), baselineRevision: "base123", changeSet, ...extra });
}

function ruleResult(result: Awaited<ReturnType<typeof evaluate>>, ruleId: string) {
  return result.rules.find((rule) => rule.ruleId === ruleId);
}

function textFile(path: string, added: string[]): ChangeSet["files"][number] {
  return {
    path,
    status: "added",
    hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: added.length, lines: added.map((content, index) => ({ kind: "added", content, newLine: index + 1 })) }]
  };
}

describe("knowledge gate evaluation fixtures", () => {
  it("passes a compliant diff and reports skipped rules as skipped, not compliant", async () => {
    const result = await evaluate(diffFixture("compliant"));
    expect(result).toMatchObject({ state: "passed", baselineRevision: "base123", ...revisions, findings: [] });
    expect(ruleResult(result, "rule_console")).toMatchObject({ ruleRevision: 2, outcome: "compliant", applicability: { status: "applicable", paths: ["src/util/log.ts"] } });
    expect(ruleResult(result, "rule_select_star")).toMatchObject({ outcome: "skipped", applicability: { status: "skipped", reason: "no_matching_files" } });
    expect(result.rules.map((rule) => rule.ruleId)).not.toContain("rule_old");
  });

  it("reports violations with rule revision, exact changed line, severity, rationale and remediation", async () => {
    const result = await evaluate(diffFixture("violating"));
    expect(result.state).toBe("findings");
    expect(result.findings).toHaveLength(2);
    const consoleLog = result.findings.find((finding) => finding.ruleId === "rule_console");
    const sql = result.findings.find((finding) => finding.ruleId === "rule_select_star");
    expect(consoleLog).toMatchObject({
      ruleId: "rule_console", ruleRevision: 2, sourceMemoryId: "mem_console", level: "enforceable", severity: "error",
      evaluator: "forbidden_regex", location: { kind: "line", path: "src/util/debug.ts", line: 12 },
      rationale: "Do not call console.log in production code."
    });
    expect(consoleLog?.id).toMatch(/^finding_[0-9a-f]{16}$/);
    expect(consoleLog?.remediation).toMatch(/forbidden pattern/);
    expect(sql).toMatchObject({ ruleId: "rule_select_star", severity: "warning", location: { kind: "line", path: "db/report.sql", line: 2 } });
    expect(JSON.stringify(result.findings)).not.toContain("SELECT * FROM orders");
    expect((await evaluate(diffFixture("violating"))).findings.map((finding) => finding.id)).toEqual(result.findings.map((finding) => finding.id));
  });

  it("reports relevant rules it cannot assess instead of passing an ambiguous diff", async () => {
    const result = await evaluate(diffFixture("ambiguous"));
    expect(result).toMatchObject({ state: "unable_to_evaluate", findings: [] });
    expect(result.reason).toBeUndefined();
    expect(ruleResult(result, "rule_console")).toMatchObject({ outcome: "unable_to_evaluate", reason: "unreadable_files", unevaluatedPaths: ["src/assets/logo.png"] });
    expect(ruleResult(result, "rule_standalone")).toMatchObject({ outcome: "unable_to_evaluate", reason: "no_evaluator" });
    expect(result.files).toContainEqual({ path: "src/assets/logo.png", status: "added", coverage: "binary" });
  });

  it("skips rules for irrelevant docs, pure renames and deletions without fabricating line numbers", async () => {
    const result = await evaluate(diffFixture("irrelevant"));
    expect(result).toMatchObject({ state: "passed", findings: [] });
    expect(ruleResult(result, "rule_console")).toMatchObject({
      outcome: "skipped", reason: "no_added_lines", applicability: { status: "applicable", paths: ["lib/legacy.ts", "src/debug.ts"] }
    });
    expect(result.files).toEqual([
      { path: "docs/guide.md", status: "modified", coverage: "text" },
      { path: "lib/legacy.ts", previousPath: "src/legacy.ts", status: "renamed", coverage: "no_text_changes" },
      { path: "src/debug.ts", status: "deleted", coverage: "text" }
    ]);
  });
});

describe("knowledge gate evaluation boundaries", () => {
  it("distinguishes absent, invalid baselines and unsupported input from a pass", async () => {
    const changeSet = diffFixture("compliant");
    expect(await evaluateKnowledgeGate({ baseline: { status: "absent" }, baselineRevision: "b", changeSet })).toMatchObject({ state: "unable_to_evaluate", reason: "baseline_absent" });
    expect(await evaluateKnowledgeGate({ baseline: loadKnowledgeGateBaseline("{"), baselineRevision: "b", changeSet })).toMatchObject({ state: "unable_to_evaluate", reason: "baseline_invalid" });
    const broken = { ...revisions, files: [{ path: "src/a.ts", status: "added", hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: "added", content: "x", newLine: 7 }] }] }] };
    const result = await evaluate(broken);
    expect(result).toMatchObject({ state: "unable_to_evaluate", reason: "unsupported_input" });
    expect(result.issues?.[0]?.path).toBe("$.files[0].hunks[0].lines[0].newLine");
    expect(await evaluate({ ...revisions, files: [{ path: "../etc/passwd", status: "modified", hunks: [] }] })).toMatchObject({ reason: "unsupported_input" });
  });

  it("bounds oversized, generated and too-large change sets", async () => {
    const oversized = await evaluate({ ...revisions, files: [textFile("src/big.ts", ["const a = 1;", "const b = 2;"])] }, { limits: { maxChangedLinesPerFile: 1 } });
    expect(oversized.files[0]?.coverage).toBe("oversized");
    expect(ruleResult(oversized, "rule_console")).toMatchObject({ outcome: "unable_to_evaluate", reason: "unreadable_files" });

    const generated = await evaluate({ ...revisions, files: [{ ...textFile("src/gen.ts", ["console.log(1);"]), generated: true }] });
    expect(generated).toMatchObject({ state: "passed", findings: [] });
    expect(ruleResult(generated, "rule_console")).toMatchObject({ outcome: "skipped", applicability: { reason: "generated_files_only" } });

    const many = await evaluate({ ...revisions, files: [textFile("a.ts", ["x"]), textFile("b.ts", ["y"])] }, { limits: { maxFiles: 1 } });
    expect(many).toMatchObject({ state: "unable_to_evaluate", reason: "too_many_files" });
  });

  it("downgrades untrusted evaluator coordinates and reports evaluator failures", async () => {
    const rogue: KnowledgeGateRuleEvaluator = {
      id: "rogue", deterministic: false,
      supports: (rule) => rule.id === "rule_standalone",
      evaluate: () => ({ outcome: "violations", evidence: [{ path: "src/app/x.ts", line: 99, detail: "Uses NgModule." }, { detail: "Overall concern." }] })
    };
    const failing: KnowledgeGateRuleEvaluator = { id: "failing", deterministic: true, supports: (rule) => rule.id === "rule_console", evaluate: () => { throw new Error("boom"); } };
    const result = await evaluate({ ...revisions, files: [textFile("src/app/x.ts", ["@NgModule({})"])] }, { evaluators: [rogue, failing] });
    expect(result.state).toBe("findings");
    expect(result.findings.map((finding) => [finding.location, finding.severity])).toEqual([
      [{ kind: "file", path: "src/app/x.ts" }, "warning"],
      [{ kind: "change_set" }, "warning"]
    ]);
    expect(ruleResult(result, "rule_console")).toMatchObject({ outcome: "unable_to_evaluate", reason: "evaluator_error" });
  });

  it("excludes rules outside the requested scopes", async () => {
    const result = await evaluate(diffFixture("violating"), { scopes: ["database"] });
    expect(ruleResult(result, "rule_console")).toMatchObject({ outcome: "skipped", applicability: { reason: "scope_excluded" } });
    expect(result.findings.map((finding) => finding.ruleId)).toEqual(["rule_select_star"]);
  });

  it("never mutates the baseline or change set", async () => {
    const loaded = baseline();
    const changeSet = diffFixture("violating");
    const before = JSON.stringify([loaded, changeSet]);
    await evaluateKnowledgeGate({ baseline: loaded, baselineRevision: "base123", changeSet });
    expect(JSON.stringify([loaded, changeSet])).toBe(before);
  });

  it("isolates approved rules from evaluators that try to mutate them", async () => {
    const loaded = baseline();
    const before = JSON.stringify(loaded);
    const mutating: KnowledgeGateRuleEvaluator = {
      id: "mutating", deterministic: true,
      supports: () => true,
      evaluate: (rule) => {
        try { (rule as { revision: number }).revision = 99; } catch { /* frozen */ }
        return { outcome: "compliant" };
      }
    };
    const result = await evaluateKnowledgeGate({ baseline: loaded, baselineRevision: "base123", changeSet: diffFixture("compliant"), evaluators: [mutating] });
    expect(JSON.stringify(loaded)).toBe(before);
    expect(ruleResult(result, "rule_console")?.ruleRevision).toBe(2);
  });

  it("refuses a baseline loaded from a different revision than the change base", async () => {
    const result = await evaluateKnowledgeGate({ baseline: baseline(), baselineRevision: "other", changeSet: diffFixture("violating") });
    expect(result).toMatchObject({ state: "unable_to_evaluate", reason: "baseline_revision_mismatch", findings: [], rules: [] });
  });

  it("reports omitted patches and files moved into rule paths as unassessed", async () => {
    const omitted = await evaluate({ ...revisions, files: [{ path: "src/a.ts", status: "modified", hunks: [] }] });
    expect(omitted.files[0]?.coverage).toBe("unavailable");
    expect(ruleResult(omitted, "rule_console")).toMatchObject({ outcome: "unable_to_evaluate", unevaluatedPaths: ["src/a.ts"] });

    const modeOnly = await evaluate({ ...revisions, files: [{ path: "src/a.ts", status: "modified", noTextChanges: true, hunks: [] }] });
    expect(modeOnly).toMatchObject({ state: "passed" });

    const moved = await evaluate({ ...revisions, files: [{ path: "src/util/a.ts", previousPath: "tools/a.ts", status: "renamed", noTextChanges: true, hunks: [] }] });
    expect(moved.state).toBe("unable_to_evaluate");
    expect(ruleResult(moved, "rule_console")).toMatchObject({ outcome: "unable_to_evaluate", reason: "unreadable_files", unevaluatedPaths: ["src/util/a.ts"] });
  });
});

describe("unified diff parsing", () => {
  it("parses quoted paths, mode-only changes and missing trailing newlines", () => {
    const text = [
      "diff --git \"a/src/caf\\303\\251 x.ts\" \"b/src/caf\\303\\251 x.ts\"",
      "index 1..2 100644",
      "--- \"a/src/caf\\303\\251 x.ts\"",
      "+++ \"b/src/caf\\303\\251 x.ts\"",
      "@@ -1 +1 @@",
      "-a",
      "\\ No newline at end of file",
      "+b",
      "\\ No newline at end of file",
      "diff --git a/run.sh b/run.sh",
      "old mode 100644",
      "new mode 100755",
      ""
    ].join("\n");
    const parsed = parseUnifiedDiff(text, revisions);
    expect(parsed.ok && parsed.changeSet.files).toEqual([
      { path: "src/café x.ts", status: "modified", binary: false, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: "removed", content: "a", oldLine: 1 }, { kind: "added", content: "b", newLine: 1 }] }] },
      { path: "run.sh", status: "modified", binary: false, noTextChanges: true, hunks: [] }
    ]);
  });

  it("asserts no text changes only when git proves the content is unchanged", () => {
    const parse = (lines: string[]) => {
      const parsed = parseUnifiedDiff(lines.join("\n"), revisions);
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
      return parsed.changeSet.files[0];
    };
    expect(parse(["diff --git a/src/a.ts b/src/a.ts", "index 1111111..2222222 100644"])).not.toHaveProperty("noTextChanges");
    expect(parse(["diff --git a/src/a.ts b/src/a.ts", "new file mode 100644", "index 0000000..e69de29"])).toMatchObject({ noTextChanges: true });
    expect(parse(["diff --git a/src/a.ts b/src/a.ts", "new file mode 100644", "index 0000000..1234567"])).not.toHaveProperty("noTextChanges");
  });

  it("rejects hunk coordinates that cannot address real lines", () => {
    expect(parseUnifiedDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +0 @@\n+a\n", revisions).ok).toBe(false);
    expect(parseUnifiedDiff("diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+a\n", revisions).ok).toBe(true);
  });

  it("rejects non-git diffs and truncated hunks instead of guessing", () => {
    expect(parseUnifiedDiff("--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b\n", revisions).ok).toBe(false);
    expect(parseUnifiedDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n", revisions).ok).toBe(false);
    expect(parseUnifiedDiff("", revisions)).toEqual({ ok: true, changeSet: { ...revisions, files: [] } });
  });

  it("matches anchored snapshot globs", () => {
    expect(matchesPathPattern("src/a/b.ts", "src/**")).toBe(true);
    expect(matchesPathPattern("src/b.ts", "src/**/*.ts")).toBe(true);
    expect(matchesPathPattern("lib/src/b.ts", "src/**")).toBe(false);
    expect(matchesPathPattern("src/a/b.ts", "src/*.ts")).toBe(false);
  });
});
