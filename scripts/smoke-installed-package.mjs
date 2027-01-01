import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Installs the built npm package outside this repository and starts it the way a user does.
// Run `npm run build -w apps/mcp-server` first.
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/mcp-server");
if (!existsSync(join(packageDir, "dist/index.js"))) throw new Error("Build apps/mcp-server first.");

// Daemon sockets live under the home directory and their paths are limited to about 100 characters.
const root = realpathSync(mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "om-smoke-")));
const home = join(root, "home");
const install = join(root, "install");
const project = join(root, "project");
for (const directory of [home, install, project]) mkdirSync(directory);

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENMEMBRANE_|npm_)/i.test(name)));
const userEnv = { ...env, HOME: home, USERPROFILE: home };
// On Linux this takes precedence over the home directory and would reach the user's own daemon.
delete userEnv.XDG_RUNTIME_DIR;
// npm is a batch file on Windows; running it needs a shell, which would split paths that contain spaces.
const npmCli = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
const npm = (args, cwd) => process.platform === "win32"
  ? execFileSync(process.execPath, [npmCli, ...args], { cwd, env, encoding: "utf8" })
  : execFileSync("npm", args, { cwd, env, encoding: "utf8" });
const entry = join(install, "node_modules/openmembrane/dist/index.js");
const run = (...args) => execFileSync(process.execPath, [entry, ...args], { cwd: project, env: userEnv, encoding: "utf8", timeout: 60_000 });

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function callMcp(requests) {
  const child = spawn(process.execPath, [entry, "mcp"], { cwd: project, env: userEnv, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const closed = new Promise((done) => child.once("close", done));
  const timer = setTimeout(() => child.kill(), 60_000);
  const responses = [];
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    for (const request of requests) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
      if (request.id === undefined) continue;
      const line = await lines.next();
      if (line.done) throw new Error(`The MCP server ended before answering ${request.method}.\n${stderr}`);
      const response = JSON.parse(line.value);
      if (response.id !== request.id || response.error) throw new Error(`${request.method} failed: ${line.value}`);
      responses.push(response.result);
    }
    return responses;
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed;
  }
}

let started = false;
try {
  const [{ filename }] = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", root], packageDir));
  writeFileSync(join(install, "package.json"), '{"private":true}');
  npm(["install", "--no-audit", "--no-fund", "--loglevel=error", join(root, filename)], install);

  expect(run("--help").includes("openmembrane"), "--help printed no usage.");
  started = true;
  run("start");
  const [server, list, rules] = await callMcp([
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "get_project_rules", arguments: { projectId: "smoke" } } }
  ]);
  expect(server.serverInfo?.name, "initialize returned no server information.");
  expect(list.tools.length > 0, "tools/list returned no tools.");
  expect(!rules.isError, `get_project_rules failed: ${JSON.stringify(rules)}`);
  console.log(`Installed package works on Node ${process.version}: ${list.tools.length} MCP tools, daemon reachable.`);
} finally {
  if (started) {
    try { run("stop"); } catch (error) { console.error(`Could not stop the daemon: ${error.message}`); }
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
