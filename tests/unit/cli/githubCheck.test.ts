import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkPr, runCheckPr } from "../../../apps/mcp-server/src/cli/checkPr";
import type { CheckPrReport, CheckPrStatus } from "../../../apps/mcp-server/src/cli/checkPr";
import { createCheckRun, GITHUB_CHECK_NAME, publishGitHubCheck } from "../../../apps/mcp-server/src/cli/githubCheck";

const fixtures = join(__dirname, "..", "fixtures", "knowledge-gate");
const head = "a".repeat(40);
const base = "b".repeat(40);
const env = { GITHUB_TOKEN: "dummy-token", GITHUB_REPOSITORY: "octo/app", GITHUB_API_URL: "https://api.github.com" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function violating(snapshot = join(fixtures, "evaluation.json")): Promise<CheckPrReport> {
  const report = await checkPr({
    command: "check-pr", diff: join(fixtures, "diffs", "violating.diff"), snapshot, output: "json",
  }, process.cwd());
  return {
    ...report,
    comparison: { source: "git", base: { ref: base, revision: base }, head: { ref: head, revision: head }, mergeBase: base },
  };
}

function withFindings(report: CheckPrReport, findings: CheckPrReport["evaluation"]["findings"]): CheckPrReport {
  return { ...report, evaluation: { ...report.evaluation, findings } };
}

interface Call { url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }

/** GitHub with the given existing check runs; new ones are added to them. */
function stubGitHub(existing: { id: number; external_id: string }[] = [], respond?: (method: string) => Response | undefined): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, ...(body ? { body } : {}) });
    const custom = respond?.(String(init.method));
    if (custom) return custom;
    if (!body) return Response.json({ total_count: existing.length, check_runs: existing });
    existing.unshift({ id: existing.length + 1, external_id: String(body.external_id) });
    return Response.json({ id: existing.length }, { status: 201 });
  });
  return calls;
}

describe("GitHub check content", () => {
  it.each<[CheckPrStatus, string, string]>([
    ["clean", "success", "success"],
    ["advisory", "neutral", "neutral"],
    ["advisory_incomplete", "neutral", "neutral"],
    ["violation", "neutral", "failure"],
    ["unable_to_evaluate", "neutral", "failure"],
  ])("concludes %s as %s in advisory mode and %s in required mode", async (status, advisory, required) => {
    const report = { ...await violating(), status };
    expect(createCheckRun(report, "advisory").conclusion).toBe(advisory);
    expect(createCheckRun(report, "required").conclusion).toBe(required);
  });

  it("annotates changed lines with stable finding IDs, names the base commit, and quotes no source", async () => {
    const report = await violating();
    const run = createCheckRun(report, "required");

    expect(run).toMatchObject({ name: GITHUB_CHECK_NAME, head_sha: head, status: "completed" });
    expect(run.output.annotations.map(({ path, start_line, end_line, annotation_level }) => [path, start_line, end_line, annotation_level]))
      .toEqual([["src/util/debug.ts", 12, 12, "failure"], ["db/report.sql", 2, 2, "warning"]]);
    for (const finding of report.evaluation.findings) {
      expect(run.output.annotations.some((annotation) => annotation.message.includes(finding.id))).toBe(true);
      expect(run.output.summary).toContain(finding.id);
    }
    expect(run.output.summary).toContain(base);
    expect(JSON.stringify(run)).not.toMatch(/console\.log\(text\)|FROM orders/);
  });

  it("keeps findings without a usable line in the summary only", async () => {
    const report = await violating();
    const [finding] = report.evaluation.findings;
    if (!finding) throw new Error("The fixture has no finding.");
    const run = createCheckRun(withFindings(report, [
      { ...finding, id: "finding_file", location: { kind: "file", path: "src/a.ts" } },
      { ...finding, id: "finding_odd", location: { kind: "line", path: "src/a\n.ts", line: 1 } },
    ]), "advisory");

    expect(run.output.annotations).toEqual([]);
    expect(run.output.summary).toContain("finding_file");
    expect(run.output.summary).toContain("finding_odd");
  });

  it("stays within GitHub's limits and puts errors first", async () => {
    const report = await violating();
    const [finding] = report.evaluation.findings;
    if (!finding) throw new Error("The fixture has no finding.");
    const long = { ...finding, severity: "warning" as const, rationale: "x".repeat(20_000) };
    const findings = [...Array.from({ length: 70 }, () => long), { ...finding, severity: "error" as const }];
    const { output } = createCheckRun(withFindings(report, findings), "required");

    expect(output.annotations).toHaveLength(50);
    expect(output.annotations[0]?.annotation_level).toBe("failure");
    expect(output.summary.length).toBeLessThan(65_535);
    expect(output.summary).toMatch(/\(truncated\)\n```$/);
    expect(Math.max(...output.annotations.map((annotation) => annotation.message.length))).toBeLessThanOrEqual(4_000);
  });

  it("counts the summary limit in bytes", async () => {
    const report = await violating();
    const [finding] = report.evaluation.findings;
    if (!finding) throw new Error("The fixture has no finding.");
    const { summary } = createCheckRun(withFindings(report, [{ ...finding, rationale: "\u8a18".repeat(30_000) }]), "advisory").output;
    expect(Buffer.byteLength(summary)).toBeLessThan(65_535);
    expect(summary).toMatch(/\u8a18\.\.\. \(truncated\)\n```$/);
  });

  it("neither shows a file name that looks like a credential nor lets one start a runner command", async () => {
    const report = await violating();
    const [finding] = report.evaluation.findings;
    if (!finding) throw new Error("The fixture has no finding.");
    const secret = "ghp_" + "a1B2".repeat(9);
    const run = createCheckRun(withFindings(report, [
      { ...finding, id: "finding_secret", location: { kind: "line", path: `src/${secret}.ts`, line: 1 } },
      { ...finding, id: "finding_command", location: { kind: "line", path: "src/##[error]x.ts", line: 1 } },
    ]), "advisory");

    expect(JSON.stringify(run)).not.toContain(secret);
    expect(JSON.stringify(run)).not.toContain("##[");
    expect(run.output.annotations).toEqual([]);
    expect(run.output.summary).toContain("finding_secret");
    expect(run.output.summary).toContain("finding_command");
  });

  it("does not publish a credential that an invalid snapshot contains", async () => {
    const secret = "ghp_" + "a1B2".repeat(9);
    const directory = await mkdtemp(join(tmpdir(), "openmembrane-check-"));
    try {
      const snapshot = join(directory, "gate.json");
      const valid = JSON.parse(await readFile(join(fixtures, "evaluation.json"), "utf8")) as Record<string, unknown>;
      await writeFile(snapshot, JSON.stringify({ ...valid, [secret]: true }));
      const report = await violating(snapshot);

      expect(JSON.stringify(report.baseline)).toContain(secret);
      const run = JSON.stringify(createCheckRun(report, "advisory"));
      expect(run).toContain("baseline_invalid");
      expect(run).not.toContain(secret);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["````", "`".repeat(70_000)])("does not let text from the change leave the code block", async (ticks) => {
    const report = await violating();
    const [finding] = report.evaluation.findings;
    if (!finding) throw new Error("The fixture has no finding.");
    const { summary } = createCheckRun(withFindings(report, [
      { ...finding, location: { kind: "file", path: `a${ticks}@octo/team` } },
    ]), "advisory").output;

    const fence = /^(`{3,})text$/m.exec(summary)?.[1] ?? "";
    expect(summary.length).toBeLessThan(65_535);
    expect(summary.split("\n").filter((line) => line === fence)).toHaveLength(1);
    expect(summary.slice(summary.indexOf(fence) + fence.length, -fence.length)).not.toContain(fence);
  });
});

describe("publishing a GitHub check", () => {
  it("publishes once, and again only when the result changed", async () => {
    const calls = stubGitHub();
    const report = await violating();

    expect(await publishGitHubCheck(report, "advisory", env)).toBe("published");
    expect(await publishGitHubCheck(report, "advisory", env)).toBe("unchanged");
    expect(await publishGitHubCheck(report, "required", env)).toBe("published");
    expect(await publishGitHubCheck(report, "advisory", env)).toBe("published");

    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.body?.conclusion)).toEqual(["neutral", "failure", "neutral"]);
    expect(posts[0]).toMatchObject({
      url: "https://api.github.com/repos/octo/app/check-runs", headers: { authorization: "Bearer dummy-token" },
    });
    const lookup = new URL(calls[0]?.url ?? "");
    expect(lookup.pathname).toBe(`/repos/octo/app/commits/${head}/check-runs`);
    expect(lookup.searchParams.get("check_name")).toBe(GITHUB_CHECK_NAME);
  });

  it.each([
    ["GET", 403, "checks: write"], ["POST", 403, "checks: write"], ["POST", 422, "status 422"], ["GET", 500, "status 500"],
  ])("reports a %s refused with status %i without retrying or quoting the response", async (method, status, message) => {
    const calls = stubGitHub([], (used) => used === method ? new Response("private answer", { status }) : undefined);
    const error = await publishGitHubCheck(await violating(), "required", env).catch((reason: unknown) => reason);

    expect(String(error)).toContain(message);
    expect(String(error)).not.toMatch(/private answer|dummy-token/);
    expect(calls.filter((call) => call.method === method)).toHaveLength(1);
  });

  it("says that the check may exist when the answer to publishing is lost", async () => {
    stubGitHub([], (method) => { if (method === "POST") throw new Error("socket dummy-token"); return undefined; });
    const error = await publishGitHubCheck(await violating(), "required", env).catch((reason: unknown) => reason);
    expect(String(error)).toContain("may exist anyway");
    expect(String(error)).not.toContain("dummy-token");
  });

  it("does not take an unusable list of check runs for an empty one", async () => {
    const calls = stubGitHub([], () => Response.json({ message: "odd" }));
    await expect(publishGitHubCheck(await violating(), "required", env)).rejects.toThrow("unexpected list");
    expect(calls).toHaveLength(1);
  });

  it.each([
    [{ GITHUB_TOKEN: "" }, "GITHUB_TOKEN"], [{ GITHUB_REPOSITORY: "octo/app/../other" }, "GITHUB_REPOSITORY"],
    [{ GITHUB_API_URL: "https://ghe.example.com/api/v3" }, "GitHub.com"],
  ])("sends nothing with an unusable environment", async (override, message) => {
    const calls = stubGitHub();
    await expect(publishGitHubCheck(await violating(), "advisory", { ...env, ...override })).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });
});

describe("check-pr --github-check", () => {
  const command = { command: "check-pr", base: "HEAD", output: "json", githubCheck: "required" } as const;

  it("fails the job in required mode only, and in both modes if the check was not published", async () => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);

    // This repository has no snapshot, which a required check must not treat as a pass.
    const calls = stubGitHub();
    expect(await runCheckPr({ ...command, githubCheck: "advisory" })).toEqual({ exitCode: 0 });
    expect(await runCheckPr(command)).toEqual({ exitCode: 5 });
    expect(calls.at(-1)?.body).toMatchObject({ conclusion: "failure", output: { title: "Unable to evaluate; this is not a pass" } });

    stubGitHub([], () => new Response("", { status: 403 }));
    expect(await runCheckPr({ ...command, githubCheck: "advisory" })).toMatchObject({ exitCode: 1, error: { code: "GITHUB_CHECK_NOT_PUBLISHED" } });
    expect(stdout.mock.calls.every(([text]) => (JSON.parse(String(text)) as CheckPrReport).status === "unable_to_evaluate")).toBe(true);
    expect(stdout).toHaveBeenCalledTimes(3);
  }, 30_000);
});
