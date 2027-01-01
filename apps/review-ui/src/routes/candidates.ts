import type { OpenMembraneClient } from "@openmembrane/client";
import { approveAllRequestSchema, rejectAllRequestSchema, resolveMemoryConflictInputSchema, updateMemoryCandidateInputSchema } from "@openmembrane/protocol";
import type { RouteContext, RouteResponse } from "../router";
import { projectFields, bodyObject } from "./validation";

export function createCandidateRoutes(client: Pick<OpenMembraneClient, "listMemoryCandidates" | "approveMemoryCandidate" | "updateMemoryCandidate" | "rejectMemoryCandidate" | "approveAllCandidates" | "rejectAllCandidates" | "listMemoryConflicts" | "resolveMemoryConflict">) {
  function rejectionInput(ctx: RouteContext) {
    return rejectAllRequestSchema.omit(projectFields).parse(bodyObject(ctx.body));
  }
  return {
    async listCandidates(ctx: RouteContext): Promise<RouteResponse> {
      const runId = ctx.query.get("runId");
      return { status: 200, body: await client.listMemoryCandidates({ limit: null, ...(runId === null ? {} : { runId }) }) };
    },
    async listConflicts(ctx: RouteContext): Promise<RouteResponse> {
      const runId = ctx.query.get("runId");
      return { status: 200, body: await client.listMemoryConflicts({ limit: null, ...(runId === null ? {} : { runId }) }) };
    },
    async resolveConflict(ctx: RouteContext): Promise<RouteResponse> {
      const input = resolveMemoryConflictInputSchema.parse(bodyObject(ctx.body));
      return { status: 200, body: await client.resolveMemoryConflict({ ...input, candidateId: ctx.params.id! }) };
    },
    async updateCandidate(ctx: RouteContext): Promise<RouteResponse> {
      const input = updateMemoryCandidateInputSchema.parse(bodyObject(ctx.body));
      const candidate = await client.updateMemoryCandidate({ ...input, candidateId: ctx.params.id! });
      return { status: 200, body: candidate };
    },
    async approveCandidate(ctx: RouteContext): Promise<RouteResponse> {
      const memory = await client.approveMemoryCandidate({ candidateId: ctx.params.id! });
      return { status: 200, body: { ok: true, memory } };
    },
    async rejectCandidate(ctx: RouteContext): Promise<RouteResponse> {
      await client.rejectMemoryCandidate({ ...rejectionInput(ctx), candidateId: ctx.params.id! });
      return { status: 200, body: { ok: true } };
    },
    async approveAll(ctx: RouteContext): Promise<RouteResponse> {
      const input = approveAllRequestSchema.omit(projectFields).parse(bodyObject(ctx.body));
      const result = await client.approveAllCandidates(input);
      return {
        status: 200,
        body: {
          approved: result.approved.filter(memory => !("kind" in memory) || memory.kind !== "rejected").length,
          skipped: result.skipped,
          outcomes: result.approved,
        },
      };
    },
    async rejectAll(ctx: RouteContext): Promise<RouteResponse> {
      const result = await client.rejectAllCandidates(rejectionInput(ctx));
      return { status: 200, body: { rejected: result.rejectedCount } };
    },
  };
}
