import { basename, resolve } from "node:path";
import { env } from "node:process";
import { IngestionService, RelationshipService, MemoryApprovalService, MemoryConflictService, MemoryPipeline, MemoryUpdateService, MockMemoryExtractor, createExtractor, loadExtractionConfig } from "@openmembrane/core";
import type { AuditLogStore, CollaborationStore, DiagnosticsLogStore, ExtractionDiagnostics, MemoryExtractor, MemoryStore, PendingCandidateStore, RepositoryBootstrapRunStore } from "@openmembrane/core";
import { LlmMemoryExtractor } from "@openmembrane/extractor-llm";
import { AnthropicMemoryExtractor } from "@openmembrane/extractor-anthropic";
import { StaticMemoryExportService } from "@openmembrane/exporters";
import { createId, nowIso } from "@openmembrane/shared";
import { JsonCollaborationStore } from "@openmembrane/storage";
import type { StoreSet, StorageBackend } from "@openmembrane/storage";
import { GitHubCli, ExecFileCommandRunner, type CommandRunner } from "./collaboration/GitHubCli";
import { GitHubTeamService } from "./collaboration/GitHubTeamService";
import { RepositoryBootstrapService } from "./RepositoryBootstrapService";

export interface ProjectRef {
  projectRoot: string;
  projectId?: string;
  storageDir?: string;
  storageBackend?: StorageBackend;
}

export interface ProjectState {
  defaultProjectId: string;
  projectRoot: string;
  storageDir: string;
  storageBackend: StorageBackend;
  memoryStore: MemoryStore;
  pendingCandidateStore: PendingCandidateStore;
  auditLogStore: AuditLogStore;
  diagnosticsLogStore: DiagnosticsLogStore;
  repositoryBootstrapRunStore: RepositoryBootstrapRunStore;
  pipeline: MemoryPipeline;
  approvalService: MemoryApprovalService;
  updateService: MemoryUpdateService;
  conflictService: MemoryConflictService;
  ingestionService: IngestionService;
  localIngestionService: IngestionService;
  exportService: StaticMemoryExportService;
  relationshipService: RelationshipService;
  collaborationStore: CollaborationStore;
  githubTeamService: GitHubTeamService;
  repositoryBootstrap: RepositoryBootstrapService;
}

export interface CreateServiceOptions {
  githubRunner?: CommandRunner;
  deferExtractionInitialization?: boolean;
}

export function resolveProjectRef(ref: ProjectRef): { projectRoot: string; storageDir: string; projectId: string } {
  const projectRoot = resolve(ref.projectRoot);
  return {
    projectRoot,
    storageDir: resolve(projectRoot, ref.storageDir ?? env.OPENMEMBRANE_HOME ?? ".openmembrane"),
    projectId: ref.projectId?.trim() || env.OPENMEMBRANE_PROJECT_ID || basename(projectRoot),
  };
}

export async function createProjectState(
  ref: ProjectRef,
  options: CreateServiceOptions = {},
  stores: StoreSet,
): Promise<ProjectState> {
  const { projectRoot, storageDir, projectId: defaultProjectId } = resolveProjectRef(ref);
  const storageBackend: StorageBackend = ref.storageBackend ?? (env.OPENMEMBRANE_STORAGE_BACKEND === "sqlite" ? "sqlite" : "json");
  const { memoryStore, pendingCandidateStore, auditLogStore, diagnosticsLogStore, relationshipStore, repositoryBootstrapRunStore } = stores;

  const onDiagnostics = (diagnostics: ExtractionDiagnostics): void => {
    const severity = diagnostics.errors.length > 0 ? "warning" as const : "info" as const;
    void diagnosticsLogStore.append({
      id: createId("diag"),
      projectId: defaultProjectId,
      severity,
      code: diagnostics.errors.length > 0 ? "EXTRACTION_PROVIDER_ERROR" : "EXTRACTION_COMPLETE",
      message: `Extraction processed ${diagnostics.chunks} chunk(s): ${diagnostics.candidatesExtracted} candidate(s) extracted, ${diagnostics.errors.length} error(s).`,
      operation: "extraction",
      source: "core",
      createdAt: nowIso(),
      details: {
        chunks: diagnostics.chunks,
        totalPromptTokens: diagnostics.totalPromptTokens,
        totalCompletionTokens: diagnostics.totalCompletionTokens,
        candidatesExtracted: diagnostics.candidatesExtracted,
        errors: diagnostics.errors,
      },
    });
  };

  const extractionConfig = loadExtractionConfig();

  if (!extractionConfig.enabled || extractionConfig.provider === "mock") {
    await diagnosticsLogStore.append({
      id: createId("diag"),
      projectId: defaultProjectId,
      severity: "info",
      code: "EXTRACTION_MOCK_FALLBACK",
      message: "No extraction API key configured — using MockMemoryExtractor. Only explicitly prefixed text will be extracted.",
      operation: "startup",
      source: "core",
      createdAt: nowIso(),
    });
  }

  const bootstrapConfig = {
    ...extractionConfig,
    baseUrl: extractionConfig.baseUrl ?? (extractionConfig.provider === "anthropic"
      ? "https://api.anthropic.com" : "https://api.openai.com/v1"),
  };
  const buildExtractor = (diagnostics = onDiagnostics, config = extractionConfig): MemoryExtractor => createExtractor(config, {
    onDiagnostics: diagnostics,
    providers: {
      llm: (config, opts) => new LlmMemoryExtractor(config, opts),
      anthropic: (config, opts) => new AnthropicMemoryExtractor(config, opts),
    },
  });
  let extractor = options.deferExtractionInitialization ? undefined : buildExtractor();
  const pipelineStores = { memoryStore, pendingCandidateStore, auditLogStore };
  const pipeline = new MemoryPipeline({
    ...pipelineStores,
    extractor: extractor ?? {
      extract(input) {
        extractor ??= buildExtractor();
        return extractor.extract(input);
      },
    },
  });
  const approvalService = new MemoryApprovalService({
    memoryStore,
    pendingCandidateStore,
    auditLogStore
  });
  const updateService = new MemoryUpdateService({
    memoryStore,
    auditLogStore
  });
  const conflictService = new MemoryConflictService({ approvalService, memoryStore, pendingCandidateStore, auditLogStore });
  const ingestionService = new IngestionService({ pipeline });
  const localIngestionService = new IngestionService({
    pipeline: new MemoryPipeline({ ...pipelineStores, extractor: new MockMemoryExtractor() }),
  });
  const relationshipService = new RelationshipService({ relationshipStore, memoryStore, pendingCandidateStore, auditLogStore, diagnosticsLogStore });
  const exportService = new StaticMemoryExportService();
  const collaborationStore = new JsonCollaborationStore(storageDir);
  const githubTeamService = new GitHubTeamService({
    collaborationStore,
    memoryStore,
    diagnosticsLogStore,
    github: new GitHubCli(options.githubRunner, projectRoot),
    storageDir,
    refreshInferredRelationships: (projectId) => relationshipService.syncInferred(projectId),
  });

  const state = {
    defaultProjectId,
    projectRoot,
    storageDir,
    storageBackend,
    memoryStore,
    pendingCandidateStore,
    auditLogStore,
    diagnosticsLogStore,
    repositoryBootstrapRunStore,
    pipeline,
    approvalService,
    updateService,
    conflictService,
    ingestionService,
    localIngestionService,
    exportService,
    relationshipService,
    collaborationStore,
    githubTeamService,
  };
  const repositoryBootstrap = new RepositoryBootstrapService(
    state, bootstrapConfig, (diagnostics) => buildExtractor(diagnostics, bootstrapConfig), options.githubRunner ?? new ExecFileCommandRunner(),
  );
  return { ...state, repositoryBootstrap };
}
