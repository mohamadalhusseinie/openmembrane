import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  approveKnowledgeGateRule, loadKnowledgeGateBaseline, OpenMembraneError, parseKnowledgeGateSnapshot,
  revokeKnowledgeGateRule, serializeKnowledgeGateSnapshot, supersedeKnowledgeGateRule,
} from "@openmembrane/core";
import type { KnowledgeGateSnapshot } from "@openmembrane/core";
import { entry } from "./helpers";

const fixtureText = readFileSync(join(__dirname, "fixtures", "knowledge-gate", "valid.json"), "utf8");
const now = "2026-05-10T00:00:00.000Z";

type Json = Record<string, any>;
function mutated(change: (snapshot: Json) => void): string {
  const snapshot = JSON.parse(fixtureText) as Json;
  change(snapshot);
  return JSON.stringify(snapshot);
}

function expectRejected(action: () => unknown, code: string, message: RegExp): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(OpenMembraneError);
    expect((error as OpenMembraneError).code).toBe(code);
    expect((error as OpenMembraneError).safeMessage).toMatch(message);
    return;
  }
  throw new Error("Expected the action to be rejected.");
}

function loaded(text: string): KnowledgeGateSnapshot {
  const parsed = parseKnowledgeGateSnapshot(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.snapshot;
}

describe("knowledge gate snapshot", () => {
  it("loads a valid snapshot and counts only active rules", () => {
    const baseline = loadKnowledgeGateBaseline(fixtureText);
    expect(baseline.status).toBe("loaded");
    if (baseline.status !== "loaded") return;
    expect(baseline.activeRules.map((rule) => rule.id)).toEqual(["rule_advisory", "rule_enforced"]);
  });

  it.each(["${POSTGRES_PASSWORD}", "${POSTGRES_PASSWORD:-}", "$POSTGRES_PASSWORD"])("loads a rule that refers to the variable %s", (reference) => {
    const text = mutated((s) => { s.rules[0].content = `In Docker Compose, set POSTGRES_PASSWORD: ${reference}.`; });
    expect(loadKnowledgeGateBaseline(text).status).toBe("loaded");
  });

  it("distinguishes an absent snapshot from an invalid one", () => {
    expect(loadKnowledgeGateBaseline(undefined)).toEqual({ status: "absent" });
    expect(loadKnowledgeGateBaseline("{not json")).toMatchObject({ status: "invalid" });
  });

  it.each([
    ["unknown top-level field", (s: Json) => { s.generatedBy = "x"; }, /Unknown field/],
    ["provenance field on a rule", (s: Json) => { s.rules[0].sessionId = "session-1"; }, /Unknown field/],
    ["newer schema version", (s: Json) => { s.schemaVersion = 2; }, /upgrade OpenMembrane/],
    ["older schema version", (s: Json) => { s.schemaVersion = 0; }, /not supported/],
    ["stale revision", (s: Json) => { s.rules[0].revision = 1; }, /stale/],
    ["status that disagrees with history", (s: Json) => { s.rules[3].status = "active"; }, /does not match/],
    ["revision gap", (s: Json) => { s.rules[0].history[1].revision = 3; s.rules[0].revision = 3; }, /contiguous/],
    ["revision after revocation", (s: Json) => {
      s.rules[3].history.push({ revision: 3, change: "updated", at: now });
      s.rules[3].revision = 3;
      s.rules[3].status = "active";
    }, /cannot be revised again/],
    ["revocation without reason", (s: Json) => { delete s.rules[3].history[1].reason; }, /require a reason/],
    ["enforceable rule without assertion", (s: Json) => { delete s.rules[1].assertion; }, /verifiable assertion/],
    ["enforceable rule without enforcement approval", (s: Json) => { delete s.rules[1].approval.enforcementApprovedAt; }, /explicit enforcement approval/],
    ["advisory rule with enforcement approval", (s: Json) => { s.rules[0].approval.enforcementApprovedAt = now; }, /must not carry/],
    ["invalid regex", (s: Json) => { s.rules[1].assertion.pattern = "("; }, /pattern/],
    ["unsupported regex flag", (s: Json) => { s.rules[1].assertion.flags = "g"; }, /flags/],
    ["dangling supersession", (s: Json) => { s.rules[2].supersededBy = "rule_missing"; }, /another rule/],
    ["supersession cycle", (s: Json) => {
      s.rules[0].status = "superseded";
      s.rules[0].supersededBy = "rule_old";
      s.rules[0].history.push({ revision: 3, change: "superseded", at: now });
      s.rules[0].revision = 3;
    }, /cycle/],
    ["duplicate rule ID", (s: Json) => { s.rules[3].id = "rule_old"; }, /Duplicate rule ID/],
    ["duplicate active source memory", (s: Json) => { s.rules[1].sourceMemoryId = "mem_1"; }, /already approved/],
    ["duplicate active content", (s: Json) => { s.rules[1].content = "prefer   STANDALONE components."; }, /duplicates the content/],
    ["absolute path pattern", (s: Json) => { s.rules[0].paths = ["/etc/**"]; }, /relative/],
    ["parent path segment", (s: Json) => { s.rules[0].paths = ["src/../secrets/**"]; }, /segment/],
    ["secret content", (s: Json) => { s.rules[0].content = "Use token ghp_123456789012345678901234567890123456"; }, /secret/i],
    ["non-UTC timestamp", (s: Json) => { s.rules[0].approval.approvedAt = "2026-05-09T00:00:00+02:00"; }, /timestamp/],
    ["unsupported memory type", (s: Json) => { s.rules[0].type = "session_summary"; }, /type must be one of/],
  ])("rejects a snapshot with %s", (_name, change, message) => {
    const parsed = parseKnowledgeGateSnapshot(mutated(change));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues.map((issue) => issue.message).join("\n")).toMatch(message);
    expect(loadKnowledgeGateBaseline(mutated(change)).status).toBe("invalid");
  });

  it("serializes deterministically with sorted rules and a trailing newline", () => {
    const snapshot = loaded(fixtureText);
    const reversed = { ...snapshot, rules: [...snapshot.rules].reverse() };
    const text = serializeKnowledgeGateSnapshot(reversed);
    expect(text).toBe(serializeKnowledgeGateSnapshot(snapshot));
    expect(text.endsWith("}\n")).toBe(true);
    expect(loaded(text).rules.map((rule) => rule.id)).toEqual(["rule_advisory", "rule_enforced", "rule_old", "rule_revoked"]);
  });
});

describe("knowledge gate approval", () => {
  const memory = entry({
    id: "mem_9", content: "  Never import storage from the CLI.  ", scope: "backend", confidence: "high",
    source: { kind: "session", sessionId: "session-1", excerpt: "raw transcript excerpt", transcriptHash: "abc" } as never,
    tags: ["cli"],
  });

  it("creates an advisory rule by default and strips provenance", () => {
    const { snapshot, rule, change } = approveKnowledgeGateRule(undefined, memory, { now });
    expect(change).toBe("created");
    expect(rule).toMatchObject({
      revision: 1, status: "active", sourceMemoryId: "mem_9", content: "Never import storage from the CLI.",
      level: "advisory", paths: [], approval: { approvedAt: now },
    });
    expect(rule.id).toMatch(/^rule_/);
    expect(rule.approval.enforcementApprovedAt).toBeUndefined();
    const text = serializeKnowledgeGateSnapshot(snapshot);
    for (const leaked of ["session-1", "raw transcript excerpt", "transcriptHash", "confidence", "sensitivity", "tags"]) {
      expect(text).not.toContain(leaked);
    }
  });

  it("never infers enforcement from memory type or confidence", () => {
    const forbidden = entry({ id: "mem_10", type: "forbidden_pattern", confidence: "high", content: "No eval." });
    expect(approveKnowledgeGateRule(undefined, forbidden, { now }).rule.level).toBe("advisory");
    expectRejected(
      () => approveKnowledgeGateRule(undefined, forbidden, { now, level: "enforceable" }),
      "KNOWLEDGE_GATE_REJECTED", /verifiable assertion/,
    );
    const enforced = approveKnowledgeGateRule(undefined, forbidden, {
      now, level: "enforceable", assertion: { kind: "forbidden_regex", pattern: "\\beval\\(" },
    });
    expect(enforced.rule.approval.enforcementApprovedAt).toBe(now);
  });

  it.each([
    ["confidential", entry({ sensitivity: "confidential" }), /confidential/],
    ["secret", entry({ sensitivity: "secret" as "confidential" }), /secret/],
    ["superseded", entry({ status: "superseded", supersededBy: "mem_2" }), /gate supersede/],
    ["session summary", entry({ type: "session_summary" }), /not a reviewable constraint/],
    ["secret-bearing content", entry({ content: "Deploy with AKIAIOSFODNN7EXAMPLE credentials." }), /secret/i],
  ])("rejects %s memories with an actionable error", (_name, unsafe, message) => {
    expectRejected(() => approveKnowledgeGateRule(undefined, unsafe, { now }), "KNOWLEDGE_GATE_REJECTED", message);
  });

  it("rejects unsafe path patterns and assertions", () => {
    expectRejected(() => approveKnowledgeGateRule(undefined, memory, { now, paths: ["C:/repo/**"] }), "KNOWLEDGE_GATE_REJECTED", /path pattern/);
    expectRejected(
      () => approveKnowledgeGateRule(undefined, memory, { now, assertion: { kind: "forbidden_regex", pattern: "[" } }),
      "KNOWLEDGE_GATE_REJECTED", /assertion/,
    );
  });

  it("records reviewable revisions for updates, supersession, and revocation", () => {
    const first = approveKnowledgeGateRule(undefined, memory, { now: "2026-05-08T00:00:00.000Z" });
    const same = approveKnowledgeGateRule(first.snapshot, memory, { now });
    expect(same.change).toBe("unchanged");
    expect(same.snapshot).toBe(first.snapshot);

    const updated = approveKnowledgeGateRule(first.snapshot, memory, { now, paths: ["apps/**"] });
    expect(updated.change).toBe("updated");
    expect(updated.rule.id).toBe(first.rule.id);
    expect(updated.rule.history.map((item) => [item.revision, item.change])).toEqual([[1, "created"], [2, "updated"]]);

    const replacementMemory = entry({ id: "mem_11", content: "CLI uses the daemon client only." });
    const replacement = approveKnowledgeGateRule(updated.snapshot, replacementMemory, { now });
    const superseded = supersedeKnowledgeGateRule(replacement.snapshot, first.rule.id, replacement.rule.id, now, "Narrowed.");
    expect(superseded.rule).toMatchObject({ status: "superseded", supersededBy: replacement.rule.id, revision: 3 });

    const revoked = revokeKnowledgeGateRule(superseded.snapshot, replacement.rule.id, "No longer applies.", now);
    expect(revoked.rule.history.at(-1)).toEqual({ revision: 2, change: "revoked", at: now, reason: "No longer applies." });
    const baseline = loadKnowledgeGateBaseline(serializeKnowledgeGateSnapshot(revoked.snapshot));
    expect(baseline.status === "loaded" ? baseline.activeRules : undefined).toEqual([]);

    expectRejected(() => revokeKnowledgeGateRule(revoked.snapshot, replacement.rule.id, "Again.", now), "KNOWLEDGE_GATE_REJECTED", /already revoked/);
    expectRejected(() => revokeKnowledgeGateRule(revoked.snapshot, "rule_missing", "Gone.", now), "KNOWLEDGE_GATE_RULE_NOT_FOUND", /not found/);
    expectRejected(() => revokeKnowledgeGateRule(updated.snapshot, first.rule.id, "  ", now), "KNOWLEDGE_GATE_REJECTED", /reason/);
  });

  it("does not inherit earlier enforcement when a rule is re-approved", () => {
    const assertion = { kind: "forbidden_regex", pattern: "storage" } as const;
    const enforced = approveKnowledgeGateRule(undefined, memory, { now, level: "enforceable", assertion });
    const restated = approveKnowledgeGateRule(enforced.snapshot, memory, { now });
    expect(restated.rule).toMatchObject({ level: "advisory", revision: 2 });
    expect(restated.rule.assertion).toBeUndefined();
    expect(restated.rule.approval.enforcementApprovedAt).toBeUndefined();
  });
});
