import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Server } from "node:http";
import { OpenMembraneClientError } from "@openmembrane/client";
import { createId } from "@openmembrane/shared";
import { ZodError } from "zod";
import { Router, type RouteContext } from "./router.js";
import { createMemoryRoutes } from "./routes/memories.js";
import { createCandidateRoutes } from "./routes/candidates.js";
import { createAuditRoutes } from "./routes/audit.js";
import { createDiagnosticsRoutes } from "./routes/diagnostics.js";
import { createGraphRoutes } from "./routes/graph.js";
import { createExportRoutes } from "./routes/export.js";
import { createTeamRoutes } from "./routes/team.js";
import { createGitHubLoginLauncher, type GitHubLoginResult } from "./githubLogin.js";
import { serveStatic } from "./static.js";
import { repositoryBootstrapCancelInputSchema, repositoryBootstrapDecisionSchema, repositoryBootstrapPlanInputSchema } from "@openmembrane/protocol";
import type { ReviewUiContext } from "./context.js";

function parseBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new SyntaxError("Request body is too large."));
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      if (!raw) { resolve(undefined); return; }
      try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

export function isAllowedReviewOrigin(host: string | undefined, origin: string | undefined, port: number | undefined): boolean {
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, ...(port === 80 ? ["127.0.0.1", "localhost"] : [])];
  if (host === undefined || !allowedHosts.includes(host)) return false;
  return origin === undefined || origin === new URL(`http://${host}`).origin;
}

export interface ReviewServerOptions {
  launchGitHubLogin?: () => Promise<GitHubLoginResult>;
}

export function createReviewServer(ctx: ReviewUiContext, options: ReviewServerOptions = {}): Server {
  const router = new Router();

  // Register routes
  const memoryRoutes = createMemoryRoutes(ctx.project);
  const candidateRoutes = createCandidateRoutes(ctx.project);
  const auditRoutes = createAuditRoutes(ctx.project);
  const diagnosticsRoutes = createDiagnosticsRoutes(ctx.project);
  const graphRoutes = createGraphRoutes(ctx.project);
  const exportRoutes = createExportRoutes(ctx.project);
  const teamRoutes = createTeamRoutes(ctx.project, options.launchGitHubLogin ?? createGitHubLoginLauncher());

  router.get("/api/project", async () => ({ status: 200, body: { projectId: ctx.projectId } }));
  router.get("/api/repository/bootstrap", async ({ query }) => {
    const source = query.get("source") === "snapshot" ? "snapshot" : "working_tree";
    return { status: 200, body: await ctx.project.getRepositoryBootstrapStatus({ source }) };
  });
  router.get("/api/repository/bootstrap/runs", async ({ query }) => {
    const rawLimit = query.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    const runId = query.get("runId") ?? undefined;
    return { status: 200, body: await ctx.project.listRepositoryBootstrapRuns({
      ...(limit !== undefined && Number.isSafeInteger(limit) && limit > 0 ? { limit: Math.min(limit, 50) } : {}),
      ...(runId ? { runId } : {}),
    }) };
  });
  router.post("/api/repository/bootstrap/plan", async ({ body }) => {
    const input = repositoryBootstrapPlanInputSchema.parse(body);
    return { status: 200, body: await ctx.project.planRepositoryBootstrap(input) };
  });
  router.post("/api/repository/bootstrap/cancel", async ({ body }) => {
    const input = repositoryBootstrapCancelInputSchema.parse(body);
    return { status: 200, body: await ctx.project.cancelRepositoryBootstrap({ runId: input.runId }) };
  });
  router.post("/api/repository/bootstrap", async ({ body }) => {
    const parsed = repositoryBootstrapDecisionSchema.safeParse(body);
    if (!parsed.success) {
      // Only the consent/scope refinements raise custom issues; report them like the CLI and daemon do.
      if (!parsed.error.issues.every(issue => issue.code === "custom")) throw parsed.error;
      const diagnosticId = createId("diag");
      process.stderr.write(`Review UI request failed [BOOTSTRAP_CONSENT_REQUIRED] (diagnostic: ${diagnosticId})\n`);
      return { status: 422, body: { error: parsed.error.issues[0]!.message, code: "BOOTSTRAP_CONSENT_REQUIRED", diagnosticId } };
    }
    return { status: 200, body: await ctx.project.decideRepositoryBootstrap(parsed.data) };
  });
  router.get("/api/memories", memoryRoutes.listMemories);
  router.get("/api/memories/stale", memoryRoutes.staleMemories);
  router.get("/api/memories/:id", memoryRoutes.getMemory);
  router.register("PATCH", "/api/memories/:id", memoryRoutes.updateMemory);
  router.post("/api/memories/:id/preview", memoryRoutes.previewUpdate);
  router.post("/api/memories/:id/supersede", memoryRoutes.supersedeMemory);
  router.get("/api/candidates", candidateRoutes.listCandidates);
  router.get("/api/candidates/conflicts", candidateRoutes.listConflicts);
  router.register("PATCH", "/api/candidates/:id", candidateRoutes.updateCandidate);
  // Register literal paths before parameterized to avoid conflicts
  router.post("/api/candidates/approve-all", candidateRoutes.approveAll);
  router.post("/api/candidates/reject-all", candidateRoutes.rejectAll);
  router.post("/api/candidates/:id/approve", candidateRoutes.approveCandidate);
  router.post("/api/candidates/:id/resolve", candidateRoutes.resolveConflict);
  router.post("/api/candidates/:id/reject", candidateRoutes.rejectCandidate);
  router.get("/api/audit", auditRoutes.listAudit);
  router.get("/api/diagnostics", diagnosticsRoutes.listDiagnostics);
  router.get("/api/graph", graphRoutes.graph);
  router.get("/api/graph/entities/:kind/:id", graphRoutes.entity);
  router.post("/api/graph/relationships", graphRoutes.createRelationship);
  router.post("/api/graph/relationships/remove", graphRoutes.removeRelationship);
  router.post("/api/export/preview", exportRoutes.preview);
  router.post("/api/export", exportRoutes.write);
  router.get("/api/team/status", teamRoutes.status);
  router.get("/api/team/onboarding", teamRoutes.onboarding);
  router.get("/api/team/repositories", teamRoutes.repositories);
  router.post("/api/team/validate", teamRoutes.validate);
  router.post("/api/team/connect", teamRoutes.connect);
  router.post("/api/team/login", teamRoutes.login);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const host = req.headers.host;
    const port = req.socket.localPort;
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (!isAllowedReviewOrigin(host, req.headers.origin, port) ||
      (req.headers["sec-fetch-site"] === "cross-site" && url.pathname.startsWith("/api/"))) {
      const diagnosticId = createId("diag");
      process.stderr.write(`Review UI request failed [FORBIDDEN] (diagnostic: ${diagnosticId})\n`);
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Use the local review UI origin.", code: "FORBIDDEN", diagnosticId }));
      return;
    }
    const method = req.method ?? "GET";
    const pathname = url.pathname;

    // Try API routes first
    const match = router.match(method, pathname);
    if (match) {
      try {
        const body = method === "POST" || method === "PATCH" ? await parseBody(req) : undefined;
        const params = Object.fromEntries(Object.entries(match.params).map(([key, value]) => [key, decodeURIComponent(value)]));
        const routeCtx: RouteContext = { params, query: url.searchParams, body, req, res };
        const result = await match.handler(routeCtx);
        const headers: Record<string, string> = {
          "Content-Type": "application/json; charset=utf-8",
          ...(result.headers ?? {}),
        };
        res.writeHead(result.status, headers);
        if (result.body instanceof Buffer) {
          res.end(result.body);
        } else {
          res.end(JSON.stringify(result.body));
        }
      } catch (error) {
        const clientError = error instanceof OpenMembraneClientError ? error : undefined;
        const invalid = error instanceof ZodError || error instanceof SyntaxError || error instanceof URIError;
        const diagnosticId = clientError?.diagnosticId ?? createId("diag");
        const code = clientError?.code ?? (invalid ? "VALIDATION_ERROR" : "REVIEW_UI_ERROR");
        const status = invalid ? 400 : clientError?.status ??
          (code === "MEMORY_NOT_FOUND" || code === "CANDIDATE_NOT_FOUND" || code === "GRAPH_ENTITY_NOT_FOUND" ? 404
            : clientError?.origin === "daemon" ? 422 : clientError ? 503 : 500);
        if (!clientError?.diagnosticId) process.stderr.write(`Review UI request failed [${code}] (diagnostic: ${diagnosticId})\n`);
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: clientError?.message ?? (invalid ? "Invalid request." : "Internal server error"),
          code, diagnosticId,
        }));
      }
      return;
    }

    // Fall back to static files
    const staticResult = await serveStatic(pathname);
    const headers: Record<string, string> = staticResult.headers ?? {};
    if (!headers["Content-Type"] && !(staticResult.body instanceof Buffer)) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }
    res.writeHead(staticResult.status, headers);
    if (staticResult.body instanceof Buffer) {
      res.end(staticResult.body);
    } else if (typeof staticResult.body === "string") {
      res.end(staticResult.body);
    } else {
      res.end(JSON.stringify(staticResult.body));
    }
  });

  return server;
}
