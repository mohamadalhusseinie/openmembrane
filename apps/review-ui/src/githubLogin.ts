import { spawn, type SpawnOptions } from "node:child_process";

export const githubLoginCommand = "gh auth login --hostname github.com --web";
const loginArgs = ["gh", "auth", "login", "--hostname", "github.com", "--web"] as const;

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
    return [{ command: "cmd.exe", args: ["/d", "/c", "start", "\"\"", "cmd.exe", "/k", ...loginArgs] }];
  }
  if (platform === "darwin") {
    return [{ command: "osascript", args: ["-e", `tell application "Terminal" to do script "${githubLoginCommand}"`, "-e", "tell application \"Terminal\" to activate"] }];
  }
  return [
    { command: "x-terminal-emulator", args: ["-e", ...loginArgs] },
    { command: "gnome-terminal", args: ["--", ...loginArgs] },
    { command: "konsole", args: ["-e", ...loginArgs] },
    { command: "xterm", args: ["-e", ...loginArgs] },
  ];
}

const defaultSpawner: Spawner = (command, args, options) => new Promise((resolve) => {
  try {
    const child = spawn(command, [...args], options);
    child.once("error", () => resolve(false));
    child.once("spawn", () => { child.unref(); resolve(true); });
  } catch {
    resolve(false);
  }
});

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
