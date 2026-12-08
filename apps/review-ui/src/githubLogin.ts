import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { daemonEnvironment } from "../../daemon/src/environment.js";

export const githubLoginCommand = "gh auth login --hostname github.com --web";
const loginArgs = ["gh", "auth", "login", "--hostname", "github.com", "--web"] as const;
// Terminal servers (gnome-terminal, Terminal.app) may start the shell with their own environment, so token
// variables gh honours are also cleared inside the launched command, not only in the spawn environment.
const ghTokenVariables = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;
const unixLoginArgs = ["env", ...ghTokenVariables.flatMap((name) => ["-u", name]), ...loginArgs] as const;
const unixLoginCommand = unixLoginArgs.join(" ");

export type GitHubLoginResult =
  | { readonly kind: "launched"; readonly command: string }
  | { readonly kind: "already_running"; readonly command: string }
  | { readonly kind: "manual"; readonly command: string };

export type Spawner = (command: string, args: readonly string[], options: SpawnOptions) => Promise<boolean>;

interface TerminalCandidate {
  readonly command: string;
  readonly args: readonly string[];
}

export function terminalCandidates(platform: NodeJS.Platform): readonly TerminalCandidate[] {
  if (platform === "win32") {
    // `start` opens a new console that inherits the filtered spawn environment.
    return [{ command: "cmd.exe", args: ["/d", "/c", "start", "\"\"", "cmd.exe", "/k", ...loginArgs] }];
  }
  if (platform === "darwin") {
    return [{ command: "osascript", args: ["-e", `tell application "Terminal" to do script "${unixLoginCommand}"`, "-e", "tell application \"Terminal\" to activate"] }];
  }
  return [
    { command: "x-terminal-emulator", args: ["-e", ...unixLoginArgs] },
    { command: "gnome-terminal", args: ["--", ...unixLoginArgs] },
    { command: "konsole", args: ["-e", ...unixLoginArgs] },
    { command: "xterm", args: ["-e", ...unixLoginArgs] },
  ];
}

type SpawnFunction = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/**
 * Starts a terminal launcher and waits briefly so a launcher that exits non-zero right away
 * (no display, unsupported terminal) counts as a failure and the next candidate is tried.
 */
export function createSpawner(spawnFn: SpawnFunction = spawn, graceMs = 1_500): Spawner {
  return (command, args, options) => new Promise((resolve) => {
    let settled = false;
    const finish = (started: boolean, child?: ChildProcess): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child?.unref();
      resolve(started);
    };
    const timer = setTimeout(() => finish(true, child), graceMs);
    let child: ChildProcess | undefined;
    try {
      child = spawnFn(command, [...args], options);
    } catch {
      finish(false);
      return;
    }
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0, child));
  });
}

const defaultSpawner = createSpawner();

/**
 * Opens `gh auth login` in a visible terminal so the user completes GitHub's own device/browser flow.
 * OpenMembrane never sees the credentials. Launches are single-flight with a cooldown to avoid stacking terminals.
 */
export function createGitHubLoginLauncher(options: {
  platform?: NodeJS.Platform;
  spawner?: Spawner;
  cooldownMs?: number;
  now?: () => number;
} = {}): () => Promise<GitHubLoginResult> {
  const platform = options.platform ?? process.platform;
  const spawner = options.spawner ?? defaultSpawner;
  const cooldownMs = options.cooldownMs ?? 60_000;
  const now = options.now ?? Date.now;
  let launchedAt: number | undefined;
  let pending: Promise<GitHubLoginResult> | undefined;

  return async () => {
    if (pending) return { kind: "already_running", command: githubLoginCommand };
    if (launchedAt !== undefined && now() - launchedAt < cooldownMs) return { kind: "already_running", command: githubLoginCommand };
    pending = (async (): Promise<GitHubLoginResult> => {
      for (const candidate of terminalCandidates(platform)) {
        const started = await spawner(candidate.command, candidate.args, {
          detached: true, stdio: "ignore", shell: false, windowsHide: false, windowsVerbatimArguments: platform === "win32",
          env: daemonEnvironment(),
        });
        if (started) {
          launchedAt = now();
          return { kind: "launched", command: githubLoginCommand };
        }
      }
      return { kind: "manual", command: githubLoginCommand };
    })();
    try {
      return await pending;
    } finally {
      pending = undefined;
    }
  };
}
