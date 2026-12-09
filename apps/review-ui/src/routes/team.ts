import type { OpenMembraneClient } from "@openmembrane/client";
import {
  connectGitHubTeamRequestSchema,
  listGitHubRepositoriesRequestSchema,
  validateGitHubRepositoryRequestSchema,
} from "@openmembrane/protocol";
import type { GitHubLoginResult } from "../githubLogin";
import type { RouteContext, RouteResponse } from "../router";
import { bodyObject, projectFields, queryInput } from "./validation";

type TeamClient = Pick<OpenMembraneClient,
  "getGitHubTeamOnboarding" | "listGitHubRepositories" | "validateGitHubRepository" | "connectGitHubTeam" | "getCollaborationStatus">;

export function createTeamRoutes(client: TeamClient, launchLogin: () => Promise<GitHubLoginResult>) {
  return {
    async onboarding(): Promise<RouteResponse> {
      return { status: 200, body: await client.getGitHubTeamOnboarding({}) };
    },
    async status(): Promise<RouteResponse> {
      return { status: 200, body: await client.getCollaborationStatus({}) };
    },
    async repositories(ctx: RouteContext): Promise<RouteResponse> {
      const input = listGitHubRepositoriesRequestSchema.omit(projectFields).parse({
        ...queryInput(ctx.query, ["page"]),
        ...(ctx.query.get("q") ? { query: ctx.query.get("q") } : {}),
      });
      return { status: 200, body: await client.listGitHubRepositories(input) };
    },
    async validate(ctx: RouteContext): Promise<RouteResponse> {
      const input = validateGitHubRepositoryRequestSchema.omit(projectFields).parse(bodyObject(ctx.body));
      return { status: 200, body: await client.validateGitHubRepository(input) };
    },
    async connect(ctx: RouteContext): Promise<RouteResponse> {
      const input = connectGitHubTeamRequestSchema.omit(projectFields).parse(bodyObject(ctx.body));
      return { status: 200, body: await client.connectGitHubTeam(input) };
    },
    async login(): Promise<RouteResponse> {
      return { status: 200, body: await launchLogin() };
    },
  };
}
