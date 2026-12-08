import { env } from "node:process";
import { realpath } from "node:fs/promises";
import { normalizeOpenMembraneError, OpenMembraneError, rankMemories } from "@openmembrane/core";
import type { AuditEvent, CreateManualRelationshipInput, DiagnosticEvent, EvidenceFreshness, KnowledgeGraph, KnowledgeGraphEntity, KnowledgeGraphEntityRef, KnowledgeGraphQuery, Relationship, MemoryEntry, MemoryScope, MemorySearchOptions, MemoryType } from "@openmembrane/core";
import { createStores } from "@openmembrane/storage";
import type { StoreSet, StorageBackend } from "@openmembrane/storage";
import { createId, nowIso } from "@openmembrane/shared";
import { createProjectState, resolveProjectRef } from "./factory";
import type { CreateServiceOptions, ProjectRef, ProjectState } from "./factory";
import { createProjectOperations } from "./operations";
import { createGraphRelationship, getKnowledgeGraph, getKnowledgeGraphEntity, removeGraphRelationship } from "./knowledgeGraph";
import { canonicalStoragePath } from "./storagePath";
import { EvidenceFreshnessChecker } from "./repositoryEvidence";

export type ProjectService = ReturnType<typeof createProjectOperations> & {
  projectId: string;
  storageDir: string;
  getRepositoryBootstrapStatus: (input?: { source?: "snapshot" | "working_tree" }) => ReturnType<ProjectState["repositoryBootstrap"]["status"]>;
  getRepositoryBootstrapInvitation: ProjectState["repositoryBootstrap"]["invitation"];
  planRepositoryBootstrap: ProjectState["repositoryBootstrap"]["plan"];
  cancelRepositoryBootstrap: ProjectState["repositoryBootstrap"]["cancel"];
  listRepositoryBootstrapRuns: ProjectState["repositoryBootstrap"]["listRuns"];
  decideRepositoryBootstrap: ProjectState["repositoryBootstrap"]["decide"];
  listMemories: (options?: { query?: string; types?: MemoryType[]; scopes?: MemoryScope[]; limit?: number }) => Promise<Array<MemoryEntry & { evidenceFreshness?: EvidenceFreshness }>>;
  getMemory: (id: string) => Promise<(MemoryEntry & { evidenceFreshness?: EvidenceFreshness }) | undefined>;
  getCliContext: (options?: { query?: string; type?: MemoryType; scope?: MemoryScope }) => Promise<MemoryEntry[]>;
  pendingCandidateCount: () => Promise<number>;
  recordDiagnostic: (event: Omit<DiagnosticEvent, "projectId">) => Promise<void>;
  listReviewAuditLog: (limit: number) => Promise<AuditEvent[]>;
  listRelationships: () => Promise<Relationship[]>;
  listRelationshipEvidence: () => Promise<Relationship[]>;
  getKnowledgeGraph: (query?: KnowledgeGraphQuery) => Promise<KnowledgeGraph>;
  getKnowledgeGraphEntity: (ref: KnowledgeGraphEntityRef) => Promise<KnowledgeGraphEntity>;
  refreshDerivedRelationships: () => Promise<Relationship[]>;
  refreshInferredRelationships: () => Promise<Relationship[]>;
  createRelationship: (input: CreateManualRelationshipInput) => Promise<Relationship>;
  removeRelationship: (input: { relationshipId: string; rationale?: string }) => Promise<Relationship>;
  retryEligiblePublications: () => Promise<void>;
  checkCollaborationAvailability: () => ReturnType<ProjectState["githubTeamService"]["checkAvailability"]>;
  listCandidates: (options?: { limit?: number }) => ReturnType<ReturnType<typeof createProjectOperations>["listMemoryCandidates"]>;
  approveCandidate: (input: { candidateId: string }) => ReturnType<ReturnType<typeof createProjectOperations>["approveMemoryCandidate"]>;
  rejectCandidate: (input: { candidateId: string; reason?: string }) => ReturnType<ReturnType<typeof createProjectOperations>["rejectMemoryCandidate"]>;
};

export class OpenMembraneService {
  private readonly stores = new Map<string, Promise<StoreSet>>();
  private readonly projects = new Map<string, Promise<{ service: ProjectService; state: ProjectState }>>();
  private closed = false;

  constructor(private readonly options: CreateServiceOptions = {}) {}

  async forProject(ref: ProjectRef): Promise<ProjectService> {
    return (await this.project(ref)).service;
  }

  // Exposes service-owned state for integration fixtures.
  async projectState(ref: ProjectRef): Promise<ProjectState> {
    return (await this.project(ref)).state;
  }

  private async project(ref: ProjectRef): Promise<{ service: ProjectService; state: ProjectState }> {
    if (this.closed) throw new Error("OpenMembraneService is closed.");
    const routing = resolveProjectRef(ref);
    const resolved = resolveProjectRef({
      ...ref, projectRoot: await realpath(routing.projectRoot), storageDir: routing.storageDir,
    });
    resolved.storageDir = await canonicalStoragePath(resolved.storageDir);
    if (this.closed) throw new Error("OpenMembraneService is closed.");
    const backend: StorageBackend = ref.storageBackend ?? (env.OPENMEMBRANE_STORAGE_BACKEND === "sqlite" ? "sqlite" : "json");
    const pathKey = (path: string): string => process.platform === "win32" ? path.toLowerCase() : path;
    const storeKey = JSON.stringify([pathKey(resolved.storageDir), backend]);
    const key = JSON.stringify([storeKey, pathKey(resolved.projectRoot), resolved.projectId]);
    let promise = this.projects.get(key);
    if (!promise) {
      let stores = this.stores.get(storeKey);
      if (!stores) {
        stores = createStores({ backend, baseDir: resolved.storageDir });
        this.stores.set(storeKey, stores);
        void stores.catch(() => this.stores.delete(storeKey));
      }
      promise = stores.then(async (storeSet) => {
        const state = await createProjectState({ ...resolved, storageBackend: backend }, this.options, storeSet);
        try {
          await state.relationshipService.syncInferred(resolved.projectId);
        } catch (error) {
          if (!(error instanceof OpenMembraneError) || error.code !== "STORAGE_INVALID_JSON") throw error;
          try {
            await state.diagnosticsLogStore.append({
              id: createId("diag"),
              projectId: resolved.projectId,
              severity: "warning",
              code: error.code,
              message: error.safeMessage,
              operation: "relationship_initialization",
              source: "core",
              createdAt: nowIso(),
            });
          } catch (diagnosticError) {
            const diagnosticFailure = normalizeOpenMembraneError(diagnosticError);
            console.error(`Failed to persist relationship-initialization diagnostic [${diagnosticFailure.code}].`);
          }
        }
        const operations = createProjectOperations(state);
        const service: ProjectService = {
          ...operations,
          projectId: resolved.projectId,
          storageDir: resolved.storageDir,
          getRepositoryBootstrapStatus: (input) => state.repositoryBootstrap.status(input?.source),
          getRepositoryBootstrapInvitation: () => state.repositoryBootstrap.invitation(),
          planRepositoryBootstrap: (input) => state.repositoryBootstrap.plan(input),
          cancelRepositoryBootstrap: (runId, serialize) => state.repositoryBootstrap.cancel(runId, serialize),
          listRepositoryBootstrapRuns: (input) => state.repositoryBootstrap.listRuns(input),
          decideRepositoryBootstrap: (input, serialize) => state.repositoryBootstrap.decide(input, serialize),
          async listMemories(options = {}) {
            await state.githubTeamService.refreshBeforeRetrieval(resolved.projectId);
            const freshness = new EvidenceFreshnessChecker(state.projectRoot);
            const query: MemorySearchOptions = {};
            if (options.types) query.types = options.types;
            if (options.scopes) query.scopes = options.scopes;
            if (options.limit !== undefined) query.limit = options.limit;
            if (options.query) {
              const matches = await state.memoryStore.search(resolved.projectId, options.query, { ...query, limit: null });
              return Promise.all(matches.filter((memory) => memory.status === "active").slice(0, options.limit ?? 20)
                .map(memory => freshness.annotate(memory)));
            }
            const memories = await state.memoryStore.list(resolved.projectId);
            return Promise.all(memories.filter((memory) =>
              memory.status === "active" &&
              (!options.types || options.types.includes(memory.type)) &&
              (!options.scopes || options.scopes.includes(memory.scope))
            ).slice(0, options.limit).map(memory => freshness.annotate(memory)));
          },
          async getMemory(id) {
            await state.githubTeamService.refreshBeforeRetrieval(resolved.projectId);
            const memory = await state.memoryStore.findById(resolved.projectId, id);
            return memory && new EvidenceFreshnessChecker(state.projectRoot).annotate(memory);
          },
          async getCliContext(options = {}) {
            await state.githubTeamService.refreshBeforeRetrieval(resolved.projectId);
            let memories = options.query
              ? await state.memoryStore.search(resolved.projectId, options.query, {
                ...(options.type ? { types: [options.type] } : {}),
                ...(options.scope ? { scopes: [options.scope] } : {}),
                limit: null,
              })
              : await state.memoryStore.list(resolved.projectId);
            if (!options.query) {
              if (options.type) memories = memories.filter((memory) => memory.type === options.type);
              if (options.scope) memories = memories.filter((memory) => memory.scope === options.scope);
            }
            memories = memories.filter((memory) => memory.status === "active");
            return options.query && memories.length > 0
              ? rankMemories(memories, options.query, "context").slice(0, 20).map((scored) => scored.entry)
              : memories;
          },
          async pendingCandidateCount() {
            return (await state.pendingCandidateStore.list(resolved.projectId)).length;
          },
          recordDiagnostic: (event) => state.diagnosticsLogStore.append({ ...event, projectId: resolved.projectId }),
          listReviewAuditLog: (limit) => operations.listAuditLog({ limit, order: "append" }),
          listRelationships: () => state.relationshipService.list(resolved.projectId),
          listRelationshipEvidence: () => state.relationshipService.listEvidence(resolved.projectId),
          async getKnowledgeGraph(query = {}) {
            await state.githubTeamService.refreshBeforeRetrieval(resolved.projectId);
            return getKnowledgeGraph(state, resolved.projectId, query);
          },
          async getKnowledgeGraphEntity(ref) {
            await state.githubTeamService.refreshBeforeRetrieval(resolved.projectId);
            return getKnowledgeGraphEntity(state, resolved.projectId, ref);
          },
          refreshDerivedRelationships: () => state.relationshipService.syncDerived(resolved.projectId),
          refreshInferredRelationships: () => state.relationshipService.syncInferred(resolved.projectId),
          createRelationship: (input) => createGraphRelationship(state, resolved.projectId, input),
          removeRelationship: (input) => removeGraphRelationship(state, resolved.projectId, input),
          async retryEligiblePublications() {
            await state.githubTeamService.retryEligiblePublications(resolved.projectId);
          },
          checkCollaborationAvailability: () => state.githubTeamService.checkAvailability(resolved.projectId),
          async listCandidates(input = {}) {
            const candidates = await state.pendingCandidateStore.list(resolved.projectId);
            return candidates.slice(0, input.limit);
          },
          approveCandidate: (input) => operations.approveMemoryCandidate(input),
          rejectCandidate: (input) => operations.rejectMemoryCandidate(input),
        };
        return { service, state };
      });
      this.projects.set(key, promise);
      void promise.catch(() => this.projects.delete(key));
    }
    return promise;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled(this.projects.values());
    const results = await Promise.allSettled([...this.stores.values()].map(async (stores) => (await stores).close?.()));
    this.projects.clear();
    this.stores.clear();
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length > 0) throw new AggregateError(failures.map((result) => result.reason), "Failed to close project stores.");
  }
}

export function createOpenMembraneService(options: CreateServiceOptions = {}): OpenMembraneService {
  return new OpenMembraneService(options);
}
