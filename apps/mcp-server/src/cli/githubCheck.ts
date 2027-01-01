import { createHash } from "node:crypto";
import type { KnowledgeGateFinding } from "@openmembrane/core";
import { byUrgency, describeWaiver, formatCheckPrText, hasSecret } from "./checkPr";
import type { CheckPrReport, CheckPrStatus } from "./checkPr";
import type { GitHubCheckMode } from "./parseArgs";
import { printable } from "./reportText";

export const GITHUB_CHECK_NAME = "OpenMembrane knowledge check";

const apiUrl = "https://api.github.com";
const timeoutMs = 30_000;
/** GitHub accepts this many annotations per request; further requests could only add to them, not replace them. */
const maxAnnotations = 50;
/** GitHub rejects a summary of more than 65,535 bytes. */
const maxSummaryBytes = 60_000;
const maxAnnotationCharacters = 4_000;

type Conclusion = "success" | "neutral" | "failure";

const conclusions: Readonly<Record<GitHubCheckMode, Readonly<Record<CheckPrStatus, Conclusion>>>> = {
  advisory: {
    clean: "success", advisory: "neutral", advisory_incomplete: "neutral", violation: "neutral", unable_to_evaluate: "neutral",
  },
  required: {
    clean: "success", advisory: "neutral", advisory_incomplete: "neutral", violation: "failure", unable_to_evaluate: "failure",
  },
};

const titles: Readonly<Record<CheckPrStatus, string>> = {
  clean: "No violations",
  advisory: "Findings to read, none blocking",
  advisory_incomplete: "No violations; some advisory rules were not evaluated",
  violation: "Enforceable rule violated",
  unable_to_evaluate: "Unable to evaluate; this is not a pass",
};

export interface GitHubCheckRun {
  readonly name: string;
  readonly head_sha: string;
  readonly status: "completed";
  readonly conclusion: Conclusion;
  readonly external_id: string;
  readonly output: { readonly title: string; readonly summary: string; readonly annotations: readonly GitHubAnnotation[] };
}

interface GitHubAnnotation {
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly annotation_level: "failure" | "warning" | "notice";
  readonly title: string;
  readonly message: string;
}

/** The message is safe to print: it never contains a response body, the token, or anything from the change. */
export class GitHubCheckError extends Error {}

export function createCheckRun(report: CheckPrReport, mode: GitHubCheckMode): GitHubCheckRun {
  const head = report.comparison.head;
  if (!head) throw new GitHubCheckError("A GitHub check needs a head commit.");
  const { findings: count, waived } = report.metrics;
  const content = {
    name: GITHUB_CHECK_NAME,
    head_sha: head.revision,
    status: "completed" as const,
    conclusion: conclusions[mode][report.status],
    output: {
      title: titles[report.status] + (count > 0 ? ` (${count} finding${count === 1 ? "" : "s"}${waived > 0 ? `, ${waived} waived` : ""})` : ""),
      summary: `Mode: ${mode}. Judged by the rules approved on the base commit.\n\n${fenced(formatCheckPrText(report))}`,
      annotations: annotate(report.evaluation.findings),
    },
  };
  // Identifies the result, so that a rerun with the same outcome does not add another check run.
  return { ...content, external_id: createHash("sha256").update(JSON.stringify(content)).digest("hex") };
}

/**
 * Errors first, so the limit never hides why the check failed. Findings without a changed line, or in a file
 * whose name cannot be shown as it is, stay in the summary.
 */
function annotate(findings: readonly KnowledgeGateFinding[]): GitHubAnnotation[] {
  return [...findings]
    .sort(byUrgency)
    .flatMap(({ location, ...finding }) => location.kind !== "line" || location.path !== printable(location.path) || hasSecret(location.path) ? [] : [{
      path: location.path,
      start_line: location.line,
      end_line: location.line,
      annotation_level: finding.waiver ? "notice" as const : finding.severity === "error" ? "failure" as const : "warning" as const,
      title: truncate(printable(`${finding.ruleId} revision ${finding.ruleRevision} (${finding.level})`), 255),
      message: truncate([
        finding.rationale, `Evidence: ${finding.evidence}`, `Remediation: ${finding.remediation}`, `Finding: ${finding.id}`,
        ...describeWaiver(finding),
      ].map(printable).join("\n"), maxAnnotationCharacters),
    }])
    .slice(0, maxAnnotations);
}

/** File names and rule text must not become Markdown, links, or mentions, so the fence outlasts any backticks inside. */
function fenced(text: string): string {
  const content = truncateBytes(text, maxSummaryBytes);
  const longest = Math.max(2, ...[...content.matchAll(/`+/g)].map(([run]) => run.length));
  // A huge run of backticks would otherwise push the fences past the limit.
  if (longest > 100) return fenced(content.replace(/`+/g, "'"));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${content}\n${fence}`;
}

const notice = "... (truncated)";

function truncateBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  // A character cut in half decodes to a replacement character.
  return bytes.length <= maxBytes ? text : bytes.subarray(0, maxBytes - notice.length).toString("utf8").replace(/\ufffd$/, "") + notice;
}

function truncate(text: string, maxCharacters: number): string {
  return text.length <= maxCharacters ? text : text.slice(0, maxCharacters - notice.length).replace(/[\ud800-\udbff]$/, "") + notice;
}

/**
 * Publishes the result as one completed check run on the head commit. An existing run is not updated, because
 * GitHub adds annotations on update instead of replacing them; it shows only the newest run of a name.
 */
export async function publishGitHubCheck(
  report: CheckPrReport, mode: GitHubCheckMode, env: NodeJS.ProcessEnv = process.env
): Promise<"published" | "unchanged"> {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository, GITHUB_API_URL: configuredApi } = env;
  if (configuredApi && configuredApi.replace(/\/+$/, "") !== apiUrl) throw new GitHubCheckError("Only GitHub.com is supported.");
  if (!token) throw new GitHubCheckError("GITHUB_TOKEN is not set. Pass it to this step from `github.token`.");
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new GitHubCheckError("GITHUB_REPOSITORY must be set to owner/name.");
  const run = createCheckRun(report, mode);
  const runs = `${apiUrl}/repos/${repository}/check-runs`;

  const query = new URLSearchParams({ check_name: run.name, filter: "latest", per_page: "100" });
  const existing = await request(`${apiUrl}/repos/${repository}/commits/${run.head_sha}/check-runs?${query}`, token);
  if (latestExternalId(existing) === run.external_id) return "unchanged";
  // Not retried: after an unclear failure the run may exist, and a rerun finds it.
  await request(runs, token, run);
  return "published";
}

function latestExternalId(response: unknown): unknown {
  const runs = (response as { check_runs?: unknown } | null)?.check_runs;
  if (!Array.isArray(runs)) throw new GitHubCheckError("GitHub returned an unexpected list of check runs.");
  const latest = (runs as { id?: unknown; external_id?: unknown }[])
    .reduce<{ id: number; externalId?: unknown }>((newest, run) =>
      typeof run?.id === "number" && run.id > newest.id ? { id: run.id, externalId: run.external_id } : newest, { id: -1 });
  return latest.externalId;
}

async function request(url: string, token: string, body?: GitHubCheckRun): Promise<unknown> {
  const action = body ? "create the check run" : "read existing check runs";
  let response: Response;
  try {
    response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: {
        accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "openmembrane",
        "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) return body ? undefined : await response.json();
  } catch {
    throw new GitHubCheckError(`Could not ${action}: GitHub did not give a usable answer.${body ? " It may exist anyway; rerun the job to make sure." : ""}`);
  }
  const hint = response.status === 401 || response.status === 403 || response.status === 404
    ? " The job needs the permission `checks: write`, which pull requests from forks do not get in a `pull_request` workflow."
    : "";
  throw new GitHubCheckError(`Could not ${action}: GitHub answered with status ${response.status}.${hint}`);
}
