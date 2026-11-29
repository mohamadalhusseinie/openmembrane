import { resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { OpenMembraneError, SecretDetector } from "@openmembrane/core";
import type { MemorySource } from "@openmembrane/core";
import type { CommandRunner, CommandResult } from "./collaboration/GitHubCli";

type Evidence = NonNullable<MemorySource["repository"]>;
const shaPattern = /^[a-f0-9]{40,64}$/;
export const repositoryScanLimits = { files: 100, fileBytes: 64 * 1024, totalBytes: 1024 * 1024, treeBytes: 16 * 1024 * 1024 } as const;

function eligible(path: string): boolean {
  if (new SecretDetector().containsSecretInAnyCase(path)) return false;
  if (/(^|\/)(?:\.git|\.openmembrane|node_modules|vendor|dist|build|coverage|generated)(\/|$)/i.test(path)) return false;
  if (/(?:^|\/)(?:\.env[^/]*|[^/]*(?:credential|secret|private[-_]?key)[^/]*)$/i.test(path)) return false;
  if (/(?:\.min\.[^/]+|\.lock|lock\.json|lock\.yaml|lock\.yml)$/i.test(path)) return false;
  if (/(?:^|\/)npm-shrinkwrap\.json$/i.test(path)) return false;
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|sql|prisma|graphql|gql|vue|svelte|html|css|scss|json|ya?ml|toml|xml|md|mdx|sh|ps1|tf)$/i.test(path) ||
    /(?:^|\/)(?:Dockerfile|Makefile|Gemfile|CMakeLists\.txt)$/i.test(path);
}

export class RepositoryScanner {
  constructor(private readonly root: string, private readonly runner: CommandRunner) {}

  run(executable: string, args: readonly string[]): Promise<CommandResult> {
    return this.runner.run({ executable, args, cwd: this.root, timeoutMs: 30_000 });
  }

  async snapshot(): Promise<string | undefined> {
    const top = await this.run("git", ["rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0) return undefined;
    const [gitRoot, projectRoot] = await Promise.all([realpath(resolve(top.stdout.trim())), realpath(resolve(this.root))]);
    const normalize = (path: string): string => process.platform === "win32" ? path.toLowerCase() : path;
    if (normalize(gitRoot) !== normalize(projectRoot)) return undefined;
    const head = await this.run("git", ["rev-parse", "--verify", "HEAD^{commit}"]);
    return head.exitCode === 0 && shaPattern.test(head.stdout.trim()) ? head.stdout.trim() : undefined;
  }

  async files(snapshot: string): Promise<{ paths: string[]; skipped: number }> {
    const result = await this.runner.run({
      executable: "git", args: ["ls-tree", "-r", "-l", "-z", snapshot], cwd: this.root,
      timeoutMs: 30_000, maxBufferBytes: repositoryScanLimits.treeBytes,
    });
    if (result.exitCode !== 0) throw scanError();
    const paths: string[] = [];
    let bytes = 0;
    let skipped = 0;
    for (const record of result.stdout.split("\0").filter(Boolean)) {
      const match = record.match(/^(\d+) blob ([a-f0-9]+)\s+(\d+)\t([\s\S]+)$/);
      const path = match?.[4];
      const size = Number(match?.[3]);
      if (!path || match?.[1] !== "100644" && match?.[1] !== "100755" ||
        !eligible(path) || size > repositoryScanLimits.fileBytes ||
        paths.length >= repositoryScanLimits.files || bytes + size > repositoryScanLimits.totalBytes) {
        skipped++;
        continue;
      }
      paths.push(path);
      bytes += size;
    }
    return { paths, skipped };
  }

  async read(snapshot: string, path: string): Promise<string | undefined> {
    const result = await this.run("git", ["show", `${snapshot}:${path}`]);
    if (result.exitCode !== 0) throw scanError();
    return result.stdout.includes("\0") ? undefined : result.stdout;
  }

  async history(snapshot: string, path: string, start: number, end: number): Promise<Pick<Evidence, "historyStatus" | "commits">> {
    const [blame, shallow] = await Promise.all([
      this.run("git", ["blame", "--root", "--line-porcelain", "-L", `${start},${end}`, snapshot, "--", path]),
      this.run("git", ["rev-parse", "--is-shallow-repository"]),
    ]);
    if (blame.exitCode !== 0 || shallow.exitCode !== 0) return { historyStatus: "unavailable", commits: [] };
    const commits = new Map<string, { sha: string; committedAt: string }>();
    let sha: string | undefined;
    for (const line of blame.stdout.split("\n")) {
      const header = line.match(/^([a-f0-9]{40,64}) \d+ \d+(?: \d+)?$/);
      if (header) sha = header[1];
      const time = line.match(/^committer-time (\d+)$/);
      if (sha && time) {
        const date = new Date(Number(time[1]) * 1000);
        if (!Number.isNaN(date.getTime())) commits.set(sha, { sha, committedAt: date.toISOString() });
      }
    }
    return {
      historyStatus: commits.size === 0 ? "unavailable" : shallow.stdout.trim() === "true" ? "shallow" : "available",
      commits: [...commits.values()],
    };
  }

  async pullRequests(sha: string): Promise<Pick<Evidence, "pullRequests" | "pullRequestStatus">> {
    const remote = await this.run("git", ["remote", "get-url", "origin"]);
    const match = remote.stdout.trim().match(/^(?:https:\/\/|ssh:\/\/git@|git@)([a-z0-9.-]+)(?:\/|:)([a-z0-9_.-]+)\/([a-z0-9_.-]+?)(?:\.git)?$/i);
    if (remote.exitCode !== 0 || !match) return { pullRequests: [], pullRequestStatus: "unavailable" };
    const [, host, owner, repo] = match;
    const result = await this.run("gh", ["api", "--hostname", host!, `repos/${owner}/${repo}/commits/${sha}/pulls?per_page=100`]);
    if (result.exitCode !== 0) return { pullRequests: [], pullRequestStatus: "unavailable" };
    let rows: unknown;
    try { rows = JSON.parse(result.stdout); } catch { return { pullRequests: [], pullRequestStatus: "unavailable" }; }
    if (!Array.isArray(rows) || rows.length === 100) return { pullRequests: [], pullRequestStatus: "unavailable" };
    const pullRequests: Evidence["pullRequests"] = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) return { pullRequests: [], pullRequestStatus: "unavailable" };
      const pr = row as Record<string, unknown>;
      if (pr.merged_at === null) continue;
      if (!Number.isSafeInteger(pr.number) || Number(pr.number) < 1 || typeof pr.html_url !== "string" ||
        pr.html_url !== `https://${host}/${owner}/${repo}/pull/${pr.number}` ||
        typeof pr.merged_at !== "string" || Number.isNaN(Date.parse(pr.merged_at))) {
        return { pullRequests: [], pullRequestStatus: "unavailable" };
      }
      pullRequests.push({ number: Number(pr.number), url: pr.html_url, mergedAt: pr.merged_at });
    }
    return { pullRequests, pullRequestStatus: "resolved" };
  }
}

function scanError(): OpenMembraneError {
  return new OpenMembraneError({ code: "VALIDATION_ERROR", message: "Could not read the committed repository snapshot. Verify Git access and retry." });
}
