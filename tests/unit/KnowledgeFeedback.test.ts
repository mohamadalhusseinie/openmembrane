import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateKnowledgeGate, knowledgeExceptionState, loadKnowledgeGateBaseline, parseKnowledgeFeedback, parseUnifiedDiff, recordKnowledgeFeedback,
  MAX_KNOWLEDGE_FEEDBACK_BYTES, proposeRuleCorrection, serializeKnowledgeFeedback, summarizeKnowledgeFeedback, withdrawKnowledgeFeedback,
} from "@openmembrane/core";
import type { KnowledgeFeedback, KnowledgeGateBaseline, KnowledgeGateEvaluation, RecordKnowledgeFeedbackOptions } from "@openmembrane/core";

const fixtures = join(__dirname, "fixtures", "knowledge-gate");
const baseline = loadKnowledgeGateBaseline(readFileSync(join(fixtures, "evaluation.json"), "utf8"));
if (baseline.status !== "loaded") throw new Error("The fixture snapshot must load.");
const { snapshot, activeRules } = baseline;
const now = "2026-05-10T12:00:00.000Z";

const exception: RecordKnowledgeFeedbackOptions = {
  now, kind: "exception", ruleId: "rule_console", ruleRevision: 2, reason: "Migration in progress.", paths: ["src/util/**"], expiresOn: "2026-06-01",
};
const verdict: RecordKnowledgeFeedbackOptions = {
  now, kind: "false_positive", ruleId: "rule_console", ruleRevision: 2, reason: "Only a comment.", findingId: "finding_0123456789abcdef", headRevision: "a".repeat(40),
};
const record = (options: RecordKnowledgeFeedbackOptions, feedback?: KnowledgeFeedback) => recordKnowledgeFeedback(feedback, snapshot, options);

function evaluate(diff: string, options?: RecordKnowledgeFeedbackOptions, baseline: KnowledgeGateBaseline = { status: "loaded", snapshot, activeRules }): Promise<KnowledgeGateEvaluation> {
  const parsed = parseUnifiedDiff(diff, { baseRevision: "base", headRevision: "head" });
  if (!parsed.ok) throw new Error("The diff must parse.");
  return evaluateKnowledgeGate({
    baseline, baselineRevision: "base", changeSet: parsed.changeSet, exceptions: options ? [record(options).entry] : [],
  });
}

const added = (path: string, line: string) => `diff --git a/${path} b/${path}
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/${path}
@@ -0,0 +1 @@
+${line}
`;
const binary = (path: string) => `diff --git a/${path} b/${path}
new file mode 100644
index 0000000..1111111
Binary files /dev/null and b/${path} differ
`;

describe("knowledge feedback file", () => {
  it.each<[string, Partial<RecordKnowledgeFeedbackOptions>, RegExp]>([
    ["no reason", { reason: " " }, /reason/i],
    ["a secret in the reason", { reason: "password=hunter2hunter2" }, /secret|credential/i],
    ["a second line in the reason", { reason: "one\ntwo" }, /single line/],
    ["a line separator in the reason", { reason: "one\u2028two" }, /single line/],
    ["a bidirectional override in the reason", { reason: "one\u202etwo" }, /single line/],
    ["no paths", { paths: undefined }, /path patterns/],
    ["a pattern for the whole repository", { paths: ["**"] }, /literal/],
    ["no expiry date", { expiresOn: undefined }, /expiry date/],
    ["an impossible day", { expiresOn: "2026-06-31" }, /expiry date/],
    ["a day in the past", { expiresOn: "2026-05-09" }, /before/],
    ["more than 180 days", { expiresOn: "2026-11-07" }, /180/],
    ["an outdated revision", { ruleRevision: 1 }, /current revision/],
    ["a superseded rule", { ruleId: "rule_old" }, /superseded/],
  ])("refuses an exception with %s", (_name, change, message) => {
    expect(() => record({ ...exception, ...change })).toThrow(message);
  });

  it("accepts an exception of exactly 180 days", () => {
    expect(record({ ...exception, expiresOn: "2026-11-06" }).entry.expiresOn).toBe("2026-11-06");
  });

  it("refuses a verdict without a finding, for an unknown revision, or against an earlier verdict", () => {
    expect(() => record({ ...verdict, findingId: undefined })).toThrow(/finding ID/);
    expect(() => record({ ...verdict, headRevision: undefined })).toThrow(/head revision/);
    expect(() => record({ ...verdict, headRevision: "main" })).toThrow(/full head revision/);
    expect(() => record({ ...verdict, ruleRevision: 3 })).toThrow(/no revision 3/);
    const first = record(verdict);
    const opposite = { ...verdict, kind: "confirmed_violation" } as const;
    expect(() => record(opposite, first.feedback)).toThrow(/withdraw/);
    expect(record({ ...opposite, headRevision: "b".repeat(40) }, first.feedback).feedback.entries).toHaveLength(2);
    const withdrawn = withdrawKnowledgeFeedback(first.feedback, first.entry.id, "It was real.", now);
    expect(record(opposite, withdrawn.feedback).feedback.entries).toHaveLength(2);
    expect(() => withdrawKnowledgeFeedback(withdrawn.feedback, first.entry.id, "Again.", now)).toThrow(/already withdrawn/);
  });

  it("rejects a file with unknown fields, duplicate IDs or a newer schema", () => {
    const { feedback } = record(exception);
    const [entry] = feedback.entries;
    for (const file of [
      { ...feedback, schemaVersion: 2 }, { ...feedback, note: "x" }, { ...feedback, entries: [entry, entry] },
      { ...feedback, entries: [{ ...entry, excerpt: "source" }] },
    ]) expect(parseKnowledgeFeedback(JSON.stringify(file)).ok).toBe(false);
  });

  it("does not repeat the name of an unknown field", () => {
    const result = parseKnowledgeFeedback(JSON.stringify({ ...record(exception).feedback, "const secret = 1": true }));
    expect(result).toMatchObject({ ok: false, issues: [{ path: "$", message: expect.stringMatching(/^Unknown field/) }] });
    expect(JSON.stringify(result)).not.toContain("const secret");
  });

  it("neither writes nor reads a file beyond the size limit", () => {
    const { feedback, entry } = record({ ...verdict, reason: "\u20ac".repeat(500) });
    const size = Buffer.byteLength(JSON.stringify(entry, null, 2));
    const entries = Array.from({ length: Math.ceil(MAX_KNOWLEDGE_FEEDBACK_BYTES / size) }, (_, index) => ({ ...entry, id: `feedback_${index}` }));
    expect(parseKnowledgeFeedback(serializeKnowledgeFeedback({ ...feedback, entries }))).toMatchObject({ ok: false, issues: [{ message: expect.stringMatching(/exceeds 4 MiB/) }] });
    expect(() => record(exception, { ...feedback, entries })).toThrow(/exceeds 4 MiB/);
  });

  it("keeps the level of an enforceable rule in the suggested correction", () => {
    const { entry } = record(verdict);
    const rule = snapshot.rules.find((item) => item.id === "rule_console" && item.status === "active")!;
    expect(proposeRuleCorrection(entry, rule)[0]).toContain(`gate approve ${rule.sourceMemoryId} --enforceable --preview`);
    expect(proposeRuleCorrection(entry, { ...rule, level: "advisory" }).join()).not.toContain("--enforceable");
  });

  it("counts a finding once if parallel branches judged it, and not at all while they disagree", () => {
    const first = record(verdict);
    const merged = (options: RecordKnowledgeFeedbackOptions): KnowledgeFeedback =>
      ({ ...first.feedback, entries: [first.entry, { ...record(options).entry, id: "feedback_parallel" }] });
    expect(summarizeKnowledgeFeedback(merged(verdict), snapshot.rules, "2026-05-11")).toMatchObject({ falsePositives: 1, conflictingVerdicts: [], withdrawn: 0 });
    const entries = ["2026-05-01", "2026-05-27"].map((day) => ({ ...first.entry, recordedAt: `${day}T00:00:00.000Z` }));
    for (const ids of [["feedback_a", "feedback_b"], ["feedback_b", "feedback_a"]]) {
      const feedback = { ...first.feedback, entries: entries.map((entry, index) => ({ ...entry, id: ids[index]! })).sort((a, b) => a.id.localeCompare(b.id)) };
      expect(summarizeKnowledgeFeedback(feedback, snapshot.rules, "2026-05-30")).toMatchObject({ falsePositives: 1, rules: [{ lastFalsePositiveOn: "2026-05-27" }] });
    }
    const contradictory = merged({ ...verdict, kind: "confirmed_violation" });
    const summary = summarizeKnowledgeFeedback(contradictory, snapshot.rules, "2026-05-11");
    expect(summary).toMatchObject({ confirmedViolations: 0, falsePositives: 0, conflictingVerdicts: [{ feedbackId: first.entry.id }, { feedbackId: "feedback_parallel" }] });
    const settled = withdrawKnowledgeFeedback(contradictory, first.entry.id, "It was real.", now);
    expect(summarizeKnowledgeFeedback(settled.feedback, snapshot.rules, "2026-05-11")).toMatchObject({ confirmedViolations: 1, conflictingVerdicts: [], withdrawn: 1 });
  });

  it("summarizes verdicts, exception states and open proposals", () => {
    const first = record(verdict);
    const second = record({ ...verdict, kind: "confirmed_violation", findingId: "finding_fedcba9876543210" }, first.feedback);
    const third = record(exception, second.feedback);
    const on = (day: string, rules = snapshot.rules) => summarizeKnowledgeFeedback(third.feedback, rules, day);
    expect(on("2026-06-01")).toMatchObject({
      confirmedViolations: 1, falsePositives: 1, falsePositiveRate: 0.5, exceptions: { active: 1, expired: 0 },
      openProposals: [{ feedbackId: first.entry.id }], rules: [{ ruleId: "rule_console", currentRevision: 2, activeExceptions: 1, lastFalsePositiveOn: "2026-05-10" }],
      activeExceptions: [{
        feedbackId: third.entry.id, ruleId: "rule_console", paths: ["src/util/**"], recordedAt: now, expiresOn: "2026-06-01", reason: "Migration in progress.",
      }],
    });
    expect(on("2026-06-02")).toMatchObject({ exceptions: { active: 0, expired: 1 }, activeExceptions: [] });
    const revised = snapshot.rules.map((rule) => ({ ...rule, revision: rule.revision + 1 }));
    expect(on("2026-06-01", revised)).toMatchObject({ exceptions: { rule_changed: 1 }, openProposals: [], rules: [] });
  });
});

describe("evaluation with approved exceptions", () => {
  const violation = added("src/util/debug.ts", "console.log(1);");

  it("covers a violation, a compliant change and an irrelevant one", async () => {
    expect(await evaluate(violation)).toMatchObject({ enforcement: "failed", findings: [{ ruleId: "rule_console", ruleRevision: 2 }] });
    expect(await evaluate(added("src/util/debug.ts", "log(1);"))).toMatchObject({ enforcement: "passed", state: "passed", findings: [] });
    const irrelevant = await evaluate(added("docs/a.md", "console.log(1);"));
    expect(irrelevant).toMatchObject({ enforcement: "passed", findings: [] });
    expect(irrelevant.rules.every((rule) => rule.outcome === "skipped")).toBe(true);
  });

  it("keeps an intentionally waived violation visible, without publishing its reason", async () => {
    const evaluation = await evaluate(violation, exception);
    expect(JSON.stringify(evaluation)).not.toContain("Migration in progress.");
    expect(evaluation).toMatchObject({
      enforcement: "passed", state: "findings",
      findings: [{ severity: "error", waiver: { expiresOn: "2026-06-01" } }],
    });
  });

  it("waives a rename only if the exception covers both paths", async () => {
    const rules = activeRules.filter((rule) => rule.id === "rule_console").map((rule) => ({
      ...rule, paths: ["src/api/**"], assertion: { kind: "companion_change" as const, companionPaths: ["docs/**"] },
    }));
    const renamed = "diff --git a/src/api/a.ts b/src/util/a.ts\nsimilarity index 100%\nrename from src/api/a.ts\nrename to src/util/a.ts\n";
    const waived = async (paths: string[]) => evaluate(renamed, { ...exception, paths }, { status: "loaded", snapshot: { ...snapshot, rules }, activeRules: rules });
    expect(await waived(["src/util/**"])).toMatchObject({ enforcement: "failed", findings: [{ location: { kind: "file", path: "src/util/a.ts" } }] });
    expect((await waived(["src/api/**"])).enforcement).toBe("failed");
    expect((await waived(["src/util/**", "src/api/**"])).enforcement).toBe("passed");
  });

  it("still fails for another file, another rule and a revised rule", async () => {
    expect((await evaluate(violation + added("src/b.ts", "console.log(2);"), exception)).enforcement).toBe("failed");
    expect((await evaluate(violation, { ...exception, ruleId: "rule_select_star", ruleRevision: 1 })).enforcement).toBe("failed");
    const stale = { ...record(exception).entry, ruleRevision: 1 };
    expect(knowledgeExceptionState(stale, snapshot.rules, "2026-05-11")).toBe("rule_changed");
    const parsed = parseUnifiedDiff(violation, { baseRevision: "base", headRevision: "head" });
    if (!parsed.ok) throw new Error("The diff must parse.");
    expect((await evaluateKnowledgeGate({ baseline, baselineRevision: "base", changeSet: parsed.changeSet, exceptions: [stale] })).enforcement).toBe("failed");
  });

  it("does not turn an unavailable analysis into a pass", async () => {
    expect((await evaluate(binary("src/util/blob.ts"), exception)).enforcement).toBe("unable_to_evaluate");
    expect((await evaluate(violation + binary("src/util/blob.ts"), exception)).enforcement).toBe("unable_to_evaluate");
  });
});
