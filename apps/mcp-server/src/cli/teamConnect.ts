import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { OpenMembraneClient, OpenMembraneClientError } from "@openmembrane/client";
import type { EndpointResponse } from "@openmembrane/protocol";
import { daemonEnvironment } from "../../../daemon/src/environment";
import type { TeamConnectCommand } from "./parseArgs";

type Client = Pick<OpenMembraneClient,
  "getGitHubTeamOnboarding" | "listGitHubRepositories" | "validateGitHubRepository" | "connectGitHubTeam" | "getCollaborationStatus">;
type Validation = EndpointResponse<"validateGitHubRepository">;
type ValidRepository = Extract<Validation, { kind: "valid" }>;

export interface TeamConnectIo {
  interactive: boolean;
  write(text: string): void;
  prompt(question: string): Promise<string>;
  runLogin(): Promise<number>;
}

export const githubAuthDisclosures = [
  "GitHub CLI authentication may grant access beyond the repository you select.",
  "GitHub CLI may store credentials in plain text when no system keyring is available.",
  "OpenMembrane never reads, stores, or transmits your GitHub token; gh performs all GitHub requests.",
  "Cancelling does not revoke the gh login. Run \"gh auth logout --hostname github.com\" to remove it.",
] as const;

const loginArgs = ["auth", "login", "--hostname", "github.com", "--web"] as const;

export async function runTeamConnect(
  cmd: TeamConnectCommand,
  client: Client = new OpenMembraneClient({ requestTimeoutMs: cmd.timeoutMs ?? 30 * 60_000 }),
  io: TeamConnectIo = terminalIo(),
): Promise<number> {
  if (!io.interactive) {
    io.write("Error: \"openmembrane team connect\" is interactive and requires a terminal.\n" +
      "For scripts, run \"openmembrane team configure --owner <owner> --repo <name>\" instead.\n");
    return 1;
  }
  const base = { projectRoot: process.cwd(), ...(cmd.project === undefined ? {} : { projectId: cmd.project }) };
  try {
    let onboarding = await client.getGitHubTeamOnboarding(base);
    io.write(formatPrerequisites(onboarding));
    if (!onboarding.gh.available || !onboarding.git.available) {
      io.write("Install the missing tools (GitHub CLI: https://cli.github.com, Git: https://git-scm.com) and rerun this command.\n");
      return 1;
    }
    if (!onboarding.authenticated) {
      io.write(`\nGitHub CLI is not signed in to github.com.\n${disclosureText()}`);
      if (!await confirm(io, `Run "${onboarding.loginCommand}" now?`)) {
        io.write(`Cancelled. Run "${onboarding.loginCommand}" yourself, then rerun "openmembrane team connect".\n`);
        return 1;
      }
      await io.runLogin();
      onboarding = await client.getGitHubTeamOnboarding(base);
      if (!onboarding.authenticated) {
        io.write("GitHub CLI is still not authenticated for github.com. Complete the login and rerun this command.\n");
        return 1;
      }
      io.write(`Authenticated as ${onboarding.account ?? "your GitHub account"}.\n`);
    }

    const selected = cmd.repository === undefined
      ? await pickRepository(client, io, base)
      : await validate(client, io, base, cmd.repository);
    if (selected === undefined) return 1;

    io.write(`\nRepository: ${selected.repository.owner}/${selected.repository.name} (default branch ${selected.repository.defaultBranch})\n`);
    io.write(selected.state === "empty"
      ? "The repository is empty. OpenMembrane initializes it with the first accepted team memory.\n"
      : "The repository is already initialized for this OpenMembrane project.\n");
    io.write(disclosureText());
    const current = onboarding.connection?.repository;
    const replacing = current !== undefined && !sameRepository(current, selected.repository);
    if (replacing) {
      io.write(`\nThis project is currently connected to ${current.host}/${current.owner}/${current.name}.\n`);
      if (!await confirm(io, "Replace the current team repository?")) return cancelled(io);
    }
    if (!await confirm(io, "Connect this project to the repository?")) return cancelled(io);

    const connected = await client.connectGitHubTeam({
      ...base,
      repository: { host: "github.com", owner: selected.repository.owner, name: selected.repository.name },
      ...(replacing ? { confirmReplace: true } : {}),
    });
    if (connected.kind === "rejected") {
      io.write(`Error [${connected.code}]: ${connected.message}\n`);
      return 1;
    }
    io.write(connected.kind === "unchanged" ? "\nThe project was already connected to this repository.\n" : "\nConfiguration saved.\n");
    let status: EndpointResponse<"getCollaborationStatus">;
    try {
      status = await client.getCollaborationStatus(base);
    } catch (error) {
      if (!(error instanceof OpenMembraneClientError)) throw error;
      io.write(`Connected: unverified (status check failed: ${error.message}). Run "openmembrane team status" before retrying.\n`);
      return 1;
    }
    const verified = status.mode === "github_team" && status.repository !== undefined &&
      sameRepository(status.repository, connected.config.repository);
    io.write(formatStatus(status, onboarding.account, verified));
    return verified ? 0 : 1;
  } catch (error) {
    if (error instanceof OpenMembraneClientError && error.code === "E_REQUEST_TIMEOUT") {
      io.write("The request timed out and may still complete. Run \"openmembrane team status\" to check the connection.\n");
      return 1;
    }
    throw error;
  }
}

async function pickRepository(
  client: Client,
  io: TeamConnectIo,
  base: { projectRoot: string; projectId?: string },
): Promise<ValidRepository | undefined> {
  let page = 1;
  let query: string | undefined;
  for (;;) {
    let listed: EndpointResponse<"listGitHubRepositories"> | undefined;
    try {
      listed = await client.listGitHubRepositories({ ...base, page, ...(query === undefined ? {} : { query }) });
    } catch (error) {
      if (!(error instanceof OpenMembraneClientError) || error.code === "E_REQUEST_TIMEOUT") throw error;
      io.write(`Could not list repositories: ${error.message}\n`);
    }
    if (listed?.kind === "listed") {
      io.write(`\nPrivate repositories (page ${listed.page}${query ? `, matching "${query}"` : ""}):\n`);
      if (listed.repositories.length === 0) io.write("  (none on this page)\n");
      listed.repositories.forEach((repository, index) => {
        const notes = [repository.archived ? "archived" : "", repository.canPush ? "" : "read-only"].filter(Boolean);
        io.write(`  ${index + 1}. ${repository.owner}/${repository.name}${notes.length ? ` (${notes.join(", ")})` : ""}\n`);
      });
    }
    const hasNext = listed?.kind === "listed" && listed.nextPage !== undefined;
    const answer = (await io.prompt(
      `Enter a number, owner/name, or GitHub URL${hasNext ? "; n for next page" : ""}; /text to search; q to quit: `,
    )).trim();
    if (answer === "" ) continue;
    if (answer.toLowerCase() === "q") return undefined;
    if (answer.toLowerCase() === "n" && hasNext) { page += 1; continue; }
    if (answer.startsWith("/")) { query = answer.slice(1).trim() || undefined; page = 1; continue; }
    const index = /^\d+$/.test(answer) ? Number(answer) - 1 : -1;
    const chosen = listed?.kind === "listed" ? listed.repositories[index] : undefined;
    const reference = chosen ? `${chosen.owner}/${chosen.name}` : answer;
    const valid = await validate(client, io, base, reference);
    if (valid) return valid;
  }
}

async function validate(
  client: Client,
  io: TeamConnectIo,
  base: { projectRoot: string; projectId?: string },
  repository: string,
): Promise<ValidRepository | undefined> {
  const result = await client.validateGitHubRepository({ ...base, repository });
  if (result.kind === "valid") return result;
  io.write(`Cannot use ${repository}: [${result.code}] ${result.message}\n`);
  return undefined;
}

async function confirm(io: TeamConnectIo, question: string): Promise<boolean> {
  return /^y(es)?$/i.test((await io.prompt(`${question} [y/N] `)).trim());
}

function cancelled(io: TeamConnectIo): number {
  io.write("Cancelled. No changes were made.\n");
  return 1;
}

function disclosureText(): string {
  return githubAuthDisclosures.map((line) => `  - ${line}\n`).join("");
}

function formatPrerequisites(status: EndpointResponse<"getGitHubTeamOnboarding">): string {
  const mark = (ok: boolean) => (ok ? "ok" : "missing");
  return [
    `OpenMembrane project: ${status.projectId}`,
    `GitHub CLI: ${mark(status.gh.available)}${status.gh.version ? ` (${status.gh.version})` : ""}`,
    `Git: ${mark(status.git.available)}${status.git.version ? ` (${status.git.version})` : ""}`,
    `GitHub.com login: ${status.authenticated ? `signed in${status.account ? ` as ${status.account}` : ""}` : "not signed in"}`,
    ...(status.connection ? [`Current team repository: ${status.connection.repository.owner}/${status.connection.repository.name}`] : []),
    "",
  ].join("\n");
}

function sameRepository(
  left: { host: string; owner: string; name: string },
  right: { host: string; owner: string; name: string },
): boolean {
  return `${left.host}/${left.owner}/${left.name}`.toLowerCase() === `${right.host}/${right.owner}/${right.name}`.toLowerCase();
}

function formatStatus(status: EndpointResponse<"getCollaborationStatus">, account: string | undefined, verified: boolean): string {
  const repository = status.repository ? `${status.repository.host}/${status.repository.owner}/${status.repository.name}` : "none";
  const connected = verified
    ? `yes (${repository})`
    : `unverified (status reports ${status.mode === "github_team" ? repository : "Local Private mode"}). Run "openmembrane team status" before retrying.`;
  return [
    `Authenticated: yes${account ? ` (${account})` : ""}`,
    `Connected: ${connected}`,
    `Repository initialized: ${status.repositoryInitialized ? "yes" : "no (initialized with the first accepted team memory)"}`,
    `Shared memory available: ${sharedMemoryState(status)}`,
    "",
  ].join("\n");
}

// Initialization only means metadata was pushed; shared memories exist once a proposal merges into the default branch.
function sharedMemoryState(status: EndpointResponse<"getCollaborationStatus">): string {
  if (!status.repositoryInitialized) return "pending (after the first memory proposal is merged)";
  return "unverified (merged team memories are imported on the next retrieval)";
}

function terminalIo(): TeamConnectIo {
  return {
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    write: (text) => { process.stdout.write(text); },
    prompt: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    runLogin: () => new Promise((resolve) => {
      const child = spawn("gh", [...loginArgs], { stdio: "inherit", shell: false, env: daemonEnvironment() });
      child.on("error", () => resolve(-1));
      child.on("exit", (code) => resolve(code ?? -1));
    }),
  };
}
