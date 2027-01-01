import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkPr, formatCheckPrText } from "../../../apps/mcp-server/src/cli/checkPr";
import type { CheckPrReport } from "../../../apps/mcp-server/src/cli/checkPr";
import type { ReviewerFactory } from "../../../apps/mcp-server/src/cli/modelReview";
import { loadKnowledgeGateBaseline, MockInvariantReviewer, recordKnowledgeFeedback, serializeKnowledgeFeedback } from "@openmembrane/core";
import type { InvariantReviewer, KnowledgeFeedback, RecordKnowledgeFeedbackOptions } from "@openmembrane/core";
import { runFeedbackSummary } from "../../../apps/mcp-server/src/cli/gateFeedback";
import { createCheckRun } from "../../../apps/mcp-server/src/cli/githubCheck";
import { GateSourceError } from "../../../apps/mcp-server/src/cli/gate";
import type { CheckPrCommand } from "../../../apps/mcp-server/src/cli/parseArgs";

// Each case runs many git processes, which are slow on Windows.
vi.setConfig({ testTimeout: 30_000 });

const fixtures = join(__dirname, "..", "fixtures", "knowledge-gate");
const snapshotFixture = join(fixtures, "evaluation.json");
const diffFixture = (name: string): string => join(fixtures, "diffs", `${name}.diff`);
const gatePath = "openmembrane/knowledge-gate.json";
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [
    "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

async function commit(root: string, files: Record<string, string>): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "change");
  return git(root, "rev-parse", "HEAD");
}

async function temporaryDirectory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "openmembrane-check-pr-"));
  dirs.push(root);
  return root;
}

/** A repository whose target branch is `release/2.x`, with the approved snapshot and a `feature` branch checked out. */
async function repository(): Promise<string> {
  const root = await temporaryDirectory();
  git(root, "init", "-q");
  git(root, "checkout", "-q", "-b", "release/2.x");
  await commit(root, { "src/a.ts": "export const a = 1;\n", [gatePath]: await readFile(snapshotFixture, "utf8") });
  git(root, "checkout", "-q", "-b", "feature");
  return root;
}

const check = (root: string, options: Partial<CheckPrCommand> = {}): Promise<CheckPrReport> =>
  checkPr({ command: "check-pr", base: "release/2.x", output: "json", ...options }, root);

const checkFile = (diff: string, snapshot = snapshotFixture): Promise<CheckPrReport> =>
  checkPr({ command: "check-pr", diff, snapshot, output: "json" }, process.cwd());

describe("check-pr with recorded feedback", () => {
  const feedbackPath = "openmembrane/knowledge-feedback.json";
  const change = { "src/b.ts": "console.log(1);\n" };

  async function feedbackFile(options: Partial<RecordKnowledgeFeedbackOptions>): Promise<string> {
    const baseline = loadKnowledgeGateBaseline(await readFile(snapshotFixture, "utf8"));
    if (baseline.status !== "loaded") throw new Error("The fixture snapshot must load.");
    const { feedback }: { feedback: KnowledgeFeedback } = recordKnowledgeFeedback(undefined, baseline.snapshot, {
      now: "2026-05-10T00:00:00.000Z", kind: "exception", ruleId: "rule_console", ruleRevision: 2, reason: "Needed until the logger ships.", ...options,
    });
    return serializeKnowledgeFeedback(feedback);
  }

  /** Commits the feedback to the target branch on the given day. */
  async function approved(content: string, day = "2026-05-20", existing?: string): Promise<string> {
    const root = existing ?? await repository();
    git(root, "checkout", "-q", "release/2.x");
    vi.stubEnv("GIT_COMMITTER_DATE", `${day}T23:30:00Z`);
    await commit(root, { [feedbackPath]: content });
    vi.unstubAllEnvs();
    git(root, "checkout", "-q", "-B", "feature");
    await commit(root, change);
    return root;
  }

  it("waives a finding visibly, and gives the same answer after the exception's last day has passed", async () => {
    const root = await approved(await feedbackFile({ paths: ["src/b.ts"], expiresOn: "2026-05-20" }));
    const report = await check(root);
    expect(report).toMatchObject({
      status: "advisory", exitCode: 0, feedback: { status: "loaded", evaluatedOn: "2026-05-20", activeExceptions: 1 },
      metrics: { findings: 1, actionable: 0, waived: 1, falsePositives: 0, evaluatedRules: 1, unavailableRules: 0 },
    });
    expect(await check(root)).toEqual(report);
    expect(formatCheckPrText(report)).toMatch(/0 actionable, 1 waived[^]*\[waived\] rule_console[^]*Waived until 2026-05-20 by feedback_\S+; the reason is in openmembrane/);
    expect(JSON.stringify(report)).not.toContain("Needed until");
    const run = createCheckRun(report, "required");
    expect(run.conclusion).not.toBe("failure");
    expect(run.output).toMatchObject({ title: expect.stringContaining("1 waived"), annotations: [{ annotation_level: "notice" }] });
  });

  it("fails again once the base commit is newer than the exception", async () => {
    const root = await approved(await feedbackFile({ paths: ["src/b.ts"], expiresOn: "2026-05-20" }), "2026-05-21");
    expect(await check(root)).toMatchObject({ status: "violation", feedback: { status: "loaded", activeExceptions: 0 } });
  });

  it("ignores an exception that the change itself adds", async () => {
    const root = await repository();
    await commit(root, { ...change, [feedbackPath]: await feedbackFile({ paths: ["src/b.ts"], expiresOn: "2026-10-01" }) });
    expect(await check(root)).toMatchObject({ status: "violation", feedback: { status: "absent" } });
  });

  it("counts a recorded false positive of that head revision only, without unblocking the change", async () => {
    const root = await repository();
    const judged = await commit(root, change);
    const findingId = (await check(root)).evaluation.findings[0]!.id;
    await approved(await feedbackFile({ kind: "false_positive", findingId, headRevision: judged }), undefined, root);
    expect(await check(root, { head: judged })).toMatchObject({ status: "violation", metrics: { findings: 1, actionable: 0, falsePositives: 1 } });
    const other = await check(root);
    expect(other.evaluation.findings[0]!.id).toBe(findingId);
    expect(other).toMatchObject({ status: "violation", metrics: { findings: 1, actionable: 1, falsePositives: 0 } });
  });

  it("ignores a false positive recorded for an earlier revision of the rule", async () => {
    const root = await repository();
    const judged = await commit(root, change);
    const findingId = (await check(root)).evaluation.findings[0]!.id;
    await approved(await feedbackFile({ kind: "false_positive", findingId, headRevision: judged, ruleRevision: 1 }), undefined, root);
    expect(await check(root, { head: judged })).toMatchObject({ metrics: { actionable: 1, falsePositives: 0 } });
  });

  it("reads the commit date when git is configured to show signatures", async () => {
    const root = await approved(await feedbackFile({ paths: ["src/b.ts"], expiresOn: "2026-05-20" }));
    git(root, "config", "log.showSignature", "true");
    expect(await check(root)).toMatchObject({ feedback: { status: "loaded", evaluatedOn: "2026-05-20" } });
  });

  it("keeps workflow commands in a reason out of the summary", async () => {
    const root = await approved(await feedbackFile({ paths: ["src/b.ts"], expiresOn: "2026-05-20", reason: "See ##[error]x." }).then((file) =>
      file.replace('"src/b.ts"', '"src/b.ts", "src/x\\n::error::y"')));
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      for (const output of ["text", "json"] as const) await runFeedbackSummary({ command: "gate-feedback-summary", ref: "release/2.x", output }, root);
      const [text, json] = write.mock.calls.map(([chunk]) => String(chunk));
      expect(text).toContain("See ## [error]x.");
      expect(text).toContain("src/x ::error::y");
      expect(text).not.toMatch(/^::error/m);
      expect(json).not.toContain("##[");
      expect(JSON.parse(json!).activeExceptions).toMatchObject([{ reason: "See ##[error]x." }]);
    } finally {
      write.mockRestore();
    }
  });

  it("applies no exception from an invalid file and says so", async () => {
    const report = await check(await approved("{}"));
    expect(report).toMatchObject({ status: "violation", feedback: { status: "invalid", activeExceptions: 0 } });
    expect(formatCheckPrText(report)).toContain("Feedback: ignored");
  });

  it("summarizes the feedback of a commit as of that commit's date", async () => {
    const root = await approved(await feedbackFile({ paths: ["src/b.ts"], expiresOn: "2026-05-20" }));
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await runFeedbackSummary({ command: "gate-feedback-summary", ref: "release/2.x", output: "json" }, root)).toBe(0);
      expect(JSON.parse(String(write.mock.calls[0]![0]))).toMatchObject({ status: "loaded", on: "2026-05-20", exceptions: { active: 1 } });
    } finally {
      write.mockRestore();
    }
  });
});

describe("check-pr on git revisions", () => {
  it.each([
    ["clean", 0, { "src/b.ts": "export const b = 2;\n" }],
    ["advisory", 0, { "db/report.sql": "SELECT * FROM orders;\n" }],
    ["advisory_incomplete", 0, { "src/app/page.ts": "export const page = 1;\n" }],
    ["violation", 7, { "src/b.ts": "console.log(1);\n" }],
    ["unable_to_evaluate", 5, { "src/b.ts": "\0binary\0" }],
  ])("reports %s with exit code %i against a non-default base branch", async (status, exitCode, files) => {
    const root = await repository();
    const head = await commit(root, files);
    const base = git(root, "rev-parse", "release/2.x");

    expect(await check(root)).toMatchObject({
      schemaVersion: 1, status, exitCode,
      comparison: { source: "git", base: { ref: "release/2.x", revision: base }, head: { ref: "HEAD", revision: head }, mergeBase: base },
      evaluation: { baselineRevision: base, baseRevision: base, headRevision: head },
    });
  });

  it("uses the snapshot at the base tip but only the changes since the merge base", async () => {
    const root = await repository();
    const mergeBase = git(root, "rev-parse", "HEAD");
    const weakened = JSON.stringify({ schemaVersion: 1, rules: [] });
    await commit(root, { "src/b.ts": "console.log(1);\n", [gatePath]: weakened });
    git(root, "checkout", "-q", "release/2.x");
    const base = await commit(root, { "db/unrelated.sql": "SELECT * FROM orders;\n" });
    await mkdir(join(root, "nested"));

    const report = await check(join(root, "nested"), { head: "feature" });
    expect(report).toMatchObject({ status: "violation", comparison: { mergeBase, base: { revision: base } } });
    expect(report.evaluation.findings.map((finding) => finding.ruleId)).toEqual(["rule_console"]);
  });

  it("ignores git configuration that would reformat, hide or execute the diff", async () => {
    const root = await repository();
    git(root, "config", "diff.external", "exit 1");
    git(root, "config", "diff.mnemonicPrefix", "true");
    git(root, "config", "diff.noprefix", "true");
    git(root, "config", "color.ui", "always");
    git(root, "config", "diff.hide.textconv", "exit 1");
    git(root, "config", "diff.suppressBlankEmpty", "true");
    await commit(root, { ".gitattributes": "*.ts diff=hide\n", "src/a.ts": "export const a = 1;\n\nconsole.log(a);\n" });

    expect(await check(root)).toMatchObject({ status: "violation", exitCode: 7 });
  });

  it("does not pass when the change marks its own source as binary", async () => {
    const root = await repository();
    await commit(root, { ".gitattributes": "*.ts -diff\n", "src/b.ts": "console.log(1);\n" });

    expect(await check(root)).toMatchObject({ status: "unable_to_evaluate", exitCode: 5 });
  });

  it("never passes on a missing or invalid baseline", async () => {
    const root = await repository();
    git(root, "rm", "-q", gatePath);
    git(root, "commit", "-q", "-m", "no gate");
    git(root, "tag", "no-gate");
    await commit(root, { [gatePath]: "{ not json" });
    git(root, "tag", "bad-gate");
    await commit(root, { "src/b.ts": "export const b = 2;\n", [gatePath]: await readFile(snapshotFixture, "utf8") });

    const absent = await check(root, { base: "no-gate" });
    expect(absent).toMatchObject({ exitCode: 5, baseline: { status: "absent" }, evaluation: { reason: "baseline_absent" } });
    expect(formatCheckPrText(absent)).toContain("UNABLE TO EVALUATE");
    expect(await check(root, { base: "bad-gate" })).toMatchObject({ exitCode: 5, evaluation: { reason: "baseline_invalid" } });
  });

  it("rejects missing refs and unrelated histories", async () => {
    const root = await repository();
    git(root, "checkout", "-q", "--orphan", "unrelated");
    await commit(root, { "src/c.ts": "export const c = 3;\n" });

    await expect(check(root, { base: "missing" })).rejects.toThrow('"missing" was not found');
    await expect(check(root, { base: "^feature" })).rejects.toThrow(GateSourceError);
    await expect(check(root, { head: "missing" })).rejects.toThrow('"missing" was not found');
    await expect(check(root)).rejects.toThrow("No common ancestor");
  });
});

describe("check-pr on a saved diff", () => {
  it("evaluates a fixture diff against a pinned snapshot", async () => {
    const report = await checkFile(diffFixture("violating"));

    expect(report).toMatchObject({ schemaVersion: 1, status: "violation", exitCode: 7, comparison: { source: "diff_file" } });
    expect(await checkFile(diffFixture("violating"))).toEqual(report);
  });

  it("names the rule, revision, location and remediation without printing source", async () => {
    const report = await checkFile(diffFixture("violating"));
    const text = formatCheckPrText(report);

    expect(text).toMatch(/^Head: diff-sha256:[0-9a-f]{64}$/m);
    expect(text).toContain("[error] rule_console revision 2 (enforceable) at src/util/debug.ts:12");
    expect(text).toContain("[warning] rule_select_star revision 1 (advisory) at db/report.sql:2");
    expect(text.indexOf("rule_console")).toBeLessThan(text.indexOf("rule_select_star"));
    expect(text).toContain("Rule: Do not call console.log in production code.");
    expect(text).toMatch(/Remediation: \S/);
    for (const output of [text, JSON.stringify(report)]) {
      expect(output).not.toContain("console.log(text)");
      expect(output).not.toContain("FROM orders");
    }
  });

  it("reports malformed diffs as unevaluable without quoting them", async () => {
    const root = await temporaryDirectory();
    const path = join(root, "change.diff");
    const valid = await readFile(diffFixture("violating"), "utf8");
    const malformed = [
      "not a diff: private text",
      valid.replace("--- a/src/util/debug.ts", "private text"),
      valid.replace("@@ -10,3 +10,5 @@", "@@ -10,3 +10,9 @@"),
    ];
    for (const content of malformed) {
      await writeFile(path, content);
      const report = await checkFile(path);
      expect(report).toMatchObject({ status: "unable_to_evaluate", exitCode: 5, evaluation: { reason: "unsupported_input" } });
      expect(formatCheckPrText(report) + JSON.stringify(report)).not.toContain("private text");
      expect(formatCheckPrText(report)).toContain("Issue: $");
    }
    await writeFile(path, Buffer.from(valid, "utf16le"));
    expect(await checkFile(path)).toMatchObject({ exitCode: 5 });
  });

  it("rejects empty and missing diff files, and does not pass on a missing snapshot file", async () => {
    const root = await temporaryDirectory();
    await writeFile(join(root, "empty.diff"), "\n");

    await expect(checkFile(join(root, "empty.diff"))).rejects.toThrow("is empty");
    await expect(checkFile(join(root, "missing.diff"))).rejects.toThrow("was not found");
    await expect(checkFile(root)).rejects.toThrow("Could not read the diff file.");
    expect(await checkFile(diffFixture("compliant"), join(root, "missing.json"))).toMatchObject({ exitCode: 5, baseline: { status: "absent" } });
  });

  it("neutralizes control characters in reported paths", async () => {
    const root = await temporaryDirectory();
    const path = join(root, "change.diff");
    await writeFile(path, [
      'diff --git "a/src/x\\n::error::\\033[2J.ts" "b/src/x\\n::error::\\033[2J.ts"', "new file mode 100644", "index 0000000..1111111",
      "--- /dev/null", '+++ "b/src/x\\n::error::\\033[2J.ts"', "@@ -0,0 +1 @@", "+console.log(1);", "",
    ].join("\n"));

    const text = formatCheckPrText(await checkFile(path));
    expect(text).not.toContain("\u001b");
    expect(text).not.toMatch(/^::error::/m);
  });
});

describe("check-pr size limits", () => {
  const oversizedDiff = { status: "unable_to_evaluate", exitCode: 5, evaluation: { reason: "unsupported_input", issues: [{ path: "$.diff", message: "The diff exceeds the 64 MiB limit." }] } };
  const oversizedSnapshot = { status: "unable_to_evaluate", exitCode: 5, baseline: { status: "invalid", message: "$: The snapshot exceeds the 16 MiB limit." }, evaluation: { reason: "baseline_invalid" } };
  const lines = (mebibytes: number): string => `${"x".repeat(1023)}\n`.repeat(mebibytes * 1024 + 1);

  it("reports an oversized git diff or committed snapshot as unevaluable", async () => {
    const root = await repository();
    await commit(root, { "src/big.txt": lines(64) });
    const report = await check(root);
    expect(report).toMatchObject({ schemaVersion: 1, ...oversizedDiff });
    expect(formatCheckPrText(report)).toContain("The diff exceeds the 64 MiB limit.");

    await commit(root, { [gatePath]: lines(16) });
    expect(await check(root, { base: "feature" })).toMatchObject(oversizedSnapshot);
  });

  it("reports an oversized diff file or snapshot file as unevaluable", async () => {
    const root = await temporaryDirectory();
    await writeFile(join(root, "big.diff"), lines(64));
    await writeFile(join(root, "big.json"), lines(16));

    expect(await checkFile(join(root, "big.diff"))).toMatchObject({ schemaVersion: 1, ...oversizedDiff });
    expect(await checkFile(diffFixture("compliant"), join(root, "big.json"))).toMatchObject(oversizedSnapshot);
  });
});

describe("check-pr model review", () => {
  const review = { provider: "openai", model: "test-model", includeConfidentialRules: false } as const;
  const suggestion = (path: string, line: number): string => JSON.stringify({
    ruleId: "rule_standalone", ruleRevision: 1,
    suggestions: [{ path, side: "added", line, rationale: "This page is declared in a module.", confidence: "high" }],
  });
  const reviewable = async (): Promise<string> => {
    const root = await repository();
    await commit(root, { "src/app/page.ts": "export const page = 1;\n" });
    return root;
  };
  const checkWith = (root: string, reviewer: InvariantReviewer | undefined): Promise<CheckPrReport> =>
    checkPr({ command: "check-pr", base: "release/2.x", review, output: "json" }, root, () => reviewer);

  afterEach(() => vi.unstubAllEnvs());

  it("never creates a reviewer without the opt-in, even with provider keys set", async () => {
    for (const name of ["OPENMEMBRANE_REVIEW_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) vi.stubEnv(name, "key");
    const factory = vi.fn<ReviewerFactory>();

    const report = await checkPr({ command: "check-pr", base: "release/2.x", output: "json" }, await reviewable(), factory);

    expect(factory).not.toHaveBeenCalled();
    expect(report.status).toBe("advisory_incomplete");
    expect(report).not.toHaveProperty("modelReview");
  });

  it("reports suggestions with citations as advisory findings that never fail the check", async () => {
    const report = await checkWith(await reviewable(), new MockInvariantReviewer(suggestion("src/app/page.ts", 1)));

    expect(report).toMatchObject({
      status: "advisory", exitCode: 0,
      modelReview: {
        provider: "openai", model: "test-model", available: true,
        reviews: [{ ruleId: "rule_standalone", ruleRevision: 1, suggestions: [{ citation: { path: "src/app/page.ts", side: "added", line: 1 } }] }],
      },
    });
    const text = formatCheckPrText(report);
    expect(text).toContain("Model review (openai, test-model): 1 unverified suggestion(s) for 1 rule(s)");
    expect(text).toContain("[warning] rule_standalone revision 1 (advisory) at src/app/page.ts:1");
  });

  it("keeps the deterministic verdict when the model disagrees, fails or is unavailable", async () => {
    const root = await reviewable();
    await commit(root, { "src/b.ts": "console.log(1);\n" });
    const reviewers = [
      new MockInvariantReviewer(suggestion("src/missing.ts", 1)),
      new MockInvariantReviewer(() => { throw new Error("private provider text"); }),
      undefined,
    ];
    for (const reviewer of reviewers) {
      const report = await checkWith(root, reviewer);
      expect(report).toMatchObject({ status: "violation", exitCode: 7, modelReview: { reviews: [{ suggestions: [] }] } });
      expect(JSON.stringify(report) + formatCheckPrText(report)).not.toContain("private provider text");
    }
  });

  it("keeps the deterministic verdict when the configured reviewer cannot send a request", async () => {
    const root = await reviewable();
    await commit(root, { "src/b.ts": "console.log(1);\n" });
    vi.stubEnv("OPENMEMBRANE_REVIEW_API_KEY", "invalid\nkey");
    const report = await check(root, { review: { ...review, baseUrl: "http://127.0.0.1:9/v1" } });
    expect(report).toMatchObject({
      status: "violation", exitCode: 7,
      modelReview: { available: true, reviews: [{ suggestions: [], reason: "review_provider_error" }] },
    });
  });

  it("sends only the rule and its redacted diff to the chosen endpoint, and only with the review key", async () => {
    const root = await reviewable();
    const token = `ghp_${"a1B2".repeat(9)}`;
    await commit(root, { "src/app/page.ts": `export const token = "${token}";\nexport const page = 2;\n`, "src/other.ts": "export const unrelated = 1;\n" });
    const received: { authorization: string | undefined; body: string }[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      request.on("end", () => {
        received.push({ authorization: request.headers.authorization, body });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ choices: [{ message: { content: suggestion("src/app/page.ts", 2) } }] }));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const run = (): Promise<CheckPrReport> => check(root, { review: { ...review, baseUrl } });
      vi.stubEnv("OPENAI_API_KEY", "extraction-key");
      vi.stubEnv("OPENAI_CUSTOM_HEADERS", "Authorization: Bearer extraction-key");
      vi.stubEnv("OPENMEMBRANE_REVIEW_API_KEY", "");

      const withoutKey = await run();
      expect(withoutKey).toMatchObject({ exitCode: 0, status: "advisory_incomplete", modelReview: { available: false } });
      expect(formatCheckPrText(withoutKey)).toContain("OPENMEMBRANE_REVIEW_API_KEY is not set");
      expect(received).toEqual([]);

      vi.stubEnv("OPENMEMBRANE_REVIEW_API_KEY", "review-key");
      expect(await run()).toMatchObject({ exitCode: 0, status: "advisory", modelReview: { available: true } });
      expect(received).toHaveLength(1);
      expect(received[0]?.authorization).toBe("Bearer review-key");
      expect(received[0]?.body).toContain("Prefer standalone components.");
      expect(received[0]?.body).toContain("export const page = 2;");
      for (const absent of [token, "unrelated", "console.log", "mem_"]) expect(received[0]?.body).not.toContain(absent);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("sends confidential rules only when that is requested separately", async () => {
    const root = await temporaryDirectory();
    const snapshot = JSON.parse(await readFile(snapshotFixture, "utf8")) as { rules: { id: string; content: string }[] };
    for (const rule of snapshot.rules) if (rule.id === "rule_standalone") rule.content = "Customer contracts must not be shown on app pages.";
    await writeFile(join(root, "gate.json"), JSON.stringify(snapshot));
    await writeFile(join(root, "change.diff"), [
      "diff --git a/src/app/page.ts b/src/app/page.ts", "new file mode 100644", "index 0000000..1111111",
      "--- /dev/null", "+++ b/src/app/page.ts", "@@ -0,0 +1 @@", "+export const page = 1;", "",
    ].join("\n"));
    const run = async (includeConfidentialRules: boolean): Promise<number> => {
      const reviewer = new MockInvariantReviewer(suggestion("src/app/page.ts", 1));
      await checkPr({
        command: "check-pr", diff: join(root, "change.diff"), snapshot: join(root, "gate.json"),
        review: { ...review, includeConfidentialRules }, output: "json",
      }, root, () => reviewer);
      return reviewer.requests.length;
    };

    expect(await run(false)).toBe(0);
    expect(await run(true)).toBe(1);
  });
});

describe("check-pr process", () => {
  it("sets the exit code and keeps stdout to one JSON document without a daemon", async () => {
    const home = await temporaryDirectory();
    const run = (...args: string[]) => spawnSync(process.execPath, [
      "--import", pathToFileURL(resolve("node_modules", "tsx", "dist", "loader.mjs")).href,
      resolve("apps", "mcp-server", "src", "index.ts"), "check-pr", "--snapshot", snapshotFixture, "--output", "json", ...args,
    ], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });

    const violation = run("--diff", diffFixture("violating"));
    expect(violation.status).toBe(7);
    expect(JSON.parse(violation.stdout)).toMatchObject({ schemaVersion: 1, status: "violation", exitCode: 7 });

    const missing = run("--diff", join(home, "missing.diff"));
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe("");
    expect(JSON.parse(missing.stderr)).toMatchObject({ error: { code: "CHECK_PR_INPUT_ERROR", exitCode: 2 } });
  });
});
