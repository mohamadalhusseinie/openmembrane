import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasOnlySafeGitSettings, replaceFile } from "../../packages/service/src/collaboration/checkoutSafety";
import { ExecFileCommandRunner, GitHubCli } from "../../packages/service/src/collaboration/GitHubCli";

const url = "https://github.com/team/memory";
let root: string;
let checkout: string;
let marker: string;
let inherited: Record<string, string | undefined>;

const git = (...args: string[]): string => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", stdio: "pipe" });
const shellPath = (path: string): string => path.replaceAll("\\", "/");

beforeEach(async () => {
  // Injected settings such as core.fsmonitor=false would make the attacks below fail for the wrong reason.
  inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase().startsWith("GIT_CONFIG")));
  for (const name of Object.keys(inherited)) delete process.env[name];
  root = await mkdtemp(join(tmpdir(), "openmembrane-checkout-"));
  checkout = join(root, "checkout");
  marker = join(root, "executed");
  await mkdir(join(checkout, ".openmembrane"), { recursive: true });
  git("init", "--quiet");
  git("remote", "add", "origin", url);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  git("config", "commit.gpgsign", "false");
  await writeFile(join(checkout, ".openmembrane", "project.json"), "{}\n");
});

afterEach(async () => {
  Object.assign(process.env, inherited);
  await rm(root, { recursive: true, force: true });
});

describe("memory checkout safety", () => {
  it("runs Git in an ordinary checkout without its hooks", async () => {
    const hook = join(checkout, ".git", "hooks", "pre-commit");
    await mkdir(join(checkout, ".git", "hooks"), { recursive: true });
    await writeFile(hook, `#!/bin/sh\ntouch "${shellPath(marker)}"\n`, { mode: 0o755 });
    git("commit", "--quiet", "--allow-empty", "-m", "control");
    expect(existsSync(marker)).toBe(true);
    await rm(marker);

    const github = new GitHubCli(new ExecFileCommandRunner());
    expect((await github.remoteUrl(checkout)).stdout.trim()).toBe(url);
    expect(await github.addOpenMembraneFiles(checkout)).toMatchObject({ exitCode: 0 });
    expect(await github.commit(checkout, "memory: test")).toMatchObject({ exitCode: 0 });
    expect(git("show", "--name-only", "--format=%s", "HEAD")).toContain(".openmembrane/project.json");
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a checkout whose configuration runs a command", async () => {
    git("config", "core.fsmonitor", `touch "${shellPath(marker)}"; false`);
    git("status");
    expect(existsSync(marker)).toBe(true);
    await rm(marker);

    const result = await new GitHubCli(new ExecFileCommandRunner()).addOpenMembraneFiles(checkout);
    expect(result).toMatchObject({ exitCode: -1, errorCode: "UNTRUSTED_CHECKOUT" });
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a repository nested in the checkout", async () => {
    await mkdir(join(checkout, ".openmembrane", "memories", ".git"), { recursive: true });
    const github = new GitHubCli(new ExecFileCommandRunner());
    expect(await github.remoteUrl(checkout)).toMatchObject({ errorCode: "UNTRUSTED_CHECKOUT" });
    expect(await github.addOpenMembraneFiles(checkout)).toMatchObject({ errorCode: "UNTRUSTED_CHECKOUT" });
  });

  it("reads committed files without searching the working tree", async () => {
    git("add", ".");
    git("commit", "--quiet", "-m", "initial");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    await mkdir(join(checkout, ".openmembrane", "memories", ".git"), { recursive: true });

    const github = new GitHubCli(new ExecFileCommandRunner());
    expect(await github.showRemoteFile(checkout, "main", ".openmembrane/project.json")).toMatchObject({ exitCode: 0, stdout: "{}\n" });
    git("config", "core.sshCommand", "run");
    expect(await github.showRemoteFile(checkout, "main", ".openmembrane/project.json")).toMatchObject({ errorCode: "UNTRUSTED_CHECKOUT" });
  });

  it("commits a replaced symlink as a regular file", async () => {
    const path = ".openmembrane/memories/mem_1.json";
    await mkdir(join(checkout, ".openmembrane", "memories"));
    await writeFile(join(root, "target"), "../../../outside");
    const target = git("hash-object", "-w", join(root, "target")).trim();
    git("add", ".");
    git("update-index", "--add", "--cacheinfo", `120000,${target},${path}`);
    git("commit", "--quiet", "-m", "link");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(git("ls-tree", "HEAD", path)).toMatch(/^120000 /);

    const github = new GitHubCli(new ExecFileCommandRunner());
    expect(await github.checkoutBranch(checkout, "proposal", "origin/main")).toMatchObject({ exitCode: 0 });
    await replaceFile(join(checkout, path), "{\"id\":\"mem_1\"}\n");
    expect(await github.addOpenMembraneFiles(checkout)).toMatchObject({ exitCode: 0 });
    expect(await github.commit(checkout, "memory: test")).toMatchObject({ exitCode: 0 });

    expect(git("ls-tree", "HEAD", path)).toMatch(/^100644 /);
    expect(git("show", `HEAD:${path}`)).toBe("{\"id\":\"mem_1\"}\n");
  });

  it("does not fall back to an enclosing repository when the checkout has none", async () => {
    const inner = join(checkout, ".openmembrane", "collaboration");
    await mkdir(inner, { recursive: true });
    expect(await new GitHubCli(new ExecFileCommandRunner()).remoteUrl(inner)).toMatchObject({ errorCode: "UNTRUSTED_CHECKOUT" });
  });

  it("passes text that is too long for a command line through the standard input", async () => {
    const script = "let size = 0; process.stdin.on('data', (chunk) => { size += chunk.length; }).on('end', () => console.log(size));";
    const input = "x".repeat(200_000);
    await expect(new ExecFileCommandRunner().run({ executable: process.execPath, args: ["-e", script], input }))
      .resolves.toMatchObject({ exitCode: 0, stdout: "200000\n" });
    await expect(new ExecFileCommandRunner().run({ executable: process.execPath, args: ["-e", "process.exit(3)"], input }))
      .resolves.toMatchObject({ exitCode: 3 });
  });

  it("stops a command at its time limit even when a descendant holds its output open", async () => {
    const descendant = "setTimeout(() => {}, 60_000)";
    const script = `const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], ` +
      `{ stdio: "inherit" }); console.log(child.pid); setTimeout(() => {}, 60_000);`;
    const result = await new ExecFileCommandRunner().run({ executable: process.execPath, args: ["-e", script], timeoutMs: 3_000 });
    const pid = Number(result.stdout);
    const isRunning = (): boolean => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    try {
      expect(result).toMatchObject({ exitCode: -1, errorCode: "ETIMEDOUT" });
      expect(pid).toBeGreaterThan(0);
      // Git stops its own helpers on other platforms when it receives the termination signal.
      if (process.platform === "win32") await expect.poll(isRunning).toBe(false);
    } finally {
      if (pid > 0 && isRunning()) process.kill(pid);
    }
  }, 20_000);

  it.each([
    "core.sshcommand\nrun", "core.hookspath\nhooks", "core.worktree\n/elsewhere", "include.path\nother",
    "filter.x.clean\nrun", "credential.helper\n!run", "remote.origin.uploadpack\nrun", "remote.origin.url\next::run",
    "url.ext::run.insteadof\nhttps://", "extensions.worktreeconfig\ntrue",
  ])("refuses the setting %j", (setting) => {
    expect(hasOnlySafeGitSettings(`core.bare\nfalse\0${setting}\0`)).toBe(false);
  });
});