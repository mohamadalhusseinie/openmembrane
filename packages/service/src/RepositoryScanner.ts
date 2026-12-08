import { isAbsolute, relative, resolve, sep } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { OpenMembraneError, SecretDetector } from "@openmembrane/core";
import type { MemorySource } from "@openmembrane/core";
import { readBoundedFile } from "./boundedFileRead";
import type { Command, CommandRunner, CommandResult } from "./collaboration/GitHubCli";

type Evidence = NonNullable<MemorySource["repository"]>;
const shaPattern = /^[a-f0-9]{40,64}$/;
// File digests bind previews to scans and are persisted with run state. Keying them with a per-process
// secret that is never stored keeps them from acting as an offline oracle for redacted secrets.
const contentDigestKey = randomBytes(32);
const contentDigest = (content: string | Buffer): string => createHmac("sha256", contentDigestKey).update(content).digest("hex");
const gitBlobId = (content: Buffer, objectId: string): string =>
  createHash(objectId.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
// Compare raw bytes (and their LF form, for autocrlf checkouts) with the snapshot blob in-process:
// `git status` would run repository-configured clean/process filters to hash modified files.
const matchesBlob = (content: Buffer, objectId: string | undefined): boolean => {
  if (!objectId) return false;
  if (gitBlobId(content, objectId) === objectId) return true;
  const normalized = Buffer.from(content.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
  return normalized.length !== content.length && gitBlobId(normalized, objectId) === objectId;
};
export const repositoryScanLimits = { files: 100, fileBytes: 64 * 1024, totalBytes: 1024 * 1024, treeBytes: 16 * 1024 * 1024 } as const;
export interface RepositoryPreviewFile {
  path: string;
  size: number;
  contentHash: string;
  tracked: boolean;
  modified: boolean;
  category: string;
}

export interface RepositoryWorkingFile extends RepositoryPreviewFile {
  content: string;
}

export function eligible(path: string): boolean {
  if (new SecretDetector().containsSecretInAnyCase(path)) return false;
  if (/(^|\/)(?:\.git|\.openmembrane|node_modules|vendor|dist|build|coverage|generated)(\/|$)/i.test(path)) return false;
  if (/(?:^|\/)(?:\.env[^/]*|[^/]*(?:credential|secret|private[-_]?key)[^/]*)$/i.test(path)) return false;
  // Docker and Yarn store registry credentials (base64 `auth`, `npmAuthToken`) that secret detection cannot recognise.
  if (/(?:^|\/)(?:\.docker\/config\.json|\.yarnrc\.ya?ml)$/i.test(path)) return false;
  if (/(?:\.min\.[^/]+|\.lock|lock\.json|lock\.yaml|lock\.yml)$/i.test(path)) return false;
  if (/(?:^|\/)npm-shrinkwrap\.json$/i.test(path)) return false;
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|sql|prisma|graphql|gql|vue|svelte|html|css|scss|json|ya?ml|toml|xml|md|mdx|sh|ps1|tf)$/i.test(path) ||
    /(?:^|\/)(?:Dockerfile|Makefile|Gemfile|CMakeLists\.txt)$/i.test(path);
}

export class RepositoryScanner {
  private storagePrefix: Promise<string | undefined> | undefined;

  /** `storageDir` is excluded from discovery and reads when it lies inside the project root. */
  constructor(private readonly root: string, private readonly runner: CommandRunner, private readonly storageDir?: string) {}

  run(executable: string, args: readonly string[]): Promise<CommandResult> {
    return this.exec({ executable, args, cwd: this.root, timeoutMs: 30_000 });
  }

  // Partial clones fetch missing objects on demand. GIT_ALLOW_PROTOCOL takes precedence over every
  // protocol.* config (including per-protocol allowances), so an allowlist naming no real transport keeps
  // scans Git-local: no promisor remote, transport or credential helper is contacted, and missing objects
  // fail as unavailable. GIT_NO_LAZY_FETCH (Git 2.44+) and protocol.allow=never are defence in depth.
  // fsmonitor=false: ls-files would otherwise run a configured fsmonitor hook for an index with saved state.
  private exec(command: Command): Promise<CommandResult> {
    return this.runner.run(command.executable === "git" ? {
      ...command, args: ["-c", "protocol.allow=never", "-c", "core.fsmonitor=false", ...command.args],
      env: { ...command.env, GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1" },
    } : command);
  }

  private async allowed(): Promise<(path: string) => boolean> {
    this.storagePrefix ??= this.resolveStoragePrefix();
    const prefix = await this.storagePrefix;
    if (prefix === undefined) return eligible;
    // Storage at the project root means every path may be OpenMembrane data; scan nothing.
    if (prefix === "") return () => false;
    const fold = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
    const excluded = fold(prefix);
    return path => eligible(path) && fold(path) !== excluded && !fold(path).startsWith(`${excluded}/`);
  }

  private async resolveStoragePrefix(): Promise<string | undefined> {
    if (this.storageDir === undefined) return undefined;
    const storage = resolve(this.storageDir);
    const [root, canonicalStorage] = await Promise.all([
      realpath(resolve(this.root)).catch(() => resolve(this.root)),
      realpath(storage).catch(() => storage),
    ]);
    for (const [base, target] of [[root, canonicalStorage], [resolve(this.root), storage]] as const) {
      const rel = relative(base, target);
      if (rel === "") return "";
      if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel.split(sep).join("/");
    }
    return undefined;
  }

  async snapshot(): Promise<string | undefined> {
    const top = await this.run("git", ["rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0) return undefined;
    const [gitRoot, projectRoot] = await Promise.all([realpath(resolve(top.stdout.trim())), realpath(resolve(this.root))]);
    const rootRelative = relative(gitRoot, projectRoot);
    if (rootRelative === ".." || rootRelative.startsWith(`..${sep}`) || isAbsolute(rootRelative)) return undefined;
    const head = await this.run("git", ["rev-parse", "--verify", "HEAD^{commit}"]);
    return head.exitCode === 0 && shaPattern.test(head.stdout.trim()) ? head.stdout.trim() : undefined;
  }

  /** Explains why {@link snapshot} found no scannable Git repository for the project root. */
  async prerequisite(): Promise<"git_repository" | "initial_commit"> {
    const top = await this.run("git", ["rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0) return "git_repository";
    const [gitRoot, projectRoot] = await Promise.all([realpath(resolve(top.stdout.trim())), realpath(resolve(this.root))]);
    const rootRelative = relative(gitRoot, projectRoot);
    if (rootRelative === ".." || rootRelative.startsWith(`..${sep}`) || isAbsolute(rootRelative)) return "git_repository";
    return "initial_commit";
  }

  /**
   * Lists eligible files. Without `only`, at most 500 files are read and `omitted` counts further eligible
   * paths without reading them. With `only`, just those paths are read (no display cap) and `omitted`
   * counts the other eligible paths.
   */
  async previewFiles(
    snapshot: string,
    maxFileBytes = repositoryScanLimits.fileBytes,
    source: "snapshot" | "working_tree" = "working_tree",
    only?: ReadonlySet<string>,
  ): Promise<{ files: RepositoryPreviewFile[]; omitted: number }> {
    const skip = (path: string, count: number): boolean => only ? !only.has(path) : count >= 500;
    const isAllowed = await this.allowed();
    const top = await this.run("git", ["rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0) throw scanError();
    const gitRoot = await realpath(resolve(top.stdout.trim()));
    const projectRoot = await realpath(resolve(this.root));
    const prefix = relative(gitRoot, projectRoot).split(sep).filter(Boolean).join("/");
    if (source === "snapshot") {
      const tree = await this.exec({
        executable: "git", args: ["ls-tree", "-r", "-l", "-z", "--full-tree", snapshot], cwd: this.root,
        timeoutMs: 30_000, maxBufferBytes: repositoryScanLimits.treeBytes,
      });
      if (tree.exitCode !== 0) throw scanError();
      const files: RepositoryPreviewFile[] = [];
      let omitted = 0;
      for (const record of tree.stdout.split("\0").filter(Boolean)) {
        const match = record.match(/^(\d+) blob [a-f0-9]+\s+(\d+)\t([\s\S]+)$/);
        const repoPath = match?.[3];
        const path = prefix ? repoPath?.startsWith(`${prefix}/`) ? repoPath.slice(prefix.length + 1) : undefined : repoPath;
        const size = Number(match?.[2]);
        if (!path || match?.[1] !== "100644" && match?.[1] !== "100755" || !isAllowed(path) || size > maxFileBytes) continue;
        if (skip(path, files.length)) { omitted++; continue; }
        const content = await this.read(snapshot, path);
        if (content === undefined) continue;
        files.push({
          path, size: Buffer.byteLength(content, "utf8"),
          contentHash: contentDigest(content),
          tracked: true, modified: false, category: fileCategory(path),
        });
      }
      return { files, omitted };
    }
    const runList = async (args: string[]): Promise<string[]> => {
      const result = await this.exec({
        executable: "git", args, cwd: this.root, timeoutMs: 30_000,
        maxBufferBytes: repositoryScanLimits.treeBytes,
      });
      if (result.exitCode !== 0) throw scanError();
      return result.stdout.split("\0").filter(Boolean);
    };
    const [trackedPaths, untrackedPaths] = await Promise.all([
      runList(["ls-files", "--cached", "-z", "--full-name"]),
      runList(["ls-files", "--others", "--exclude-standard", "-z", "--full-name"]),
    ]);
    // ls-tree reads objects only; it never runs filters, hooks or fsmonitor.
    const snapshotBlobs = new Map((await runList(["ls-tree", "-r", "-z", "--full-tree", snapshot])).flatMap(record => {
      const match = record.match(/^\d+ blob ([a-f0-9]+)\t([\s\S]+)$/);
      return match ? [[match[2]!, match[1]!] as const] : [];
    }));
    const untracked = new Set(untrackedPaths);
    const files: RepositoryPreviewFile[] = [];
    let omitted = 0;
    const candidates = [...new Set([...trackedPaths, ...untrackedPaths])].sort();
    for (const repoPath of candidates) {
      const path = prefix ? repoPath.startsWith(`${prefix}/`) ? repoPath.slice(prefix.length + 1) : undefined : repoPath;
      if (!path || !isAllowed(path)) continue;
      if (skip(path, files.length)) {
        omitted++;
        continue;
      }
      const tracked = !untracked.has(repoPath);
      const file = await this.readWorkingFile(path, maxFileBytes, tracked, tracked ? snapshotBlobs.get(repoPath) ?? null : null);
      if (!file) continue;
      files.push({
        path, size: Buffer.byteLength(file.content, "utf8"), contentHash: file.contentHash,
        tracked, modified: file.modified, category: fileCategory(path),
      });
    }
    return { files, omitted };
  }

  async readWorkingFile(
    path: string,
    maxFileBytes = repositoryScanLimits.fileBytes,
    trackedHint?: boolean,
    snapshotBlobHint?: string | null,
    snapshot = "HEAD",
  ): Promise<RepositoryWorkingFile | undefined> {
    if (!(await this.allowed())(path) || path.includes("\0") || path.split(/[\\/]/).some(part => part === "." || part === "..")) return undefined;
    const root = await realpath(resolve(this.root));
    const fullPath = resolve(root, ...path.split("/"));
    const within = (candidate: string): boolean => {
      const rel = relative(root, candidate);
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    if (!within(fullPath)) return undefined;
    try {
      return await this.readContainedFile(path, root, fullPath, within, maxFileBytes, trackedHint, snapshotBlobHint, snapshot);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM" || code === "EIO") return undefined;
      throw error;
    }
  }

  private async readContainedFile(
    path: string,
    root: string,
    fullPath: string,
    within: (candidate: string) => boolean,
    maxFileBytes: number,
    trackedHint: boolean | undefined,
    snapshotBlobHint: string | null | undefined,
    snapshot: string,
  ): Promise<RepositoryWorkingFile | undefined> {
    let current = root;
    let component: Stats | undefined;
    for (const part of path.split("/")) {
      current = resolve(current, part);
      component = await lstat(current);
      if (component.isSymbolicLink()) return undefined;
    }
    if (!component?.isFile() || component.size > maxFileBytes) return undefined;
    const resolved = await realpath(fullPath);
    if (!within(resolved)) return undefined;
    const buffer = await readBoundedFile(fullPath, maxFileBytes, component);
    const afterRealpath = await realpath(fullPath);
    if (!buffer || !within(afterRealpath) || buffer.includes(0)) return undefined;
    const content = buffer.toString("utf8");
    // Selected paths are filenames, not patterns: `docs/[ab].md` must not match `docs/a.md`.
    const trackedResult = trackedHint === undefined
      ? await this.run("git", ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", path]) : undefined;
    const tracked = trackedHint ?? trackedResult?.exitCode === 0;
    if (!tracked && trackedHint === undefined) {
      // Ignore rules can change after preview, so recheck them before an untracked file is handed to extraction.
      // check-ignore rejects literal pathspecs; --no-index stops a glob-like name matching a tracked file instead.
      const ignored = await this.run("git", ["check-ignore", "-q", "--no-index", "--", path]);
      if (ignored.exitCode === 0) return undefined;
      if (ignored.exitCode !== 1) throw scanError();
    }
    let snapshotBlob = snapshotBlobHint ?? undefined;
    if (tracked && snapshotBlobHint === undefined) {
      const entry = await this.run("git", ["--literal-pathspecs", "ls-tree", "-z", snapshot, "--", path]);
      if (entry.exitCode !== 0) throw scanError();
      snapshotBlob = entry.stdout.match(/^\d+ blob ([a-f0-9]+)\t/)?.[1];
    }
    return {
      path, content, size: buffer.length,
      contentHash: contentDigest(buffer),
      tracked, modified: !tracked || !matchesBlob(buffer, snapshotBlob),
      category: fileCategory(path),
    };
  }

  async files(snapshot: string): Promise<{ paths: string[]; skipped: number }> {
    const result = await this.exec({
      executable: "git", args: ["ls-tree", "-r", "-l", "-z", "--full-tree", snapshot], cwd: this.root,
      timeoutMs: 30_000, maxBufferBytes: repositoryScanLimits.treeBytes,
    });
    if (result.exitCode !== 0) throw scanError();
    const paths: string[] = [];
    const root = await realpath(resolve(this.root));
    const top = await this.run("git", ["rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0) throw scanError();
    const gitRoot = await realpath(resolve(top.stdout.trim()));
    const prefix = relative(gitRoot, root).split(sep).filter(Boolean).join("/");
    const isAllowed = await this.allowed();
    let bytes = 0;
    let skipped = 0;
    for (const record of result.stdout.split("\0").filter(Boolean)) {
      const match = record.match(/^(\d+) blob ([a-f0-9]+)\s+(\d+)\t([\s\S]+)$/);
      const repoPath = match?.[4];
      const path = prefix ? repoPath?.startsWith(`${prefix}/`) ? repoPath.slice(prefix.length + 1) : undefined : repoPath;
      const size = Number(match?.[3]);
      if (!path || match?.[1] !== "100644" && match?.[1] !== "100755" ||
        !isAllowed(path) || size > repositoryScanLimits.fileBytes ||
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
    const top = await this.run("git", ["rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0) throw scanError();
    const gitRoot = await realpath(resolve(top.stdout.trim()));
    const projectRoot = await realpath(resolve(this.root));
    const projectPath = relative(gitRoot, projectRoot).split(sep).filter(Boolean).join("/");
    const repositoryPath = projectPath ? `${projectPath}/${path}` : path;
    // cat-file never applies textconv or other attribute-driven conversions.
    const result = await this.run("git", ["cat-file", "blob", `${snapshot}:${repositoryPath}`]);
    return result.exitCode !== 0 || result.stdout.includes("\0") ? undefined : result.stdout;
  }

  async history(snapshot: string, path: string, start: number, end: number): Promise<Pick<Evidence, "historyStatus" | "commits">> {
    const [blame, shallow] = await Promise.all([
      // --no-textconv: never run configured converters, and address the raw lines used as evidence.
      this.run("git", ["--literal-pathspecs", "blame", "--no-textconv", "--root", "--line-porcelain", "-L", `${start},${end}`, snapshot, "--", path]),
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

function fileCategory(path: string): string {
  const name = path.split("/").pop() ?? path;
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : name.toLowerCase();
  if (["md", "mdx"].includes(extension)) return "documentation";
  if (["json", "yaml", "yml", "toml", "xml", "tf"].includes(extension) ||
    ["dockerfile", "makefile", "gemfile", "cmakelists.txt"].includes(name.toLowerCase())) return "configuration";
  return "source";
}

function scanError(): OpenMembraneError {
  return new OpenMembraneError({ code: "VALIDATION_ERROR", message: "Could not read the repository files through Git. Verify Git access and retry." });
}
