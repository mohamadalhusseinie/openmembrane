import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenMembraneClientError } from "@openmembrane/client";
import { createGitHubLoginLauncher, githubLoginCommand, terminalCandidates } from "../../../apps/review-ui/src/githubLogin";
import { createReviewServer } from "../../../apps/review-ui/src/server";
import type { ReviewUiContext } from "../../../apps/review-ui/src/context";

describe("GitHub login launcher", () => {
  it("opens one visible terminal and coalesces repeated clicks during the cooldown", async () => {
    let time = 0;
    const spawner = vi.fn(async (_command: string, _args: readonly string[]) => true);
    const launch = createGitHubLoginLauncher({ platform: "win32", spawner, now: () => time, cooldownMs: 60_000 });
    const [first, second] = await Promise.all([launch(), launch()]);
    expect(first).toEqual({ kind: "launched", command: githubLoginCommand });
    expect(second.kind).toBe("already_running");
    expect(spawner).toHaveBeenCalledOnce();
    expect(spawner.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(["gh", "auth", "login", "--hostname", "github.com", "--web"]));
    time = 30_000;
    expect((await launch()).kind).toBe("already_running");
    time = 61_000;
    expect((await launch()).kind).toBe("launched");
    expect(spawner).toHaveBeenCalledTimes(2);
  });

  it("tries Linux terminals in order and falls back to manual instructions", async () => {
    const spawner = vi.fn(async (command: string) => command === "konsole");
    expect(await createGitHubLoginLauncher({ platform: "linux", spawner })()).toMatchObject({ kind: "launched" });
    expect(spawner.mock.calls.map(([command]) => command)).toEqual(["x-terminal-emulator", "gnome-terminal", "konsole"]);
    const failing = createGitHubLoginLauncher({ platform: "linux", spawner: async () => false });
    expect(await failing()).toEqual({ kind: "manual", command: githubLoginCommand });
    expect(terminalCandidates("darwin")[0]?.command).toBe("osascript");
  });
});

describe("review UI team routes", () => {
  const servers: Array<ReturnType<typeof createReviewServer>> = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function start(project: Record<string, unknown>, launchGitHubLogin = vi.fn(async () => ({ kind: "launched" as const, command: githubLoginCommand }))) {
    const ctx = { projectId: "project-a", storageDir: "", project, close: async () => {} } as unknown as ReviewUiContext;
    const server = createReviewServer(ctx, { launchGitHubLogin });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    return (path: string, body?: unknown) => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it("proxies onboarding, listing, validation, connect, status, and login without browser project fields", async () => {
    const project = {
      getGitHubTeamOnboarding: vi.fn(async () => ({ authenticated: true })),
      getCollaborationStatus: vi.fn(async () => ({ mode: "local" })),
      listGitHubRepositories: vi.fn(async () => ({ kind: "listed", repositories: [], page: 2, complete: true })),
      validateGitHubRepository: vi.fn(async () => ({ kind: "invalid", code: "GITHUB_REPOSITORY_NOT_PRIVATE", message: "Public" })),
      connectGitHubTeam: vi.fn(async () => ({ kind: "connected", config: {} })),
    };
    const login = vi.fn(async () => ({ kind: "launched" as const, command: githubLoginCommand }));
    const request = await start(project, login);
    expect((await request("/api/team/onboarding")).status).toBe(200);
    expect((await request("/api/team/status")).status).toBe(200);
    expect(await (await request("/api/team/repositories?page=2&q=mem")).json()).toMatchObject({ page: 2 });
    expect(project.listGitHubRepositories).toHaveBeenCalledWith({ page: 2, query: "mem" });
    expect(await (await request("/api/team/validate", { repository: "acme/memory", projectRoot: "/elsewhere" })).json())
      .toMatchObject({ kind: "invalid" });
    expect(project.validateGitHubRepository).toHaveBeenCalledWith({ repository: "acme/memory" });
    await request("/api/team/connect", { repository: { owner: "acme", name: "memory" }, confirmReplace: true });
    expect(project.connectGitHubTeam).toHaveBeenCalledWith({ repository: { owner: "acme", name: "memory" }, confirmReplace: true });
    expect(await (await request("/api/team/login", {})).json()).toEqual({ kind: "launched", command: githubLoginCommand });
    expect(login).toHaveBeenCalledOnce();
  });

  it("rejects malformed requests and reports daemon rejections as 422", async () => {
    const project = {
      connectGitHubTeam: vi.fn(async () => {
        throw new OpenMembraneClientError("GITHUB_REPLACE_CONFIRMATION_REQUIRED", "Confirm replacement.", { diagnosticId: "diag_1", origin: "daemon" });
      }),
    };
    const request = await start(project);
    expect((await request("/api/team/connect", { repository: { host: "github.example.com", owner: "a", name: "b" } })).status).toBe(400);
    expect((await request("/api/team/validate", {})).status).toBe(400);
    const rejected = await request("/api/team/connect", { repository: { owner: "a", name: "b" } });
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).toMatchObject({ code: "GITHUB_REPLACE_CONFIRMATION_REQUIRED", diagnosticId: "diag_1" });
  });
});
