import type { OpenMembraneClient } from "@openmembrane/client";
import { approveAllRequestSchema, rejectAllRequestSchema, updateMemoryCandidateRequestSchema } from "@openmembrane/protocol";
import type { RouteContext, RouteResponse } from "../router";
import { projectFields, bodyObject } from "./validation";

export function createCandidateRoutes(client: Pick<OpenMembraneClient, "listMemoryCandidates" | "approveMemoryCandidate" | "updateMemoryCandidate" | "rejectMemoryCandidate" | "approveAllCandidates" | "rejectAllCandidates">) {
  function rejectionInput(ctx: RouteContext) {
    return rejectAllRequestSchema.omit(projectFields).parse(bodyObject(ctx.body));
  }
  const updateCandidateRequestSchema = updateMemoryCandidateRequestSchema;
  return {
    async listCandidates(ctx: RouteContext): Promise<RouteResponse> {
      const runId = ctx.query.get("runId");
      return { status: 200, body: await client.listMemoryCandidates({ limit: null, ...(runId === null ? {} : { runId }) }) };
    },
    async updateCandidate(ctx: RouteContext): Promise<RouteResponse> {
      const input = updateCandidateRequestSchema.omit({ ...projectFields, candidateId: true }).parse(bodyObject(ctx.body));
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
