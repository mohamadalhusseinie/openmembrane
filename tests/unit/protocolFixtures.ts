import { resolve } from "node:path";
import type { CollaborationProposal, IngestionResult, KnowledgeGateRule } from "@openmembrane/core";
import type { EndpointName, EndpointRequest, EndpointResponse } from "@openmembrane/protocol";
import { candidate, entry } from "./helpers";

export const projectRoot = resolve("fixture-project");
const project = { projectRoot, projectId: "project-a", storageDir: resolve("fixture-store"), storageBackend: "sqlite" as const };
export const ingestion: IngestionResult = {
  projectId: "project-a", savedCount: 1, pendingCount: 1, rejectedCount: 1, supersededCount: 1, redactionCount: 1,
  saved: [{ id: "mem_1", type: "coding_rule", scope: "frontend", content: "Use standalone components.", replaces: ["mem_old"] }],
  pending: [{ id: "cand_2", type: "architecture_decision", scope: "backend", content: "Use queues.", recommendedAction: "ask_user", conflictWith: ["mem_3"] }],
  rejected: [{ id: "cand_3", type: "project_fact", rejectionReason: "Duplicate", duplicateOf: "mem_4" }],
  superseded: [{ id: "mem_old", supersededBy: "mem_1" }],
};
const { source: _source, ...sharedMemory } = entry();
const repositorySource = { kind: "import" as const, tool: "repository-bootstrap", repository: {
  runId: "run_1", evidenceClassification: "observed_implementation" as const, filePath: "src/rules.ts", startLine: 1, endLine: 2,
  snapshotCommit: "a".repeat(40), observedAt: "2026-05-08T00:00:00.000Z", evidenceHash: "d".repeat(64),
  userEditedAt: "2026-05-09T00:00:00.000Z", attribution: "line_history" as const, historyStatus: "available" as const,
  commits: [], pullRequestStatus: "not_requested" as const, pullRequests: [],
} };
export const proposal: CollaborationProposal = {
  projectId: "project-a", memory: sharedMemory, state: "proposed", operation: "upsert", removalMemoryIds: ["mem_old"],
  review: { provider: "github", id: "123", url: "https://github.com/example/memory/pull/123", branch: "proposal", mergedAt: "2026-05-08", mergedCommit: "abc", closedAt: "2026-05-09", closedBy: "owner" },
  retry: { status: "scheduled", attempts: 2, lastAttemptAt: "2026-05-08", nextAttemptAt: "2026-05-09", failureCode: "GITHUB_PUBLICATION_FAILED" },
  createdAt: "2026-05-08", updatedAt: "2026-05-08",
};
const gateRule: KnowledgeGateRule = {
  id: "rule_1", revision: 2, status: "active", sourceMemoryId: "mem_1", type: "coding_rule", content: "Do not log.",
  scope: "frontend", paths: ["src/**"], level: "enforceable", assertion: { kind: "forbidden_regex", pattern: "console\\.log", flags: "i" },
  approval: { approvedAt: "2026-05-09T00:00:00.000Z", enforcementApprovedAt: "2026-05-09T00:00:00.000Z" },
  history: [
    { revision: 1, change: "created", at: "2026-05-08T00:00:00.000Z" },
    { revision: 2, change: "updated", at: "2026-05-09T00:00:00.000Z" },
  ],
};

export const protocolFixtures: { [K in EndpointName]: { request: EndpointRequest<K>; response: EndpointResponse<K> } } = {
  getRepositoryBootstrapStatus: {
    request: project,
    response: { state: "consent_required", consentToken: "a".repeat(64), extractionDestination: "http://localhost:11434/v1", canScan: true, message: "Confirm scan", scannedFiles: 0, skippedFiles: 0, pendingCount: 0, rejectedCount: 0, availableFiles: [], omittedFiles: 0 },
  },
  planRepositoryBootstrap: {
    request: { ...project, selectedPaths: ["README.md"] },
    response: { selectionToken: "b".repeat(64), snapshotCommit: "a".repeat(40), files: [{ path: "README.md", size: 10, contentHash: "c".repeat(64), tracked: true, modified: false, category: "documentation" }], omittedFiles: 0, inputBytes: 10, estimatedTokens: 3, budget: "standard", source: "snapshot" },
  },
  cancelRepositoryBootstrap: {
    request: { ...project, runId: "run_1" },
    response: { state: "cancelled", runId: "run_1", consentToken: "a".repeat(64), extractionDestination: "http://localhost:11434/v1", canScan: true, message: "Scan cancelled", scannedFiles: 0, skippedFiles: 0, pendingCount: 0, rejectedCount: 0, availableFiles: [], omittedFiles: 0 },
  },
  listRepositoryBootstrapRuns: {
    request: { ...project, limit: 5 },
    response: { runs: [{
      runId: "run_1", state: "completed", outcome: "partial", startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z", endedAt: "2026-01-01T00:01:00.000Z",
      source: "snapshot", snapshotCommit: "b".repeat(40), selectionFingerprint: "c".repeat(64), budget: "standard",
      limits: { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 524288, maxCandidates: 50, maxDurationSeconds: 300 },
      coverage: { planned: 3, analysed: 2, skipped: 1, failed: 0, excluded: 4, skipReasons: { unreadable: 1 }, excludedReasons: { not_selected: 4 } },
      candidates: { extracted: 2, pending: 1, conflicts: 0, duplicates: 1, filtered: 0 },
      partialCoverage: true, retryCount: 0,
    }] },
  },
  decideRepositoryBootstrap: {
    request: { ...project, decision: "decline" },
    response: { state: "declined", consentToken: "a".repeat(64), extractionDestination: "http://localhost:11434/v1", canScan: true, message: "Scan declined", scannedFiles: 0, skippedFiles: 0, pendingCount: 0, rejectedCount: 0, availableFiles: [], omittedFiles: 0 },
  },
  remember: { request: { ...project, items: [{ content: "Use standalone components.", type: "coding_rule", scope: "frontend", confidence: "high", tags: ["angular"] }] }, response: ingestion },
  ingest: { request: { ...project, transcript: "Rule: Use standalone components.", summary: "Angular project", tool: "copilot", sessionId: "session-1", metadata: { count: 1, complete: true, label: "test" } }, response: { ...ingestion, proposalCount: 1, proposals: [{ memoryId: "mem_1", state: "retry_scheduled", nextAttemptAt: "2026-05-09" }] } },
  getProjectRules: { request: { ...project, scope: "frontend", limit: 20 }, response: { rules: [entry()], pendingCandidateCount: 1 } },
  getRelevantContext: { request: { ...project, query: "Angular", scope: "frontend", limit: 10 }, response: { memories: [{ ...entry(), conflicts: [{ memoryId: "mem_2", kind: "alternative" }] }], pendingCandidateCount: 1 } },
  searchMemory: { request: { ...project, query: "Angular", types: ["coding_rule"], scopes: ["frontend"], tags: ["angular"], limit: 20 }, response: [entry()] },
  listMemories: { request: { ...project, query: "Angular", types: ["coding_rule"], scopes: ["frontend"], limit: 20 }, response: [entry()] },
  getMemory: { request: { ...project, memoryId: "mem_1" }, response: { ...entry({ source: repositorySource }), evidenceFreshness: "missing" } },
  getCliContext: { request: { ...project, query: "Angular", type: "coding_rule", scope: "frontend" }, response: { memories: [entry()], pendingCandidateCount: 1 } },
  listMemoryCandidates: { request: { ...project, limit: 30 }, response: [candidate({ rejectionReason: "test", duplicateOf: "mem_old", conflictWith: ["mem_old"] }), { ...candidate({ source: repositorySource }), evidenceFreshness: "changed" }] },
  approveMemoryCandidate: { request: { ...project, candidateId: "cand_1" }, response: { ...entry(), kind: "published", proposal } },
  listMemoryConflicts: { request: { ...project, runId: "run_1", limit: 5 }, response: [{ candidate: candidate({ id: "cand_1" }), conflicts: [{ memory: entry(), kind: "alternative" }], conflictToken: "token" }] },
  resolveMemoryConflict: { request: { ...project, candidateId: "cand_1", conflictToken: "token", resolution: "merge", content: "Merged text" }, response: { projectId: "project-a", candidateId: "cand_1", resolution: "merge", memory: { ...entry(), kind: "published", proposal } } },
  rejectMemoryCandidate: { request: { ...project, candidateId: "cand_1", reason: "Obsolete" }, response: { projectId: "project-a", candidateId: "cand_1", rejected: true } },
  approveAllCandidates: { request: project, response: { projectId: "project-a", approved: [entry(), { ...entry(), kind: "retry_deferred", nextAttemptAt: "2026-05-09" }], skipped: [{ candidateId: "cand_2", reason: "Secret" }] } },
  updateMemoryCandidate: { request: { ...project, candidateId: "cand_1", runId: "run_1", expectedUpdatedAt: "2026-05-08", content: "Updated proposal" }, response: candidate({ id: "cand_1", content: "Updated proposal" }) },
  rejectAllCandidates: { request: { ...project, reason: "Obsolete" }, response: { projectId: "project-a", rejectedCount: 2 } },
  updateMemory: { request: { ...project, memoryId: "mem_1", content: "New content", type: "project_fact", scope: "tooling", tags: ["tag"], conflictResolution: { resolution: "keep_both", conflictToken: "token" } }, response: { ...entry(), kind: "retry_scheduled", code: "GITHUB_PUBLICATION_FAILED", nextAttemptAt: "2026-05-09" } },
  previewMemoryUpdate: { request: { ...project, memoryId: "mem_1", content: "New content" }, response: { projectId: "project-a", memoryId: "mem_1", conflicts: [{ memory: entry({ id: "mem_2" }), kind: "alternative" }], conflictToken: "token" } },
  supersedeMemory: { request: { ...project, memoryId: "mem_1", replacementId: "mem_2", reason: "Obsolete" }, response: { ...entry({ status: "superseded", supersededBy: "mem_2", supersededAt: "2026-05-09" }), kind: "rejected", code: "GITHUB_MEMORY_INVALID", message: "Invalid memory" } },
  reviewStaleMemories: { request: { ...project, staleAfterMonths: 12 }, response: [entry()] },
  exportStaticMemoryFiles: { request: { ...project, targets: ["agents", "claude", "copilot", "cursor", "project_memory"], outputDir: "docs", includeConfidential: true }, response: { projectId: "project-a", files: [{ target: "agents", path: "AGENTS.md", content: "Project instructions", memoryCount: 1 }] } },
  approveKnowledgeGateRule: {
    request: { ...project, memoryId: "mem_1", paths: ["src/**"], level: "enforceable", assertion: { kind: "forbidden_regex", pattern: "console\\.log", flags: "i" }, preview: true },
    response: { path: "openmembrane/knowledge-gate.json", change: "updated", written: false, rule: gateRule, content: "{}\n" },
  },
  revokeKnowledgeGateRule: {
    request: { ...project, ruleId: "rule_1", reason: "Obsolete", preview: true },
    response: { path: "openmembrane/knowledge-gate.json", change: "revoked", written: true, rule: { ...gateRule, revision: 3, status: "revoked", history: [...gateRule.history, { revision: 3, change: "revoked", at: "2026-05-10T00:00:00.000Z", reason: "Obsolete" }] }, content: "{}\n" },
  },
  supersedeKnowledgeGateRule: {
    request: { ...project, ruleId: "rule_1", replacementRuleId: "rule_2", reason: "Replaced", preview: false },
    response: { path: "openmembrane/knowledge-gate.json", change: "superseded", written: true, rule: { ...gateRule, revision: 3, status: "superseded", supersededBy: "rule_2", history: [...gateRule.history, { revision: 3, change: "superseded", at: "2026-05-10T00:00:00.000Z" }] }, content: "{}\n" },
  },
  recordKnowledgeFeedback: {
    request: { ...project, ruleId: "rule_1", ruleRevision: 1, kind: "exception", reason: "Migration", paths: ["src/legacy/**"], expiresOn: "2026-09-30", preview: true },
    response: {
      path: "openmembrane/knowledge-feedback.json", written: false,
      entry: { id: "feedback_1", kind: "exception", ruleId: "rule_1", ruleRevision: 1, paths: ["src/legacy/**"], expiresOn: "2026-09-30", reason: "Migration", recordedAt: "2026-09-01T00:00:00.000Z" },
      nextSteps: [],
    },
  },
  withdrawKnowledgeFeedback: {
    request: { ...project, feedbackId: "feedback_1", reason: "Migration finished" },
    response: {
      path: "openmembrane/knowledge-feedback.json", written: true,
      entry: { id: "feedback_1", kind: "false_positive", ruleId: "rule_1", ruleRevision: 1, findingId: "finding_1", headRevision: "0123456789abcdef0123456789abcdef01234567", reason: "Comment only", recordedAt: "2026-09-01T00:00:00.000Z", withdrawn: { at: "2026-09-02T00:00:00.000Z", reason: "Migration finished" } },
      nextSteps: [],
    },
  },
  getDiagnostics: { request: { ...project, severity: "warning", code: "EXTRACTION_PROVIDER_ERROR", limit: 500 }, response: [{ id: "diag_1", projectId: "project-a", severity: "warning", code: "EXTRACTION_PROVIDER_ERROR", message: "Extraction failed", operation: "ingest", source: "core", entityId: "session_1", createdAt: "2026-05-08", details: { count: 1 } }] },
  listAuditLog: { request: { ...project, limit: 500 }, response: [{ id: "audit_1", projectId: "project-a", type: "memory_saved", entityId: "mem_1", createdAt: "2026-05-08", details: { manual: true } }] },
  getKnowledgeGraph: {
    request: { ...project, search: "Angular", entityKinds: ["memory"], relationshipTypes: ["related_to"], limit: 20 },
    response: {
      nodes: [{ id: "mem_1", kind: "memory", label: "Memory: coding rule", content: "Use standalone components.", type: "coding_rule", scope: "frontend", status: "active", sensitivity: "internal", confidence: "high", createdAt: "2026-05-08", updatedAt: "2026-05-08" }],
      edges: [], truncated: false,
    },
  },
  getKnowledgeGraphEntity: {
    request: { ...project, kind: "memory", id: "mem_1" },
    response: {
      entity: { id: "mem_1", kind: "memory", label: "Memory: coding rule", content: "Use standalone components.", type: "coding_rule", scope: "frontend", status: "active", sensitivity: "internal", confidence: "high", createdAt: "2026-05-08", updatedAt: "2026-05-08" },
      edges: [], neighbors: [], truncated: false,
    },
  },
  health: { request: {}, response: {} },
  createRelationship: {
    request: { ...project, source: { kind: "memory", id: "mem_1" }, target: { kind: "memory", id: "mem_2" }, type: "supports", rationale: "Confirmed build guidance." },
    response: { id: "rel_manual_1", projectId: "project-a", source: { kind: "memory", id: "mem_1" }, target: { kind: "memory", id: "mem_2" }, type: "supports", origin: "manual", confidence: 1, rationale: "Confirmed build guidance.", status: "active", createdAt: "2026-05-08", updatedAt: "2026-05-08" },
  },
  removeRelationship: {
    request: { ...project, relationshipId: "rel_manual_1", rationale: "No longer related." },
    response: { id: "rel_manual_1", projectId: "project-a", source: { kind: "memory", id: "mem_1" }, target: { kind: "memory", id: "mem_2" }, type: "supports", origin: "manual", confidence: 1, rationale: "No longer related.", status: "removed", createdAt: "2026-05-08", updatedAt: "2026-05-09", removedAt: "2026-05-09" },
  },
  configureGitHubTeamMode: { request: { ...project, repository: { host: "github.com", owner: "example", name: "memory" } }, response: { kind: "configured", config: { projectId: "project-a", mode: "github_team", repository: { host: "github.com", owner: "example", name: "memory", defaultBranch: "main" }, checkoutPath: resolve("checkout"), repositoryInitialized: true, createdAt: "2026-05-08", updatedAt: "2026-05-08" } } },
  getCollaborationStatus: { request: project, response: { mode: "github_team", repository: { host: "github.com", owner: "example", name: "memory", defaultBranch: "main" }, repositoryInitialized: true, proposals: { proposed: 1, active: 2, rejected: 0, syncFailed: 1, conflict: 0 }, retries: [{ memoryId: "mem_1", attempts: 2, nextAttemptAt: "2026-05-09" }] } },
  listCollaborationProposals: { request: { ...project, limit: 5 }, response: { proposals: [{ memoryId: "mem_1", content: "Use strict TypeScript.", operation: "upsert", state: "rejected", review: { provider: "github", id: "42", url: "https://github.com/example/memory/pull/42", branch: "openmembrane/memory/mem_1", closedAt: "2026-05-09", closedBy: "octocat" }, retry: { status: "not_scheduled", attempts: 0 }, createdAt: "2026-05-08", updatedAt: "2026-05-09", history: [{ type: "review_closed", createdAt: "2026-05-09" }] }] } },
  getGitHubTeamOnboarding: { request: project, response: { host: "github.com", projectId: "project-a", gh: { available: true, version: "gh version 2.60.0" }, git: { available: true, version: "git version 2.45.0" }, authenticated: true, account: "octocat", unresolvedProposals: 0, loginCommand: "gh auth login --hostname github.com --web" } },
  listGitHubRepositories: { request: { ...project, query: "memory", page: 1 }, response: { kind: "listed", repositories: [{ owner: "example", name: "memory", archived: false, canPush: true }], page: 1, complete: true } },
  validateGitHubRepository: { request: { ...project, repository: "example/memory" }, response: { kind: "valid", repository: { host: "github.com", owner: "example", name: "memory", defaultBranch: "main" }, state: "empty" } },
  connectGitHubTeam: { request: { ...project, repository: { host: "github.com", owner: "example", name: "memory" }, confirmReplace: false }, response: { kind: "connected", config: { projectId: "project-a", mode: "github_team", repository: { host: "github.com", owner: "example", name: "memory", defaultBranch: "main" }, checkoutPath: resolve("checkout"), repositoryInitialized: true, createdAt: "2026-05-08", updatedAt: "2026-05-08" } } },
};
