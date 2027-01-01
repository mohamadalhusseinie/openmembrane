import { execFile, type ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import { hardenedGitOptions, hasNoNestedRepository, hasOnlySafeGitSettings, hasSafeCheckoutLayout } from "./checkoutSafety";

/** Time limits for each `gh` and `git` command, so an unresponsive one cannot block a project indefinitely. */
export const githubCommandTimeoutsMs = { default: 30_000, transfer: 60_000, clone: 120_000 } as const;

/** Reported when a command was stopped because it reached its time limit. */
export const commandTimedOutErrorCode = "ETIMEDOUT";

/** Reported instead of running Git when a memory checkout contains settings or files OpenMembrane does not trust. */
export const untrustedCheckoutErrorCode = "UNTRUSTED_CHECKOUT";

export interface Command {
  executable: string;
  args: readonly string[];
  cwd?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
  /** Text for the standard input, for values that can exceed the length limit of a command line. */
  input?: string;
  /** Variables merged over the runner's base environment for this command only. */
  env?: Readonly<Record<string, string>>;
  /** Marks Git commands for a memory checkout. The runner hardens them and verifies an existing checkout first. */
  memoryCheckout?: {
    path?: string;
    /** The command reads committed objects by name, so files in the working tree cannot affect it. */
    objectsOnly?: true;
    /** Git keeps the mode of a committed symlink when it stages the regular file that replaced it, unless told otherwise. */
    recordFileTypes?: true;
  };
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export interface CommandRunner {
  run(command: Command): Promise<CommandResult>;
}

export interface GitHubRepositoryView {
  nameWithOwner: string;
  isPrivate: boolean;
  defaultBranchRef: { name: string } | null;
  url: string;
}

export interface PullRequestInput {
  repository: string;
  base: string;
  head: string;
  title: string;
  body: string;
}

export interface GitHubPullRequestView {
  number: string;
  url: string;
  body: string;
}

export class GitHubCli {
  private readonly runner: CommandRunner;

  constructor(runner: CommandRunner = new ExecFileCommandRunner(), private readonly projectRoot?: string) {
    this.runner = runner;
  }

  version(): Promise<CommandResult> {
    return this.runGh(["--version"]);
  }

  authStatus(host: string): Promise<CommandResult> {
    return this.runGh(["auth", "status", "--hostname", host]);
  }

  repositoryView(repository: string): Promise<CommandResult> {
    return this.runGh(["repo", "view", repository, "--json", "nameWithOwner,isPrivate,defaultBranchRef,url"]);
  }

  repositoryAccessView(repository: string): Promise<CommandResult> {
    return this.runGh(["repo", "view", repository, "--json", "nameWithOwner,isPrivate,isArchived,isEmpty,viewerPermission,defaultBranchRef,url"]);
  }

  repositoryFile(repository: string, path: string): Promise<CommandResult> {
    return this.runGh(["api", "--hostname", "github.com", `repos/${repository}/contents/${path}`, "-H", "Accept: application/vnd.github.raw"]);
  }

  viewer(): Promise<CommandResult> {
    return this.runGh(["api", "--hostname", "github.com", "user", "--jq", ".login"]);
  }

  listViewerRepositories(page: number, perPage: number): Promise<CommandResult> {
    return this.runGh([
      "api", "--hostname", "github.com", "--method", "GET", "user/repos", "-f", `per_page=${perPage}`, "-f", `page=${page}`,
      "-f", "affiliation=owner,collaborator,organization_member", "-f", "sort=updated",
    ]);
  }

  gitVersion(): Promise<CommandResult> {
    return this.runGit(["--version"]);
  }

  inspectPullRequest(repository: string, number: string): Promise<CommandResult> {
    return this.runGh(["pr", "view", number, "--repo", repository, "--json", "number,url,state,mergedAt,mergeCommit,closedAt,reviewDecision,mergeable"]);
  }

  pullRequestBody(repository: string, number: string): Promise<CommandResult> {
    return this.runGh(["pr", "view", number, "--repo", repository, "--json", "body"]);
  }

  pullRequestCommits(host: string, repository: string, number: string): Promise<CommandResult> {
    return this.runGh(["api", "--hostname", host, "--paginate", `repos/${repository}/pulls/${number}/commits`, "--jq", ".[].sha"]);
  }

  /** `gh pr view` cannot report who closed a pull request, so this asks the API. */
  pullRequestCloser(host: string, repository: string, number: string): Promise<CommandResult> {
    return this.runGh(["api", "--hostname", host, `repos/${repository}/issues/${number}`, "--jq", ".closed_by.login"]);
  }

  createPullRequest(input: PullRequestInput): Promise<CommandResult> {
    return this.runGh([
      "pr", "create", "--repo", input.repository, "--base", input.base, "--head", input.head,
      "--title", input.title, "--body", input.body,
    ]);
  }

  updatePullRequest(input: PullRequestInput & { number: string }): Promise<CommandResult> {
    return this.runGh([
      "pr", "edit", input.number, "--repo", input.repository, "--base", input.base,
      "--title", input.title, "--body-file", "-",
    ], input.body);
  }

  listPullRequests(repository: string, branch: string, state: "open" | "all"): Promise<CommandResult> {
    return this.runGh([
      "pr", "list", "--repo", repository, "--head", branch, "--state", state, "--json", "number,url,body",
    ]);
  }

  clone(repositoryUrl: string, checkoutPath: string): Promise<CommandResult> {
    return this.runGit(["clone", "--origin", "origin", "--no-recurse-submodules", repositoryUrl, checkoutPath], {}, githubCommandTimeoutsMs.clone);
  }

  remoteUrl(checkoutPath: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["remote", "get-url", "origin"]);
  }

  remoteRefs(checkoutPath: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["ls-remote", "--refs", "origin"], {}, githubCommandTimeoutsMs.transfer);
  }

  showRemoteFile(checkoutPath: string, branch: string, path: string, timeoutMs?: number): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["show", `origin/${branch}:${path}`], { objectsOnly: true }, timeoutMs);
  }

  /** Discards what an interrupted publication left in the checkout, which would otherwise block the switch. */
  checkoutBranch(checkoutPath: string, branch: string, startPoint: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["checkout", "--force", "-B", branch, startPoint]);
  }

  /** Includes ignored files: another branch may not ignore them, and adding the folder would then publish them. */
  removeUntrackedOpenMembraneFiles(checkoutPath: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["clean", "--force", "-d", "-x", "--quiet", "--", ".openmembrane"]);
  }

  /** Git refuses to start a branch that exists locally. Deleting a missing branch succeeds. */
  deleteLocalBranch(checkoutPath: string, branch: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["update-ref", "-d", `refs/heads/${branch}`]);
  }

  /** Starts a merge that the next commit completes. The files of the current branch stay unchanged. */
  startMerge(checkoutPath: string, branch: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["merge", "--no-commit", "--no-ff", "--strategy=ours", `origin/${branch}`]);
  }

  /** Replaces all files with those of a remote branch, without ending a started merge. */
  takeRemoteFiles(checkoutPath: string, branch: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["read-tree", "--reset", "-u", `origin/${branch}`]);
  }

  mergeBase(checkoutPath: string, first: string, second: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["merge-base", first, second], { objectsOnly: true });
  }

  changedPaths(checkoutPath: string, fromCommit: string, toCommit: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["diff", "--name-only", "--no-renames", "-z", fromCommit, toCommit], { objectsOnly: true });
  }

  showFile(checkoutPath: string, revision: string, path: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["show", `${revision}:${path}`], { objectsOnly: true });
  }

  /** Hash and subject of the commits on HEAD that the given remote branch does not have, newest first. */
  commitsSince(checkoutPath: string, branch: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, [
      "log", "--topo-order", "--format=%H %s", "--no-show-signature", `origin/${branch}..HEAD`, "--",
    ], { objectsOnly: true });
  }

  /** Mode, type, object hash and path of each memory file, separated by NUL. */
  memoryFiles(checkoutPath: string, revision: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["ls-tree", "-r", "-z", revision, "--", ".openmembrane/memories/"], { objectsOnly: true });
  }

  checkoutOrphanBranch(checkoutPath: string, branch: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["checkout", "--orphan", branch]);
  }

  /** An orphan branch starts with everything that was staged before. */
  clearIndex(checkoutPath: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["read-tree", "--empty"]);
  }

  /** A rewritten branch is refused unless the caller checks its content. */
  fetchBranch(checkoutPath: string, branch: string, { rewritten = false } = {}): Promise<CommandResult> {
    return this.runCheckoutGit(
      checkoutPath,
      ["fetch", "origin", `${rewritten ? "+" : ""}refs/heads/${branch}:refs/remotes/origin/${branch}`],
      {},
      githubCommandTimeoutsMs.transfer,
    );
  }

  fetchDefaultBranch(checkoutPath: string, branch: string): Promise<CommandResult> {
    return this.fetchBranch(checkoutPath, branch);
  }

  defaultBranchCommit(checkoutPath: string, branch: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["rev-parse", `origin/${branch}`], { objectsOnly: true });
  }

  changedFiles(checkoutPath: string, fromCommit: string, toCommit: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, [
      "diff", "--name-status", fromCommit, toCommit, "--",
      ".openmembrane/manifest.json", ".openmembrane/memories",
    ], { objectsOnly: true });
  }

  headCommit(checkoutPath: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["rev-parse", "HEAD"], { objectsOnly: true });
  }

  isAncestor(checkoutPath: string, ancestor: string, commit: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["merge-base", "--is-ancestor", ancestor, commit], { objectsOnly: true });
  }

  /** Forced, because the user's own ignore rules must not leave a file out. */
  addOpenMembraneFiles(checkoutPath: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["add", "--force", "--", ".openmembrane"], { recordFileTypes: true });
  }

  commit(checkoutPath: string, message: string, options: { allowEmpty?: boolean } = {}): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["commit", ...(options.allowEmpty ? ["--allow-empty"] : []), "-m", message]);
  }

  pushBranch(checkoutPath: string, branch: string): Promise<CommandResult> {
    return this.runCheckoutGit(checkoutPath, ["push", "origin", `HEAD:refs/heads/${branch}`], {}, githubCommandTimeoutsMs.transfer);
  }

  /** Pushes only if the branch is still at the given commit, so that it does not restore what was deleted or reset meanwhile. */
  pushBranchFrom(checkoutPath: string, branch: string, expectedCommit: string): Promise<CommandResult> {
    return this.runCheckoutGit(
      checkoutPath,
      ["push", `--force-with-lease=refs/heads/${branch}:${expectedCommit}`, "origin", `HEAD:refs/heads/${branch}`],
      {},
      githubCommandTimeoutsMs.transfer,
    );
  }

  private runGh(args: readonly string[], input?: string): Promise<CommandResult> {
    return this.runner.run({
      executable: "gh",
      args,
      ...(input === undefined ? {} : { input }),
      timeoutMs: githubCommandTimeoutsMs.default,
      ...(this.projectRoot === undefined ? {} : { cwd: this.projectRoot }),
    });
  }

  private runCheckoutGit(
    checkoutPath: string,
    args: readonly string[],
    options: Omit<NonNullable<Command["memoryCheckout"]>, "path"> = {},
    timeoutMs?: number,
  ): Promise<CommandResult> {
    return this.runGit(["-C", checkoutPath, ...args], { path: checkoutPath, ...options }, timeoutMs);
  }

  private runGit(
    args: readonly string[],
    memoryCheckout?: Command["memoryCheckout"],
    timeoutMs: number = githubCommandTimeoutsMs.default,
  ): Promise<CommandResult> {
    return this.runner.run({
      executable: "git",
      args,
      timeoutMs,
      ...(this.projectRoot === undefined ? {} : { cwd: this.projectRoot }),
      ...(memoryCheckout === undefined ? {} : { memoryCheckout }),
    });
  }
}

export class ExecFileCommandRunner implements CommandRunner {
  constructor(private readonly environment?: () => NodeJS.ProcessEnv) {}

  async run(command: Command): Promise<CommandResult> {
    if (command.memoryCheckout === undefined) return this.execute(command);
    const { path, objectsOnly, recordFileTypes } = command.memoryCheckout;
    if (path === undefined) return this.execute({ ...command, args: [...hardenedGitOptions, ...command.args] });

    const startedAt = performance.now();
    const checkoutPath = resolve(path);
    const gitDirectory = join(checkoutPath, ".git");
    if (!await hasSafeCheckoutLayout(checkoutPath)) return untrustedCheckout();
    if (objectsOnly !== true && !await hasNoNestedRepository(checkoutPath)) return untrustedCheckout();
    // Reading one named file does not follow its includes or apply its settings.
    const settings = await this.execute({
      executable: "git",
      args: ["config", "--file", join(gitDirectory, "config"), "--list", "-z"],
      ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
      ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
    });
    if (settings.errorCode === commandTimedOutErrorCode) return settings;
    if (settings.exitCode !== 0 || !hasOnlySafeGitSettings(settings.stdout)) return untrustedCheckout();
    // The time limit covers the settings check and the command together.
    const remainingMs = command.timeoutMs === undefined ? undefined : command.timeoutMs - (performance.now() - startedAt);
    if (remainingMs !== undefined && remainingMs <= 0) return { exitCode: -1, stdout: "", stderr: "", errorCode: commandTimedOutErrorCode };
    return this.execute({
      ...command,
      ...(remainingMs === undefined ? {} : { timeoutMs: remainingMs }),
      args: [
        `--git-dir=${gitDirectory}`,
        `--work-tree=${checkoutPath}`,
        ...hardenedGitOptions,
        ...(recordFileTypes === true ? ["-c", "core.symlinks=true"] : []),
        ...command.args,
      ],
    });
  }

  private execute(command: Command): Promise<CommandResult> {
    return new Promise((resolveResult) => {
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      const child = execFile(command.executable, [...command.args], {
        ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
        ...(this.environment === undefined && command.env === undefined ? {} : {
          env: { ...(this.environment?.() ?? process.env), ...command.env },
        }),
        encoding: "utf8",
        shell: false,
        windowsHide: true,
        ...(command.maxBufferBytes === undefined ? {} : { maxBuffer: command.maxBufferBytes }),
      }, (error, stdout, stderr) => {
        clearTimeout(timer);
        if (error === null) {
          resolveResult({ exitCode: 0, stdout, stderr });
          return;
        }
        const errorCode = timedOut ? commandTimedOutErrorCode : typeof error.code === "string" ? error.code : undefined;
        resolveResult({
          exitCode: !timedOut && typeof error.code === "number" ? error.code : -1,
          stdout,
          stderr,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      });
      if (command.input !== undefined) {
        // A command that ends without reading its input reports the reason through its exit code.
        child.stdin?.on("error", () => {});
        child.stdin?.end(command.input);
      }
      if (command.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          stopProcess(child);
        }, command.timeoutMs);
      }
    });
  }
}

function stopProcess(child: ChildProcess): void {
  const stop = (): void => {
    child.kill();
    // A surviving descendant can hold the pipes open, which would keep the caller waiting.
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  if (process.platform !== "win32" || child.pid === undefined) {
    stop();
    return;
  }
  // Windows does not stop child processes with their parent, so a timed-out `git push` could still finish.
  const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 }, stop);
}

function untrustedCheckout(): CommandResult {
  return { exitCode: -1, stdout: "", stderr: "", errorCode: untrustedCheckoutErrorCode };
}
