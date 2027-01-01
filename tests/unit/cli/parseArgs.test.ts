import { describe, expect, it } from "vitest";
import { parseArgs, type CliCommand, type ParseResult } from "../../../apps/mcp-server/src/cli/parseArgs";

function argv(...args: string[]): readonly string[] {
  return ["node", "openmembrane", ...args];
}

function expectOk(result: ParseResult): CliCommand {
  expect(result.ok).toBe(true);
  return (result as { ok: true; value: CliCommand }).value;
}

function expectError(result: ParseResult): string {
  expect(result.ok).toBe(false);
  return (result as { ok: false; error: string }).error;
}

describe("team connect", () => {
  it("parses guided connection options", () => {
    expect(expectOk(parseArgs(argv("team", "connect")))).toEqual({ command: "team-connect" });
    expect(expectOk(parseArgs(argv("team", "connect", "--repo", "acme/memory", "--project", "p", "--timeout-ms", "5000"))))
      .toEqual({ command: "team-connect", repository: "acme/memory", project: "p", timeoutMs: 5000 });
  });
});

describe("ingest timeout options", () => {
  it("accepts a stable source session ID", () => {
    expect(expectOk(parseArgs(argv("ingest", "--stdin", "--session-id", "claude-session")))).toMatchObject({
      command: "ingest", sessionId: "claude-session",
    });
    expect(expectError(parseArgs(argv("ingest", "--stdin", "--session-id")))).toContain("--session-id");
    expect(expectError(parseArgs(argv("ingest", "--stdin", "--session-id", " ")))).toContain("--session-id");
  });
  it("accepts an explicit ingestion deadline", () => {
    expect(expectOk(parseArgs(argv("ingest", "--stdin", "--timeout-ms", "3600000")))).toMatchObject({
      command: "ingest", timeoutMs: 3_600_000,
    });
  });

  describe("management timeout options", () => {
    it("accepts a configurable deadline without forwarding it as operation input", () => {
      const result = expectOk(parseArgs(argv("candidates", "approve-all", "--timeout-ms", "3600000")));
      expect(result).toMatchObject({ command: "manage", timeoutMs: 3_600_000 });
      if (result.command !== "manage") throw new Error("Expected a management command.");
      expect(result.input).not.toHaveProperty("timeoutMs");
    });

    it.each(["0", "-1", "1.5", "NaN", "Infinity", "2147483648"])("rejects invalid timeout %s", (value) => {
      expect(expectError(parseArgs(argv("candidates", "approve-all", "--timeout-ms", value)))).toContain("--timeout-ms");
    });
  });

  it.each(["0", "-1", "1.5", "NaN", "Infinity", "2147483648"])("rejects invalid timeout %s", (value) => {
    expect(expectError(parseArgs(argv("ingest", "--stdin", "--timeout-ms", value)))).toContain("--timeout-ms");
  });

  it("rejects a missing timeout value", () => {
    expect(expectError(parseArgs(argv("ingest", "--stdin", "--timeout-ms")))).toContain("--timeout-ms");
  });
});

describe("parseArgs", () => {
  it("requires snapshot, destination, and selected-scope consent for bootstrap and makes PR lookup opt-in", () => {
    expect(expectOk(parseArgs(argv("bootstrap", "status")))).toMatchObject({ operation: "getRepositoryBootstrapStatus" });
    expect(expectError(parseArgs(argv("bootstrap", "accept")))).toContain("consent");
    expect(expectOk(parseArgs(argv("bootstrap", "accept", "--consent-token", "a".repeat(64), "--selection-token", "b".repeat(64), "--files", "README.md", "--lookup-pull-requests")))).toMatchObject({
      operation: "decideRepositoryBootstrap", input: { decision: "accept", consentToken: "a".repeat(64), selectionToken: "b".repeat(64), selectedPaths: ["README.md"], lookupPullRequests: true },
    });
    expect(expectOk(parseArgs(argv("bootstrap", "decline")))).toMatchObject({ input: { decision: "decline" } });
    expect(expectOk(parseArgs(argv("bootstrap", "runs", "--limit", "5", "--run-id", "run_1")))).toMatchObject({
      operation: "listRepositoryBootstrapRuns", input: { limit: 5, runId: "run_1" },
    });
    expect(expectError(parseArgs(argv("bootstrap", "runs", "--limit", "51")))).toBeTruthy();
  });

  it("flags missing bootstrap consent and unconfirmed expanded budgets as consent failures", () => {
    const token = "a".repeat(64);
    expect(parseArgs(argv("bootstrap", "accept", "--files", "a.ts", "--selection-token", token, "--output", "json")))
      .toMatchObject({ ok: false, consentRequired: true, output: "json", error: expect.stringContaining("bootstrap status --output json") });
    expect(parseArgs(argv("bootstrap", "retry", "--consent-token", token)))
      .toMatchObject({ ok: false, consentRequired: true, error: expect.stringContaining("bootstrap plan --files") });
    expect(parseArgs(argv("bootstrap", "plan", "--files", "a.ts", "--budget", "expanded")))
      .toMatchObject({ ok: false, consentRequired: true, error: expect.stringContaining("--confirm-expanded-budget") });
    expect(expectOk(parseArgs(argv("bootstrap", "plan", "--files", "a.ts", "--budget", "expanded", "--confirm-expanded-budget")))).toMatchObject({ operation: "planRepositoryBootstrap" });
    expect(parseArgs(argv("bootstrap", "status", "--bogus"))).not.toHaveProperty("consentRequired");
    expect(parseArgs(argv("bootstrap", "status", "--bogus", "--output", "json"))).toMatchObject({ ok: false, output: "json" });
    expect(parseArgs(argv("bootstrap", "cancel", "--output=json"))).toMatchObject({ ok: false, output: "json" });
  });

  describe("MCP and daemon lifecycle", () => {
    it("returns mcp when no args", () => {
      const cmd = expectOk(parseArgs(argv()));
      expect(cmd.command).toBe("mcp");
    });

    it("returns serve for explicit 'serve' subcommand", () => {
      const cmd = expectOk(parseArgs(argv("serve")));
      expect(cmd.command).toBe("serve");
    });

    it.each(["mcp", "start", "stop", "status"])("recognizes %s", (command) => {
      expect(expectOk(parseArgs(argv(command))).command).toBe(command);
    });
  });

  describe("help", () => {
    it("returns help for --help", () => {
      const cmd = expectOk(parseArgs(argv("--help")));
      expect(cmd.command).toBe("help");
    });

    it("returns help for -h", () => {
      const cmd = expectOk(parseArgs(argv("-h")));
      expect(cmd.command).toBe("help");
    });

    it("returns help for 'help' subcommand", () => {
      const cmd = expectOk(parseArgs(argv("help")));
      expect(cmd.command).toBe("help");
    });
  });

  describe("ingest", () => {
    it("parses ingest with --file", () => {
      const cmd = expectOk(parseArgs(argv("ingest", "--file", "session.json")));
      expect(cmd).toEqual({
        command: "ingest",
        file: "session.json",
        stdin: false,
        tool: "unknown",
        project: undefined,
        format: "auto"
      });
    });

    it("parses ingest with --stdin", () => {
      const cmd = expectOk(parseArgs(argv("ingest", "--stdin")));
      expect(cmd).toEqual({
        command: "ingest",
        file: undefined,
        stdin: true,
        tool: "unknown",
        project: undefined,
        format: "auto"
      });
    });

    it("parses ingest with all options", () => {
      const cmd = expectOk(parseArgs(argv(
        "ingest", "--file", "s.txt", "--tool", "codex", "--project", "my-proj", "--format", "openai-chat"
      )));
      expect(cmd).toEqual({
        command: "ingest",
        file: "s.txt",
        stdin: false,
        tool: "codex",
        project: "my-proj",
        format: "openai-chat"
      });
    });

    it("errors when neither --file nor --stdin", () => {
      const err = expectError(parseArgs(argv("ingest")));
      expect(err).toContain("--file");
      expect(err).toContain("--stdin");
    });

    it("errors when both --file and --stdin", () => {
      const err = expectError(parseArgs(argv("ingest", "--file", "f.txt", "--stdin")));
      expect(err).toContain("cannot use both");
    });

    it("errors on invalid format", () => {
      const err = expectError(parseArgs(argv("ingest", "--file", "f.txt", "--format", "xml")));
      expect(err).toContain("Invalid format");
    });

    it("treats flag-like value for --file as missing", () => {
      const err = expectError(parseArgs(argv("ingest", "--file", "--tool")));
      expect(err).toContain("--file");
      expect(err).toContain("--stdin");
    });
  });

  describe("context", () => {
    it("parses context with no options", () => {
      const cmd = expectOk(parseArgs(argv("context")));
      expect(cmd).toEqual({
        command: "context",
        project: undefined,
        query: undefined,
        type: undefined,
        scope: undefined,
        output: "text"
      });
    });

    it("parses context with all options", () => {
      const cmd = expectOk(parseArgs(argv(
        "context", "--project", "p1", "--query", "deployment", "--type", "coding_rule", "--scope", "backend", "--output", "json"
      )));
      expect(cmd).toEqual({
        command: "context",
        project: "p1",
        query: "deployment",
        type: "coding_rule",
        scope: "backend",
        output: "json"
      });
    });

    it("errors on invalid output format", () => {
      const err = expectError(parseArgs(argv("context", "--output", "yaml")));
      expect(err).toContain("Invalid output format");
    });
  });

  describe("unknown command", () => {
    it("errors on unknown subcommand", () => {
      const err = expectError(parseArgs(argv("unknown")));
      expect(err).toContain("Unknown command");
      expect(err).toContain("unknown");
    });

    describe("daemon management commands", () => {
      it.each([
        [["candidates", "list"], "listMemoryCandidates"],
        [["candidates", "approve", "candidate"], "approveMemoryCandidate"],
        [["candidates", "reject", "candidate", "--reason", "Obsolete"], "rejectMemoryCandidate"],
        [["candidates", "approve-all"], "approveAllCandidates"],
        [["candidates", "reject-all"], "rejectAllCandidates"],
        [["memory", "update", "memory", "--content", "Updated project instructions"], "updateMemory"],
        [["candidates", "conflicts"], "listMemoryConflicts"],
        [["candidates", "resolve", "candidate", "--resolution", "keep_both", "--conflict-token", "a".repeat(64)], "resolveMemoryConflict"],
        [["memory", "update", "memory", "--content", "Updated project instructions", "--preview"], "previewMemoryUpdate"],
        [["memory", "supersede", "memory"], "supersedeMemory"],
        [["memory", "stale"], "reviewStaleMemories"],
        [["export", "--preview"], "exportStaticMemoryFiles"],
        [["diagnostics"], "getDiagnostics"],
        [["audit"], "listAuditLog"],
        [["team", "configure", "--owner", "team", "--repo", "memory"], "configureGitHubTeamMode"],
        [["team", "status"], "getCollaborationStatus"],
        [["team", "proposals", "--limit", "5"], "listCollaborationProposals"],
      ])("maps %j to %s", (args, operation) => {
        const parsed = parseArgs(argv(...args));
        expect(parsed).toMatchObject({ ok: true, value: { command: "manage", operation, output: "text" } });
      });

      it("retains IDs, arrays, numeric values, booleans and project override", () => {
        expect(parseArgs(argv("memory", "update", "a memory", "--tags", "one, two", "--project", "custom", "--output", "json"))).toMatchObject({
          ok: true, value: { input: { memoryId: "a memory", tags: ["one", "two"], projectId: "custom" }, output: "json" },
        });
        expect(parseArgs(argv("memory", "stale", "--stale-after-months", "12"))).toMatchObject({
          ok: true, value: { input: { staleAfterMonths: 12 } },
        });
        expect(parseArgs(argv("export", "--targets", "agents,claude", "--preview", "--include-confidential"))).toMatchObject({
          ok: true, value: { input: { targets: ["agents", "claude"], preview: true, includeConfidential: true } },
        });
        expect(parseArgs(argv("memory", "update", "id", "--tags", ""))).toMatchObject({
          ok: true, value: { input: { memoryId: "id", tags: [] } },
        });
        const conflictToken = "a".repeat(64);
        expect(parseArgs(argv("memory", "update", "id", "--tags", "", "--resolution", "keep_both", "--conflict-token", conflictToken))).toMatchObject({
          ok: true, value: { operation: "updateMemory", input: { conflictResolution: { resolution: "keep_both", conflictToken } } },
        });
      });

      it.each([
        ["candidates", "approve"], ["candidates", "reject", "a", "b"], ["candidates", "approve-all", "unexpected"],
        ["candidates", "list", "--limit", "201"], ["memory", "update", "id"],
        ["candidates", "resolve", "id", "--resolution", "keep_both"], ["candidates", "resolve", "id", "--conflict-token", "a".repeat(64)],
        ["candidates", "resolve", "id", "--resolution", "merge", "--conflict-token", "a".repeat(64)],
        ["memory", "update", "id", "--tags", "", "--resolution", "keep_both"],
        ["memory", "update", "id", "--tags", "", "--preview", "--resolution", "keep_both", "--conflict-token", "a".repeat(64)],
        ["memory", "update", "id", "--type", "invalid"], ["memory", "update", "id", "--scope", "invalid"],
        ["memory", "stale", "--stale-after-months", "0"], ["memory", "stale", "--stale-after-months", "1.5"],
        ["export", "--targets", "invalid"], ["export", "--output-dir"], ["audit", "--limit", "NaN"],
        ["diagnostics", "--severity", "invalid"], ["team", "configure", "--owner", "team"],
        ["team", "status", "--unknown"], ["team", "invalid"], ["audit", "--output", "yaml"],
        ["team", "connect", "extra"], ["team", "connect", "--timeout-ms", "0"], ["team", "connect", "--unknown"],
        ["gate", "approve"], ["gate", "approve", "mem", "--regex-flags", "i"], ["gate", "approve", "mem", "--level", "enforceable"],
        ["gate", "approve", "mem", "--companion-paths", "docs/**", "--forbidden-imports", "lodash"],
        ["gate", "approve", "mem", "--forbidden-imports", "lodash", "--regex-flags", "i"],
        ["gate", "revoke", "rule_1"], ["gate", "supersede", "rule_1"], ["gate", "invalid"],
        ["gate", "validate", "extra"], ["gate", "validate", "--ref", "--upload-pack=x"], ["gate", "validate", "--ref=-x"],
        ["gate", "validate", "--ref", "main", "--file", "gate.json"],
        ["check-pr"], ["check-pr", "--base", "main", "extra"], ["check-pr", "--base="], ["check-pr", "--base=--output=x"],
        ["check-pr", "--base", "main", "--head=-x"], ["check-pr", "--base", "main", "--output", "yaml"], ["check-pr", "--base", "main", "--strict"],
        ["check-pr", "--base", "main", "--github-check"], ["check-pr", "--base", "main", "--github-check", "blocking"],
        ["check-pr", "--base", "main", "--github-check", "advisory", "--snapshot", "gate.json"],
        ["check-pr", "--base", "main", "--github-check", "advisory", "--diff", "c.diff"],
        ["check-pr", "--base", "main", "--github-check", "advisory", "--review-with", "openai", "--review-model", "m"],
        ["check-pr", "--diff", "c.diff"], ["check-pr", "--diff="], ["check-pr", "--diff", "c.diff", "--base", "main", "--head", "x"],
        ["check-pr", "--base", "main", "--review-model", "m"], ["check-pr", "--base", "main", "--review-base-url", "https://example.com"],
        ["check-pr", "--base", "main", "--review-include-confidential"], ["check-pr", "--base", "main", "--review-with", "openai"],
        ["check-pr", "--base", "main", "--review-with", "openai", "--review-model", " "],
        ["check-pr", "--base", "main", "--review-with", "other", "--review-model", "m"],
        ...["http://example.com/v1", "http://localhost.example.com", "https://user:pass@example.com", "https://example.com/?key=x", "https://example.com/v1?", "https://example.com/v1#", "\u0001http://localhost/v1", "file:///tmp", "example.com"]
          .map((url) => ["check-pr", "--base", "main", "--review-with", "openai", "--review-model", "m", "--review-base-url", url]),
      ])("rejects malformed management command %j", (...args) => {
        expect(parseArgs(argv(...args)).ok).toBe(false);
      });

      it("maps knowledge gate commands to explicit daemon requests", () => {
        expect(parseArgs(argv("gate", "approve", "mem_1"))).toMatchObject({
          ok: true, value: { command: "manage", operation: "approveKnowledgeGateRule", input: { memoryId: "mem_1" } },
        });
        const advisory = parseArgs(argv("gate", "approve", "mem_1"));
        expect(advisory.ok && advisory.value.command === "manage" ? advisory.value.input : undefined).not.toHaveProperty("level");
        expect(parseArgs(argv(
          "gate", "approve", "mem_1", "--paths", "src/**, apps/**", "--enforceable",
          "--forbidden-regex", "console\\.log", "--regex-flags", "i", "--preview",
        ))).toMatchObject({
          ok: true, value: { input: {
            memoryId: "mem_1", paths: ["src/**", "apps/**"], level: "enforceable", preview: true,
            assertion: { kind: "forbidden_regex", pattern: "console\\.log", flags: "i" },
          } },
        });
        expect(parseArgs(argv("gate", "approve", "mem_1", "--paths", "src/**", "--companion-paths", "docs/**, CHANGELOG.md"))).toMatchObject({
          ok: true, value: { input: { assertion: { kind: "companion_change", companionPaths: ["docs/**", "CHANGELOG.md"] } } },
        });
        expect(parseArgs(argv("gate", "approve", "mem_1", "--paths", "src/**", "--forbidden-imports", "lodash,./packages/storage"))).toMatchObject({
          ok: true, value: { input: { assertion: { kind: "forbidden_import", modules: ["lodash", "./packages/storage"] } } },
        });
        expect(parseArgs(argv("gate", "revoke", "rule_1", "--reason", "Obsolete"))).toMatchObject({
          ok: true, value: { operation: "revokeKnowledgeGateRule", input: { ruleId: "rule_1", reason: "Obsolete" } },
        });
        expect(parseArgs(argv("gate", "supersede", "rule_1", "--replacement-id", "rule_2"))).toMatchObject({
          ok: true, value: { operation: "supersedeKnowledgeGateRule", input: { ruleId: "rule_1", replacementRuleId: "rule_2" } },
        });
        expect(parseArgs(argv(
          "gate", "feedback", "rule_1", "--kind", "exception", "--rule-revision", "2", "--paths", "src/legacy/**,src/old.ts", "--expires-on", "2026-09-30",
          "--reason", "Migration", "--preview",
        ))).toMatchObject({
          ok: true, value: { operation: "recordKnowledgeFeedback", input: {
            ruleId: "rule_1", kind: "exception", ruleRevision: 2, paths: ["src/legacy/**", "src/old.ts"], expiresOn: "2026-09-30", reason: "Migration", preview: true,
          } },
        });
        expect(parseArgs(argv("gate", "feedback", "rule_1", "--kind", "false_positive", "--rule-revision", "1", "--finding", "finding_1", "--head", "abc", "--reason", "Comment")))
          .toMatchObject({ ok: true, value: { input: { findingId: "finding_1", headRevision: "abc" } } });
        expect(parseArgs(argv("gate", "withdraw-feedback", "feedback_1", "--reason", "Done"))).toMatchObject({
          ok: true, value: { operation: "withdrawKnowledgeFeedback", input: { feedbackId: "feedback_1", reason: "Done" } },
        });
        expect(parseArgs(argv("gate", "feedback-summary", "--ref", "main"))).toMatchObject({ ok: true, value: { command: "gate-feedback-summary", ref: "main" } });
        expect(parseArgs(argv("gate", "feedback-summary", "--file", "x.json")).ok).toBe(false);
        expect(parseArgs(argv("gate", "validate", "--ref", "origin/main", "--output", "json"))).toEqual({
          ok: true, value: { command: "gate-validate", ref: "origin/main", file: undefined, output: "json" },
        });
      });

      it("parses check-pr with a git range or a saved diff", () => {
        expect(parseArgs(argv("check-pr", "--base", "origin/release/2.x", "--output", "json"))).toEqual({
          ok: true, value: { command: "check-pr", base: "origin/release/2.x", output: "json" },
        });
        expect(parseArgs(argv("check-pr", "--diff", "c.diff", "--snapshot", "gate.json"))).toEqual({
          ok: true, value: { command: "check-pr", diff: "c.diff", snapshot: "gate.json", output: "text" },
        });
      });

      it("parses the explicit opt-in to model review", () => {
        expect(parseArgs(argv("check-pr", "--base", "main", "--review-with", "anthropic", "--review-model", "m"))).toMatchObject({
          ok: true, value: { review: { provider: "anthropic", model: "m", includeConfidentialRules: false } },
        });
        for (const baseUrl of ["https://example.com/v1", "http://localhost:11434/v1", "http://127.0.0.1:1234", "http://[::1]:1234"]) {
          expect(parseArgs(argv(
            "check-pr", "--base", "main", "--review-with", "openai", "--review-model", "m", "--review-base-url", baseUrl, "--review-include-confidential",
          ))).toMatchObject({ ok: true, value: { review: { baseUrl, includeConfidentialRules: true } } });
        }
      });

      it.each([["context", "--type", "invalid"], ["context", "--scope", "invalid"], ["ingest", "--stdin", "--output", "yaml"]])(
        "rejects invalid context and ingest options %j", (...args) => {
          expect(parseArgs(argv(...args)).ok).toBe(false);
        },
      );
    });
  });
});
