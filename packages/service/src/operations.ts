import { resolve } from "node:path";
import { memoryIdForCandidate, rankMemories, annotateConflicts, SecretDetector, OpenMembraneError, mapPipelineResult, normalizeOpenMembraneError, type Confidence, type ConflictResolution, type ConflictResult, type MemoryUpdateFields, type MemoryUpdateResolution, type DiagnosticSeverity, type IngestionRequest, type IngestionResult, type MemoryCandidate, type MemoryScope, type MemorySearchOptions, type MemoryType, type SecretFinding } from "@openmembrane/core";
import type { ExportTarget } from "@openmembrane/exporters";
import { createId, nowIso } from "@openmembrane/shared";
import type { CollaborationProposal, MemoryEntry, StageMemory } from "@openmembrane/core";
import type { PublishAcceptedMemoryResult } from "./collaboration/GitHubTeamService";
import { githubTeamHost, parseRepositoryReference } from "./collaboration/GitHubTeamOnboarding";
import type { ProjectState } from "./factory";
import { createKnowledgeGateOperations } from "./knowledgeGate";
import { EvidenceFreshnessChecker } from "./repositoryEvidence";

type OpenMembraneMcpContext = ProjectState;

function resolveProjectId(context: ProjectState, _projectId?: string): string {
  return context.defaultProjectId;
}

const ruleTypes: MemoryType[] = [
  "coding_rule",
  "architecture_decision",
  "known_gotcha",
  "testing_rule",
  "deployment_rule",
  "security_rule",
  "forbidden_pattern"
];

export interface ProjectScopedInput {
  projectId?: string | undefined;
}

export interface ProposeMemoryInput extends ProjectScopedInput {
  extractionEnabled?: false | undefined;
  transcript?: string | undefined;
  summary?: string | undefined;
  tool?: string | undefined;
  sessionId?: string | undefined;
  metadata?: Record<string, string | number | boolean> | undefined;
}

export interface GetProjectRulesInput extends ProjectScopedInput {
  scope?: MemoryScope | undefined;
  limit?: number | undefined;
}

export interface GetRelevantContextInput extends ProjectScopedInput {
  query: string;
  scope?: MemoryScope | undefined;
  limit?: number | undefined;
}

export interface SearchMemoryInput extends ProjectScopedInput {
  query?: string | undefined;
  scopes?: MemoryScope[] | undefined;
  types?: MemoryType[] | undefined;
  tags?: string[] | undefined;
  limit?: number | undefined;
}

export interface ConfigureGitHubTeamModeInput extends ProjectScopedInput {
  repository: { host: string; owner: string; name: string };
}

export type GetCollaborationStatusInput = ProjectScopedInput;

export interface ListCollaborationProposalsInput extends ProjectScopedInput {
  limit?: number | undefined;
}

export type GetGitHubTeamOnboardingInput = ProjectScopedInput;

export interface ListGitHubRepositoriesInput extends ProjectScopedInput {
  query?: string | undefined;
  page?: number | undefined;
}

export interface ValidateGitHubRepositoryInput extends ProjectScopedInput {
  repository: string;
}

export interface ConnectGitHubTeamModeInput extends ProjectScopedInput {
  repository: { host?: string | undefined; owner: string; name: string };
  confirmReplace?: boolean | undefined;
}

export interface ListMemoryCandidatesInput extends ProjectScopedInput {
  limit?: number | null | undefined;
  runId?: string | undefined;
}

export interface UpdateMemoryCandidateInput extends ProjectScopedInput {
  candidateId: string;
  runId: string;
  expectedUpdatedAt: string;
  content?: string | undefined;
  type?: MemoryType | undefined;
  scope?: MemoryScope | undefined;
  reason?: string | undefined;
  tags?: string[] | undefined;
}

export interface ApproveMemoryCandidateInput extends ProjectScopedInput {
  candidateId: string;
}

export interface ResolveMemoryConflictInput extends ProjectScopedInput {
  candidateId: string;
  conflictToken: string;
  resolution: ConflictResolution;
  content?: string | undefined;
  reason?: string | undefined;
}

export interface RejectMemoryCandidateInput extends ProjectScopedInput {
  candidateId: string;
  reason?: string | undefined;
}

export interface ExportStaticMemoryFilesInput extends ProjectScopedInput {
  preview?: boolean | undefined;
  targets?: ExportTarget[] | undefined;
  outputDir?: string | undefined;
  includeConfidential?: boolean | undefined;
}

export interface GetDiagnosticsInput extends ProjectScopedInput {
  severity?: DiagnosticSeverity | undefined;
  code?: string | undefined;
  limit?: number | undefined;
}

export interface ListAuditLogInput extends ProjectScopedInput {
  limit?: number | undefined;
  order?: "timestamp" | "append" | undefined;
}

export interface SupersedeMemoryInput extends ProjectScopedInput {
  memoryId: string;
  reason?: string | undefined;
  replacementId?: string | undefined;
}

export interface UpdateMemoryInput extends ProjectScopedInput {
  memoryId: string;
  content?: string | undefined;
  type?: MemoryType | undefined;
  scope?: MemoryScope | undefined;
  tags?: string[] | undefined;
  conflictResolution?: MemoryUpdateResolution | undefined;
}

export interface ReviewStaleMemoriesInput extends ProjectScopedInput {
  staleAfterMonths?: number | undefined;
}

export interface ApproveAllCandidatesInput extends ProjectScopedInput {
  runId?: string | undefined;
}

export interface RejectAllCandidatesInput extends ProjectScopedInput {
  reason?: string | undefined;
  runId?: string | undefined;
}

export interface RememberItemInput {
  content: string;
  type: MemoryType;
  scope?: MemoryScope | undefined;
  confidence?: Confidence | undefined;
  tags?: string[] | undefined;
}

export interface RememberInput extends ProjectScopedInput {
  content?: string | undefined;
  type?: MemoryType | undefined;
  scope?: MemoryScope | undefined;
  confidence?: Confidence | undefined;
  tags?: string[] | undefined;
  items?: RememberItemInput[] | undefined;
}

async function withInferredRelationshipRefresh<T>(
  context: ProjectState,
  projectId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const result = await operation();
  try {
    await context.relationshipService.syncInferred(projectId);
  } catch (error) {
    const normalized = normalizeOpenMembraneError(error);
    try {
      await context.diagnosticsLogStore.append({
        id: createId("diag"),
        projectId,
        severity: "warning",
        code: normalized.code,
        message: `Inferred relationship refresh failed after a memory mutation: ${normalized.safeMessage}`,
        operation: "relationship_refresh",
        source: "core",
        createdAt: nowIso(),
      });
    } catch (diagnosticError) {
      const diagnosticFailure = normalizeOpenMembraneError(diagnosticError);
      console.error(`Failed to persist relationship-refresh diagnostic [${diagnosticFailure.code}].`);
    }
  }
  return result;
}

export function createProjectOperations(context: ProjectState) {
  return {
    proposeMemoryFromSession: async (input: ProposeMemoryInput) => {
      const request: IngestionRequest = {
        projectId: resolveProjectId(context, input.projectId)
      };
      if (input.transcript) {
        request.transcript = input.transcript;
      }
      if (input.summary) {
        request.summary = input.summary;
      }
      if (input.tool) {
        request.tool = input.tool;
      }
      if (input.sessionId) {
        request.sessionId = input.sessionId;
      }
      if (input.metadata) {
        request.metadata = input.metadata;
      }
      const ingestionService = input.extractionEnabled === false ? context.localIngestionService : context.ingestionService;
      const staging = await githubStaging(context, request.projectId);
      const result = await ingestionService.ingest(request, staging?.options);
      return withInferredRelationshipRefresh(context, request.projectId, () =>
        publishAcceptedInGitHubMode(context, request.projectId, result, staging));
    },

    getProjectRules: async (input: GetProjectRulesInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      await context.githubTeamService.refreshBeforeRetrieval(projectId);
      const options: MemorySearchOptions = {
        limit: input.limit ?? 50,
        types: ruleTypes
      };
      if (input.scope) {
        options.scopes = [input.scope];
      }
      const rules = await context.memoryStore.search(projectId, "", options);
      const pending = await context.pendingCandidateStore.list(projectId);
      return { rules, pendingCandidateCount: pending.length };
    },

    getRelevantContext: async (input: GetRelevantContextInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      await context.githubTeamService.refreshBeforeRetrieval(projectId);
      const limit = input.limit ?? 10;
      const options: MemorySearchOptions = {
        limit: null
      };
      if (input.scope) {
        options.scopes = [input.scope];
      }
      const candidates = await context.memoryStore.search(projectId, input.query, options);
      const ranked = rankMemories(candidates, input.query, "context", undefined, input.scope)
        .slice(0, limit);
      const annotated = annotateConflicts(ranked);
      const memories = annotated.map((scored) => {
        if (scored.conflicts && scored.conflicts.length > 0) {
          return { ...scored.entry, conflicts: scored.conflicts };
        }
        return scored.entry;
      });
      const pending = await context.pendingCandidateStore.list(projectId);
      return { memories, pendingCandidateCount: pending.length };
    },

    searchMemory: async (input: SearchMemoryInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      await context.githubTeamService.refreshBeforeRetrieval(projectId);
      const limit = input.limit ?? 20;
      const options: MemorySearchOptions = {
        limit: null
      };
      if (input.scopes) {
        options.scopes = input.scopes;
      }
      if (input.types) {
        options.types = input.types;
      }
      if (input.tags) {
        options.tags = input.tags;
      }
      const candidates = await context.memoryStore.search(projectId, input.query ?? "", options);
      const searchScope = input.scopes?.length === 1 ? input.scopes[0] : undefined;
      return rankMemories(candidates, input.query ?? "", "search", undefined, searchScope)
        .slice(0, limit)
        .map((scored) => scored.entry);
    },

    configureGitHubTeamMode: async (input: ConfigureGitHubTeamModeInput) => context.githubTeamService.configure({
      projectId: resolveProjectId(context, input.projectId),
      repository: input.repository,
    }),

    getCollaborationStatus: async (input: GetCollaborationStatusInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      const config = await context.collaborationStore.getProjectConfig(projectId);
      const proposals = await context.collaborationStore.listProposals(projectId);
      const counts = proposalCounts(proposals);
      const retries = proposals
        .filter((proposal) => proposal.state === "sync_failed" && proposal.retry.nextAttemptAt !== undefined)
        .map((proposal) => ({ memoryId: proposal.memory.id, attempts: proposal.retry.attempts, nextAttemptAt: proposal.retry.nextAttemptAt as string }));
      return config === undefined
        ? { mode: "local_private" as const, proposals: counts, retries }
        : {
          mode: config.mode, repository: config.repository,
          ...(config.repositoryInitialized === undefined ? {} : { repositoryInitialized: config.repositoryInitialized }),
          proposals: counts, retries,
        };
    },

    listCollaborationProposals: async (input: ListCollaborationProposalsInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      const [proposals, events] = await Promise.all([
        context.collaborationStore.listProposals(projectId),
        context.collaborationStore.listEvents(projectId),
      ]);
      return {
        proposals: proposals
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, input.limit ?? 50)
          .map(({ memory, operation, state, review, retry, createdAt, updatedAt }) => ({
            memoryId: memory.id, content: memory.content, operation: operation ?? "upsert" as const, state,
            ...(review === undefined ? {} : { review }),
            retry, createdAt, updatedAt,
            history: events
              .filter((event) => event.memoryId === memory.id)
              .map(({ type, createdAt: eventCreatedAt, reviewUrl, closedBy }) => ({
                type, createdAt: eventCreatedAt,
                ...(reviewUrl === undefined ? {} : { reviewUrl }),
                ...(closedBy === undefined ? {} : { closedBy }),
              })),
          })),
      };
    },

    getGitHubTeamOnboarding: async (input: GetGitHubTeamOnboardingInput) =>
      context.githubTeamService.inspectOnboarding(resolveProjectId(context, input.projectId)),

    listGitHubRepositories: async (input: ListGitHubRepositoriesInput) => context.githubTeamService.listRepositories({
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.page === undefined ? {} : { page: input.page }),
    }),

    validateGitHubRepository: async (input: ValidateGitHubRepositoryInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      const repository = parseRepositoryReference(input.repository);
      if (repository === undefined) {
        return {
          kind: "invalid" as const,
          code: "GITHUB_REPOSITORY_REFERENCE_INVALID" as const,
          message: "Enter an existing GitHub.com repository as owner/name or https://github.com/owner/name.",
        };
      }
      return context.githubTeamService.validateRepository(projectId, repository);
    },

    connectGitHubTeam: async (input: ConnectGitHubTeamModeInput) => context.githubTeamService.connect({
      projectId: resolveProjectId(context, input.projectId),
      repository: { host: input.repository.host ?? githubTeamHost, owner: input.repository.owner, name: input.repository.name },
      ...(input.confirmReplace === undefined ? {} : { confirmReplace: input.confirmReplace }),
    }),

    listMemoryCandidates: async (input: ListMemoryCandidatesInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      const candidates = await context.pendingCandidateStore.list(projectId);
      const freshness = new EvidenceFreshnessChecker(context.projectRoot);
      return Promise.all(candidates
        .filter(candidate => input.runId === undefined || candidate.source.repository?.runId === input.runId)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, input.limit === null ? undefined : input.limit ?? 50)
        .map(candidate => freshness.annotate(candidate)));
    },

    updateMemoryCandidate: async (input: UpdateMemoryCandidateInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      return new EvidenceFreshnessChecker(context.projectRoot).annotate(await context.approvalService.updateRepositoryCandidate(projectId, {
        candidateId: input.candidateId, runId: input.runId, expectedUpdatedAt: input.expectedUpdatedAt,
        ...(input.content === undefined ? {} : { content: input.content }),
        ...(input.type === undefined ? {} : { type: input.type }),
        ...(input.scope === undefined ? {} : { scope: input.scope }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.tags === undefined ? {} : { tags: input.tags }),
      }, () => withdrawQueuedProposals(context, projectId, [input.candidateId])));
    },

    approveMemoryCandidate: async (input: ApproveMemoryCandidateInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      return new EvidenceFreshnessChecker(context.projectRoot).annotate(await withInferredRelationshipRefresh(context, projectId, () =>
        approveCandidateInGitHubMode(context, projectId, input.candidateId)));
    },

    listMemoryConflicts: async (input: ListMemoryCandidatesInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      const freshness = new EvidenceFreshnessChecker(context.projectRoot);
      const items = (await context.conflictService.list(projectId))
        .filter(({ candidate }) => input.runId === undefined || candidate.source.repository?.runId === input.runId);
      return Promise.all(items.slice(0, input.limit === null ? undefined : input.limit ?? 50).map(async (item) => ({
        candidate: await freshness.annotate(item.candidate),
        conflicts: await annotateConflictingMemories(freshness, item.conflicts),
        conflictToken: item.conflictToken,
      })));
    },

    resolveMemoryConflict: async (input: ResolveMemoryConflictInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      return withInferredRelationshipRefresh(context, projectId, async () => {
        const staging = await githubStaging(context, projectId);
        const memory = await context.conflictService.resolve(projectId, {
          candidateId: input.candidateId, conflictToken: input.conflictToken, resolution: input.resolution,
          ...(input.content === undefined ? {} : { content: input.content }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        }, {
          ...staging?.options,
          beforeChange: () => withdrawQueuedProposals(context, projectId, [input.candidateId]),
        });
        return {
          projectId, candidateId: input.candidateId, resolution: input.resolution,
          ...(memory === undefined ? {} : {
            memory: await new EvidenceFreshnessChecker(context.projectRoot).annotate(await publishStaged(context, projectId, memory, staging)),
          }),
        };
      });
    },

    rejectMemoryCandidate: async (input: RejectMemoryCandidateInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      return withInferredRelationshipRefresh(context, projectId, async () => {
        await withdrawQueuedProposals(context, projectId, [input.candidateId]);
        await context.approvalService.reject(projectId, input.candidateId, input.reason);
        return {
          projectId,
          candidateId: input.candidateId,
          rejected: true
        };
      });
    },

    exportStaticMemoryFiles: async (input: ExportStaticMemoryFilesInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      await context.githubTeamService.refreshBeforeRetrieval(projectId);
      const memories = await context.memoryStore.list(projectId);
      const outputDir = resolve(context.projectRoot, input.outputDir ?? ".");

      const options = {
        ...(input.targets !== undefined ? { targets: input.targets } : {}),
        ...(input.includeConfidential !== undefined ? { includeConfidential: input.includeConfidential } : {}),
      };
      return input.preview
        ? context.exportService.preview(projectId, memories, options)
        : context.exportService.write({ projectId, memories, outputDir, ...options });
    },

    getDiagnostics: async (input: GetDiagnosticsInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      const query = {
        limit: input.limit ?? 100
      };
      if (input.severity) {
        Object.assign(query, { severity: input.severity });
      }
      if (input.code) {
        Object.assign(query, { code: input.code });
      }
      return context.diagnosticsLogStore.list(projectId, query);
    },

    supersedeMemory: async (input: SupersedeMemoryInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      return withInferredRelationshipRefresh(context, projectId, async () => {
        if (await isGitHubTeamMode(context, projectId)) {
          const existing = await context.memoryStore.findById(projectId, input.memoryId);
          if (existing === undefined) {
            throw new OpenMembraneError({
              code: "MEMORY_NOT_FOUND",
              message: `Memory ${input.memoryId} was not found.`,
              safeMessage: "The memory was not found.",
              details: { memoryId: input.memoryId },
            });
          }
          if (existing.status === "superseded") {
            throw new OpenMembraneError({
              code: "MEMORY_ALREADY_SUPERSEDED",
              message: `Memory ${input.memoryId} is already superseded.`,
              safeMessage: "The memory is already superseded.",
              details: { memoryId: input.memoryId },
            });
          }
          return { ...existing, ...await context.githubTeamService.supersedeMemory(existing) };
        }
        const superseded = await context.memoryStore.supersede(projectId, input.memoryId, input.replacementId);
        await context.auditLogStore.append({
          id: createId("audit"),
          projectId,
          type: "memory_superseded",
          entityId: input.memoryId,
          createdAt: nowIso(),
          details: {
            reason: new SecretDetector().redactForAudit(input.reason ?? "Superseded via tool."),
            replacementId: input.replacementId
          }
        });
        return superseded;
      });
    },

    updateMemory: async (input: UpdateMemoryInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      return withInferredRelationshipRefresh(context, projectId, async () => {
        if (await isGitHubTeamMode(context, projectId)) {
          const { updated, conflicts } = await context.updateService.prepare(projectId, input.memoryId, updateFields(input), input.conflictResolution);
          const removals = input.conflictResolution?.resolution === "replace_existing" ? conflicts.map(({ memory }) => memory.id) : [];
          const result = await context.githubTeamService.updateProposal(input.memoryId, updated, removals);
          if (input.conflictResolution !== undefined && result.kind !== "rejected") {
            await context.updateService.recordResolution(projectId, input.memoryId, input.conflictResolution, conflicts);
          }
          return { ...updated, ...result };
        }
        return new EvidenceFreshnessChecker(context.projectRoot).annotate(await context.updateService.update(
          projectId, input.memoryId, updateFields(input), input.conflictResolution));
      });
    },

    previewMemoryUpdate: async (input: Omit<UpdateMemoryInput, "conflictResolution">) => {
      const projectId = resolveProjectId(context, input.projectId);
      const { conflicts, conflictToken } = await context.updateService.preview(projectId, input.memoryId, updateFields(input));
      return {
        projectId, memoryId: input.memoryId,
        conflicts: await annotateConflictingMemories(new EvidenceFreshnessChecker(context.projectRoot), conflicts),
        ...(conflictToken === undefined ? {} : { conflictToken }),
      };
    },

    listAuditLog: async (input: ListAuditLogInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      const events = await context.auditLogStore.list(projectId);
      const ordered = input.order === "append"
        ? events.reverse()
        : events.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      return ordered.slice(0, input.limit ?? 100);
    },

    approveAllCandidates: async (input: ApproveAllCandidatesInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      return withInferredRelationshipRefresh(context, projectId, async () => {
        if (!await isGitHubTeamMode(context, projectId)) {
          const result = await context.approvalService.approveAll(projectId, {
            ...(input.runId === undefined ? {} : { runId: input.runId }),
          });
          const freshness = new EvidenceFreshnessChecker(context.projectRoot);
          return { ...result, approved: await Promise.all(result.approved.map(memory => freshness.annotate(memory))) };
        }
        const candidates = (await context.pendingCandidateStore.list(projectId)).filter(candidate =>
          input.runId === undefined || candidate.source.repository?.runId === input.runId);
        const approved: unknown[] = [];
        const skipped: Array<{ candidateId: string; reason: string }> = [];
        for (const candidate of candidates) {
          // Publishing sends the memory to GitHub, so a confidential one needs its own decision.
          if (candidate.sensitivity === "confidential") {
            skipped.push({
              candidateId: candidate.id,
              reason: "This candidate is confidential. Approve it individually to share it with the team repository.",
            });
            continue;
          }
          try {
            approved.push(await approveCandidateInGitHubMode(context, projectId, candidate.id));
          } catch (error) {
            if (error instanceof OpenMembraneError && (error.code === "CANDIDATE_NOT_FOUND" || error.code === "SECRET_CANDIDATE" || error.code === "MEMORY_CONFLICT")) {
              skipped.push({ candidateId: candidate.id, reason: error.safeMessage });
            } else {
              throw error;
            }
          }
        }
        return { projectId, approved, skipped };
      });
    },

    rejectAllCandidates: async (input: RejectAllCandidatesInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      return withInferredRelationshipRefresh(context, projectId, async () => {
        const candidates = await context.pendingCandidateStore.list(projectId);
        await withdrawQueuedProposals(context, projectId, candidates
          .filter((candidate) => input.runId === undefined || candidate.source.repository?.runId === input.runId)
          .map((candidate) => candidate.id));
        return context.approvalService.rejectAll(projectId, input.reason, input.runId);
      });
    },

    remember: async (input: RememberInput) => {
      const projectId = resolveProjectId(context, input.projectId);

      // Normalize single vs batch
      let items: RememberItemInput[];
      if (input.items && input.items.length > 0) {
        items = input.items;
      } else if (input.content && input.type) {
        items = [{
          content: input.content,
          type: input.type,
          scope: input.scope,
          confidence: input.confidence,
          tags: input.tags
        }];
      } else {
        throw new OpenMembraneError({
          code: "VALIDATION_ERROR",
          message: "Either content+type or items[] is required.",
          safeMessage: "Provide content and type for a single memory, or items[] for batch."
        });
      }

      const secretDetector = new SecretDetector();
      const redactions: SecretFinding[] = [];
      const candidates: MemoryCandidate[] = items.map((item) => {
        const { redactedText, findings } = secretDetector.redact(item.content);
        redactions.push(...findings);
        return {
          id: createId("cand"),
          projectId,
          type: item.type,
          content: redactedText,
          scope: item.scope ?? "unknown",
          confidence: item.confidence ?? "medium",
          sensitivity: "internal" as const,
          source: { kind: "manual" as const },
          reason: "Direct AI-side extraction via remember tool.",
          recommendedAction: "auto_save" as const,
          tags: item.tags ?? [],
          createdAt: nowIso(),
          updatedAt: nowIso()
        };
      });

      const staging = await githubStaging(context, projectId);
      const result = await context.pipeline.processStructured(projectId, candidates, staging?.options);
      return withInferredRelationshipRefresh(context, projectId, () =>
        publishAcceptedInGitHubMode(context, projectId, mapPipelineResult({ ...result, redactions }), staging));
    },

    reviewStaleMemories: async (input: ReviewStaleMemoriesInput) => {
      const projectId = resolveProjectId(context, input.projectId);
      const months = input.staleAfterMonths ?? 6;
      const cutoff = new Date();
      cutoff.setMonth(cutoff.getMonth() - months);
      const cutoffIso = cutoff.toISOString();

      await context.githubTeamService.refreshBeforeRetrieval(projectId);
      const memories = await context.memoryStore.list(projectId);
      const freshness = new EvidenceFreshnessChecker(context.projectRoot);
      return Promise.all(memories
        .filter((memory) => memory.updatedAt < cutoffIso)
        .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
        .map(memory => freshness.annotate(memory)));
    },

    ...createKnowledgeGateOperations(context),
  };
}

function updateFields({ content, type, scope, tags }: UpdateMemoryInput): MemoryUpdateFields {
  return { content, type, scope, tags };
}

async function annotateConflictingMemories(freshness: EvidenceFreshnessChecker, conflicts: readonly ConflictResult[]) {
  return Promise.all(conflicts.map(async ({ memory, kind }) => ({ memory: await freshness.annotate(memory), kind })));
}

type GitHubModeIngestionResult = IngestionResult & {
  proposalCount?: number;
  proposals?: Array<{ memoryId: string; state: string; nextAttemptAt?: string }>;
};

async function publishAcceptedInGitHubMode(
  context: OpenMembraneMcpContext,
  projectId: string,
  result: IngestionResult,
  staging: GitHubStaging | undefined,
): Promise<GitHubModeIngestionResult> {
  if (staging === undefined || result.saved.length === 0) return result;

  for (const { memory } of staging.accepted) await recordGitHubProposalStaging(context, projectId, memory.id);
  const proposals: Array<{ memoryId: string; state: string; nextAttemptAt?: string }> = [];
  for (const { memory, removals, recorded } of staging.accepted) {
    proposals.push(publicationSummary(memory.id, await context.githubTeamService.publishAcceptedMemory(memory, removals, recorded)));
  }
  return { ...result, savedCount: 0, saved: [], proposalCount: proposals.length, proposals };
}

async function approveCandidateInGitHubMode(
  context: OpenMembraneMcpContext,
  projectId: string,
  candidateId: string,
): Promise<MemoryEntry | (MemoryEntry & PublishAcceptedMemoryResult)> {
  const staging = await githubStaging(context, projectId);
  return publishStaged(context, projectId, await context.approvalService.approve(projectId, candidateId, staging?.options), staging);
}

async function publishStaged(
  context: OpenMembraneMcpContext,
  projectId: string,
  memory: MemoryEntry,
  staging: GitHubStaging | undefined,
): Promise<MemoryEntry | (MemoryEntry & PublishAcceptedMemoryResult)> {
  // A duplicate of an active memory is not staged.
  const staged = staging?.accepted[0];
  if (staged === undefined) return memory;
  await recordGitHubProposalStaging(context, projectId, memory.id);
  return { ...memory, ...await context.githubTeamService.publishAcceptedMemory(memory, staged.removals, staged.recorded) };
}

/** An approval that stopped halfway leaves its candidate pending although the publication is already queued. */
async function withdrawQueuedProposals(context: OpenMembraneMcpContext, projectId: string, candidateIds: string[]): Promise<void> {
  const pending = new Set((await context.pendingCandidateStore.list(projectId)).map((candidate) => candidate.id));
  const ids = candidateIds.filter((id) => pending.has(id));
  const blocked = await context.githubTeamService.withdrawQueuedProposals(projectId, ids.map(memoryIdForCandidate));
  if (blocked === undefined) return;
  const candidateId = ids.find((id) => memoryIdForCandidate(id) === blocked);
  const message = `Candidate ${candidateId} was already approved and its proposal may be on GitHub. ` +
    "Approve it again to finish, then edit or close its pull request.";
  throw new OpenMembraneError({ code: "VALIDATION_ERROR", message, safeMessage: message, details: { candidateId } });
}

interface GitHubStaging {
  options: { stage: StageMemory };
  accepted: Array<{ memory: MemoryEntry; removals: string[]; recorded: boolean }>;
}

/**
 * Records the proposal of every accepted memory before the memory is saved and before any GitHub request, so that a
 * daemon stopped at any point neither puts it in use without a review nor forgets to propose it.
 */
async function githubStaging(context: OpenMembraneMcpContext, projectId: string): Promise<GitHubStaging | undefined> {
  if (!await isGitHubTeamMode(context, projectId)) return undefined;
  const accepted: GitHubStaging["accepted"] = [];
  return {
    accepted,
    options: {
      stage: async (memory, removals) => {
        accepted.push({ memory, removals, recorded: await context.githubTeamService.recordAcceptedMemory(memory, removals) });
      },
    },
  };
}

async function recordGitHubProposalStaging(
  context: OpenMembraneMcpContext,
  projectId: string,
  memoryId: string,
): Promise<void> {
  try {
    await context.auditLogStore.append({
      id: createId("audit"),
      projectId,
      type: "memory_proposed",
      entityId: memoryId,
      createdAt: nowIso(),
      details: { mode: "github_team", staging: "proposal" },
    });
  } catch {
    // Proposal state has already been persisted, so audit failure must not orphan it.
  }
}

function publicationSummary(
  memoryId: string,
  result: Awaited<ReturnType<OpenMembraneMcpContext["githubTeamService"]["publishAcceptedMemory"]>>,
): { memoryId: string; state: string; nextAttemptAt?: string } {
  if (result.kind === "published") return { memoryId, state: result.proposal.state };
  if (result.kind === "retry_scheduled" || result.kind === "retry_deferred") {
    return { memoryId, state: result.kind, nextAttemptAt: result.nextAttemptAt };
  }
  return { memoryId, state: "rejected" };
}

async function isGitHubTeamMode(context: OpenMembraneMcpContext, projectId: string): Promise<boolean> {
  return (await context.collaborationStore.getProjectConfig(projectId))?.mode === "github_team";
}

function proposalCounts(proposals: readonly CollaborationProposal[]): {
  proposed: number;
  active: number;
  rejected: number;
  syncFailed: number;
  conflict: number;
} {
  return proposals.reduce((counts, proposal) => {
    if (proposal.state === "proposed") counts.proposed += 1;
    if (proposal.state === "active") counts.active += 1;
    if (proposal.state === "rejected") counts.rejected += 1;
    if (proposal.state === "sync_failed") counts.syncFailed += 1;
    if (proposal.state === "conflict") counts.conflict += 1;
    return counts;
  }, { proposed: 0, active: 0, rejected: 0, syncFailed: 0, conflict: 0 });
}
