import { realpath, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { normalizeOpenMembraneError, OpenMembraneError } from "@openmembrane/core";
import { endpoints } from "@openmembrane/protocol";
import type { EndpointName, EndpointRequest } from "@openmembrane/protocol";
import type { OpenMembraneService, ProjectRef, ProjectService } from "@openmembrane/service";
import { canonicalStoragePath } from "@openmembrane/service";
import { createId, nowIso } from "@openmembrane/shared";
import { Router } from "../../review-ui/src/router";
import type { RouteResponse } from "../../review-ui/src/router";
import type { DaemonLogger } from "./logging";

type ProjectEndpoint = Exclude<EndpointName, "health">;
type SerializePersistence = NonNullable<Parameters<ProjectService["decideRepositoryBootstrap"]>[1]>;
type Handlers = { [K in ProjectEndpoint]: (project: ProjectService, input: EndpointRequest<K>, logger: DaemonLogger, serialize: SerializePersistence) => Promise<unknown> };

const handlers: Handlers = {
  getRepositoryBootstrapStatus: async (project, input) => {
    const status = await project.getRepositoryBootstrapStatus(
      input.source === undefined ? {} : { source: input.source },
    );
    return input.extractionEnabled === false
      ? { ...status, canScan: false, message: "Repository extraction is disabled by this caller's configuration.", outcome: status.outcome ?? "missing_provider" } : status;
  },
  planRepositoryBootstrap: (project, input) => project.planRepositoryBootstrap({
    selectedPaths: input.selectedPaths,
    ...(input.budget === undefined ? {} : { budget: input.budget }),
    ...(input.confirmExpandedBudget === undefined ? {} : { confirmExpandedBudget: input.confirmExpandedBudget }),
    ...(input.source === undefined ? {} : { source: input.source }),
  }),
  listRepositoryBootstrapRuns: (project, input) => project.listRepositoryBootstrapRuns({
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
  }),
  cancelRepositoryBootstrap: (project, input, _logger, serialize) => project.cancelRepositoryBootstrap(input.runId, serialize),
  updateMemoryCandidate: (project, input) => project.updateMemoryCandidate(input),
  decideRepositoryBootstrap: (project, input, _logger, serialize) => {
    if (input.extractionEnabled === false && input.decision !== "decline") {
      throw new OpenMembraneError({ code: "BOOTSTRAP_PREREQUISITE", message: "Repository extraction is disabled by this caller's configuration." });
    }
    return project.decideRepositoryBootstrap({
      decision: input.decision,
      ...(input.consentToken === undefined ? {} : { consentToken: input.consentToken }),
      ...(input.lookupPullRequests === undefined ? {} : { lookupPullRequests: input.lookupPullRequests }),
      ...(input.selectionToken === undefined ? {} : { selectionToken: input.selectionToken }),
      ...(input.selectedPaths === undefined ? {} : { selectedPaths: input.selectedPaths }),
      ...(input.budget === undefined ? {} : { budget: input.budget }),
      ...(input.confirmExpandedBudget === undefined ? {} : { confirmExpandedBudget: input.confirmExpandedBudget }),
      ...(input.source === undefined ? {} : { source: input.source }),
    }, serialize);
  },
  remember: (project, input) => project.remember(input),
  ingest: (project, input) => project.proposeMemoryFromSession(input),
  getProjectRules: (project, input) => project.getProjectRules(input),
  getRelevantContext: (project, input) => project.getRelevantContext(input),
  searchMemory: (project, input) => project.searchMemory(input),
  listMemories: (project, input) => project.listMemories({
    ...(input.query !== undefined ? { query: input.query } : {}),
    ...(input.types !== undefined ? { types: input.types } : {}),
    ...(input.scopes !== undefined ? { scopes: input.scopes } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  }),
  getMemory: async (project, input) => (await project.getMemory(input.memoryId)) ?? null,
  getCliContext: async (project, input, logger) => {
    const memories = await project.getCliContext({
      ...(input.query !== undefined ? { query: input.query } : {}),
      ...(input.type !== undefined ? { type: input.type } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
    });
    try {
      return { memories, pendingCandidateCount: await project.pendingCandidateCount() };
    } catch (error) {
      const normalized = normalizeOpenMembraneError(error);
      const diagnosticId = createId("diag");
      await logger.write("pending_reminder_failed", diagnosticId, normalized.code);
      return {
        memories, pendingCandidateCount: null,
        pendingReminderError: { code: normalized.code, safeMessage: normalized.safeMessage, diagnosticId },
      };
    }
  },
  listMemoryCandidates: (project, input) => project.listMemoryCandidates(input),
  approveMemoryCandidate: (project, input) => project.approveMemoryCandidate(input),
  listMemoryConflicts: (project, input) => project.listMemoryConflicts(input),
  resolveMemoryConflict: (project, input) => project.resolveMemoryConflict(input),
  rejectMemoryCandidate: (project, input) => project.rejectMemoryCandidate(input),
  approveAllCandidates: (project, input) => project.approveAllCandidates(input),
  rejectAllCandidates: (project, input) => project.rejectAllCandidates(input),
  previewMemoryUpdate: (project, input) => project.previewMemoryUpdate(input),
  updateMemory: (project, input) => project.updateMemory(input),
  supersedeMemory: (project, input) => project.supersedeMemory(input),
  reviewStaleMemories: (project, input) => project.reviewStaleMemories(input),
  exportStaticMemoryFiles: (project, input) => project.exportStaticMemoryFiles(input),
  approveKnowledgeGateRule: (project, input) => project.approveKnowledgeGateRule({
    ...input,
    assertion: input.assertion?.kind === "forbidden_regex" ? {
      kind: input.assertion.kind, pattern: input.assertion.pattern,
      ...(input.assertion.flags !== undefined ? { flags: input.assertion.flags } : {}),
    } : input.assertion,
  }),
  revokeKnowledgeGateRule: (project, input) => project.revokeKnowledgeGateRule(input),
  supersedeKnowledgeGateRule: (project, input) => project.supersedeKnowledgeGateRule(input),
  recordKnowledgeFeedback: (project, input) => project.recordKnowledgeFeedback(input),
  withdrawKnowledgeFeedback: (project, input) => project.withdrawKnowledgeFeedback(input),
  getDiagnostics: (project, input) => project.getDiagnostics(input),
  listAuditLog: (project, input) => project.listAuditLog(input),
  getKnowledgeGraph: (project, input) => project.getKnowledgeGraph({
    ...(input.search !== undefined ? { search: input.search } : {}),
    ...(input.entityKinds !== undefined ? { entityKinds: input.entityKinds } : {}),
    ...(input.relationshipTypes !== undefined ? { relationshipTypes: input.relationshipTypes } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  }),
  getKnowledgeGraphEntity: (project, input) => project.getKnowledgeGraphEntity({ kind: input.kind, id: input.id }),
  createRelationship: (project, input) => project.createRelationship(input),
  removeRelationship: (project, input) => project.removeRelationship({
    relationshipId: input.relationshipId,
    ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
  }),
  configureGitHubTeamMode: (project, input) => project.configureGitHubTeamMode(input),
  getCollaborationStatus: (project, input) => project.getCollaborationStatus(input),
  listCollaborationProposals: (project, input) => project.listCollaborationProposals(input),
  getGitHubTeamOnboarding: (project, input) => project.getGitHubTeamOnboarding(input),
  listGitHubRepositories: (project, input) => project.listGitHubRepositories(input),
  validateGitHubRepository: (project, input) => project.validateGitHubRepository(input),
  connectGitHubTeam: (project, input) => project.connectGitHubTeam(input),
};

const rejectableOperations = new Set<ProjectEndpoint>(["configureGitHubTeamMode", "listGitHubRepositories", "connectGitHubTeam"]);

function isRejected(value: unknown): value is { kind: "rejected"; code: string; message: string } {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "rejected";
}

const collaborationOperations = new Set<ProjectEndpoint>([
  "remember", "ingest", "getProjectRules", "getRelevantContext", "searchMemory", "listMemories", "getMemory", "getCliContext",
  "approveMemoryCandidate", "resolveMemoryConflict", "approveAllCandidates", "updateMemory", "supersedeMemory",
  "reviewStaleMemories", "exportStaticMemoryFiles", "approveKnowledgeGateRule", "getCollaborationStatus", "getKnowledgeGraph", "getKnowledgeGraphEntity",
]);

const retrievalOperations = new Set<ProjectEndpoint>([
  "getProjectRules", "getRelevantContext", "searchMemory", "listMemories", "getMemory", "getCliContext",
  "getKnowledgeGraph", "getKnowledgeGraphEntity",
]);

// These handlers acquire the store queue themselves through the serialize callback.
const selfSerialized = new Set<ProjectEndpoint>(["decideRepositoryBootstrap", "cancelRepositoryBootstrap"]);

export async function safeError(
  logger: DaemonLogger, status: number, code: string, safeMessage: string,
  diagnostic?: { project: ProjectService; operation: string },
): Promise<RouteResponse> {
  const diagnosticId = createId("diag");
  await logger.write("request_failed", diagnosticId, code);
  if (diagnostic) {
    try {
      await diagnostic.project.recordDiagnostic({
        id: diagnosticId, severity: "error", code, message: safeMessage,
        operation: diagnostic.operation, source: "daemon", createdAt: nowIso(),
      });
    } catch (error) {
      await logger.write("diagnostic_persistence_failed", diagnosticId, normalizeOpenMembraneError(error).code);
    }
  }
  return { status, body: { error: { code, safeMessage, diagnosticId } } };
}

export function createDaemonRouter(service: OpenMembraneService, logger: DaemonLogger): Router {
  const router = new Router();
  const queues = new Map<string, Promise<void>>();
  router.get(endpoints.health.path, () => ({ status: 200, body: {} }));

  function operationError(error: unknown, operation: ProjectEndpoint, project?: ProjectService): Promise<RouteResponse> {
    const normalized = normalizeOpenMembraneError(error);
    const status = normalized.code === "CANDIDATE_NOT_FOUND" || normalized.code === "MEMORY_NOT_FOUND" || normalized.code === "GRAPH_ENTITY_NOT_FOUND"
      || normalized.code === "KNOWLEDGE_GATE_RULE_NOT_FOUND" || normalized.code === "KNOWLEDGE_FEEDBACK_NOT_FOUND"
      ? 404 : normalized.code === "UNKNOWN_ERROR" || normalized.code === "STORAGE_ERROR" ? 500 : 422;
    return safeError(logger, status, normalized.code, normalized.safeMessage, project ? { project, operation } : undefined);
  }

  async function withStore<T>(ref: ProjectRef, operation: () => Promise<T>): Promise<T> {
    const path = await canonicalStoragePath(resolve(ref.projectRoot, ref.storageDir ?? ".openmembrane"));
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    const previous = queues.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const completion = new Promise<void>((resolveCompletion) => { release = resolveCompletion; });
    const tail = previous.then(() => completion);
    queues.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (queues.get(key) === tail) queues.delete(key);
    }
  }

  function register<K extends ProjectEndpoint>(name: K): void {
    const definition = endpoints[name];
    router.register(definition.method, definition.path, async ({ params, query, body }) => {
      let raw = body;
      if (definition.method === "GET") {
        try {
          raw = JSON.parse(query.get("input") ?? "");
        } catch {
          return safeError(logger, 400, "VALIDATION_ERROR", "Provide a JSON input query parameter.");
        }
      }
      const parsed = definition.request.safeParse(raw);
      if (!parsed.success) return safeError(logger, 400, "VALIDATION_ERROR", "The request does not match the daemon protocol.");
      const input = parsed.data;
      let projectRoot = resolve(input.projectRoot);
      if ("idField" in definition) {
        let routeId: string;
        try {
          routeId = decodeURIComponent(params.id ?? "");
        } catch {
          return safeError(logger, 400, "VALIDATION_ERROR", "The route ID is invalid.");
        }
        if (!("candidateId" in input ? input.candidateId === routeId : "memoryId" in input && input.memoryId === routeId)) {
          return safeError(logger, 400, "VALIDATION_ERROR", "The route ID must match the request ID.");
        }
      }
      try {
        if (!(await stat(projectRoot)).isDirectory()) throw new Error("Not a directory.");
        projectRoot = await realpath(projectRoot);
      } catch {
        return safeError(logger, 400, "VALIDATION_ERROR", "projectRoot must identify an existing absolute directory.");
      }
      // Supply every routing default explicitly: the daemon's environment is not the caller's.
      const projectId = input.projectId ?? basename(projectRoot);
      if (projectId.trim().length === 0) {
        return safeError(logger, 400, "VALIDATION_ERROR", "Provide an explicit projectId for a filesystem-root project.");
      }
      const ref: ProjectRef = {
        projectRoot,
        projectId,
        storageDir: input.storageDir ?? join(projectRoot, ".openmembrane"),
        storageBackend: input.storageBackend ?? "json",
      };
      try {
        const handleProject = async (project: ProjectService): Promise<RouteResponse> => {
          try {
            if (collaborationOperations.has(name)) {
              const unavailable = await project.checkCollaborationAvailability();
              if (unavailable) return safeError(logger, 503, unavailable.code, unavailable.message, { project, operation: name });
            }
            let result = await handlers[name](project, input as EndpointRequest<K>, logger, (operation) => withStore(ref, operation));
            if (name === "getProjectRules" || name === "getRelevantContext") {
              const bootstrap = await project.getRepositoryBootstrapInvitation();
              if (bootstrap) {
                const context = name === "getProjectRules"
                  ? endpoints.getProjectRules.response.parse(result) : endpoints.getRelevantContext.response.parse(result);
                result = { ...context, repositoryBootstrap: bootstrap };
              }
            }
            const parsedResult = definition.response.parse(result);
            if (rejectableOperations.has(name) && isRejected(parsedResult)) {
              return safeError(logger, 422, parsedResult.code, parsedResult.message, { project, operation: name });
            }
            const response: RouteResponse = { status: 200, body: parsedResult };
            if (retrievalOperations.has(name)) {
              response.afterResponse = async () => {
                try {
                  await withStore(ref, () => project.retryEligiblePublications());
                } catch {
                  await logger.write("publication_retry_failed", createId("diag"), "GITHUB_PUBLICATION_FAILED");
                }
              };
            }
            return response;
          } catch (error) {
            if (selfSerialized.has(name)) {
              return withStore(ref, () => operationError(error, name, project));
            }
            return operationError(error, name, project);
          }
        };
        if (selfSerialized.has(name)) {
          const project = await withStore(ref, () => service.forProject(ref));
          return await handleProject(project);
        }
        return await withStore(ref, async () => handleProject(await service.forProject(ref)));
      } catch (error) {
        return operationError(error, name);
      }
    });
  }
  const names = (Object.keys(handlers) as ProjectEndpoint[])
    .sort((left, right) => Number("idField" in endpoints[left]) - Number("idField" in endpoints[right]));
  for (const name of names) register(name);
  return router;
}
