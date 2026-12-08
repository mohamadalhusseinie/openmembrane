import { describe, expect, it, vi } from "vitest";
import { runTeamConnect, type TeamConnectIo } from "../../../apps/mcp-server/src/cli/teamConnect";

const onboarding = {
  host: "github.com", projectId: "project-a",
  gh: { available: true, version: "gh version 2.60.0" }, git: { available: true, version: "git version 2.45.0" },
  authenticated: true, account: "octocat", unresolvedProposals: 0, loginCommand: "gh auth login --hostname github.com --web",
};
const repository = { host: "github.com", owner: "acme", name: "memory", defaultBranch: "main" };

function fakeIo(answers: string[], interactive = true): TeamConnectIo & { output: () => string } {
  let text = "";
  return {
    interactive,
    write: (chunk) => { text += chunk; },
    prompt: async () => answers.shift() ?? "q",
    runLogin: vi.fn(async () => 0),
    output: () => text,
  };
}

function fakeClient(overrides: Record<string, unknown> = {}) {
  return {
    getGitHubTeamOnboarding: vi.fn(async () => onboarding),
    listGitHubRepositories: vi.fn(async () => ({
      kind: "listed", repositories: [{ owner: "acme", name: "memory", archived: false, canPush: true }], page: 1, complete: true,
    })),
    validateGitHubRepository: vi.fn(async () => ({ kind: "valid", repository, state: "empty" })),
    connectGitHubTeam: vi.fn(async () => ({ kind: "connected", config: { repository } })),
    getCollaborationStatus: vi.fn(async () => ({ mode: "github_team", repository, repositoryInitialized: false, proposals: { proposed: 0, active: 0, rejected: 0, syncFailed: 0, conflict: 0 }, retries: [] })),
    ...overrides,
  } as never;
}

describe("runTeamConnect", () => {
  it("refuses non-interactive terminals and points to team configure", async () => {
    const io = fakeIo([], false);
    const client = fakeClient();
    expect(await runTeamConnect({ command: "team-connect" }, client, io)).toBe(1);
    expect(io.output()).toContain("team configure");
    expect((client as { getGitHubTeamOnboarding: ReturnType<typeof vi.fn> }).getGitHubTeamOnboarding).not.toHaveBeenCalled();
  });

  it("picks a listed repository, discloses gh behavior, and connects after confirmation", async () => {
    const io = fakeIo(["1", "y"]);
    const client = fakeClient() as unknown as Record<string, ReturnType<typeof vi.fn>>;
    expect(await runTeamConnect({ command: "team-connect" }, client as never, io)).toBe(0);
    expect(client.validateGitHubRepository).toHaveBeenCalledWith(expect.objectContaining({ repository: "acme/memory" }));
    expect(client.connectGitHubTeam).toHaveBeenCalledWith(expect.objectContaining({
      repository: { host: "github.com", owner: "acme", name: "memory" },
    }));
    expect(io.output()).toContain("never reads, stores, or transmits your GitHub token");
    expect(io.output()).toContain("Connected: yes (github.com/acme/memory)");
    expect(io.output()).toContain("Shared memory available: pending (after the first memory proposal is merged)");
  });

  it("does not connect when the user declines", async () => {
    const io = fakeIo(["n"]);
    const client = fakeClient() as unknown as Record<string, ReturnType<typeof vi.fn>>;
    expect(await runTeamConnect({ command: "team-connect", repository: "acme/memory" }, client as never, io)).toBe(1);
    expect(client.listGitHubRepositories).not.toHaveBeenCalled();
    expect(client.connectGitHubTeam).not.toHaveBeenCalled();
  });

  it("runs gh login only with consent and rechecks authentication", async () => {
    const io = fakeIo(["y", "y"]);
    const getGitHubTeamOnboarding = vi.fn()
      .mockResolvedValueOnce({ ...onboarding, authenticated: false, account: undefined })
      .mockResolvedValueOnce(onboarding);
    const client = fakeClient({ getGitHubTeamOnboarding }) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    expect(await runTeamConnect({ command: "team-connect", repository: "acme/memory" }, client as never, io)).toBe(0);
    expect(io.runLogin).toHaveBeenCalledOnce();
    expect(getGitHubTeamOnboarding).toHaveBeenCalledTimes(2);
  });

  it("requires explicit replacement confirmation when another repository is connected", async () => {
    const io = fakeIo(["y", "y"]);
    const client = fakeClient({
      getGitHubTeamOnboarding: vi.fn(async () => ({ ...onboarding, connection: { repository: { ...repository, name: "old" } } })),
    }) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    expect(await runTeamConnect({ command: "team-connect", repository: "acme/memory" }, client as never, io)).toBe(0);
    expect(io.output()).toContain("currently connected to github.com/acme/old");
    expect(client.connectGitHubTeam).toHaveBeenCalledWith(expect.objectContaining({ confirmReplace: true }));
  });

  it("treats a same-named repository on another host as a replacement", async () => {
    const io = fakeIo(["y", "y"]);
    const client = fakeClient({
      getGitHubTeamOnboarding: vi.fn(async () => ({ ...onboarding, connection: { repository: { ...repository, host: "ghe.example.test" } } })),
    }) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    expect(await runTeamConnect({ command: "team-connect", repository: "acme/memory" }, client as never, io)).toBe(0);
    expect(client.connectGitHubTeam).toHaveBeenCalledWith(expect.objectContaining({ confirmReplace: true }));
  });

  it("reports an unverified connection when fresh status does not match", async () => {
    const io = fakeIo(["y"]);
    const client = fakeClient({
      getCollaborationStatus: vi.fn(async () => ({ mode: "local_private", proposals: { proposed: 0, active: 0, rejected: 0, syncFailed: 0, conflict: 0 }, retries: [] })),
    });
    expect(await runTeamConnect({ command: "team-connect", repository: "acme/memory" }, client, io)).toBe(1);
    expect(io.output()).toContain("Connected: unverified");
    expect(io.output()).not.toContain("Connected: yes");
  });

  it("reports an unverified connection when the status check fails", async () => {
    const { OpenMembraneClientError } = await import("@openmembrane/client");
    const io = fakeIo(["y"]);
    const client = fakeClient({
      getCollaborationStatus: vi.fn(async () => { throw new OpenMembraneClientError("E_DAEMON_UNAVAILABLE", "daemon stopped"); }),
    });
    expect(await runTeamConnect({ command: "team-connect", repository: "acme/memory" }, client, io)).toBe(1);
    expect(io.output()).toContain("Connected: unverified (status check failed");
  });
});