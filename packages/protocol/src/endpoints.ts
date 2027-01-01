import type { z } from "zod";
import * as s from "./schemas";

export const endpoints = {
  getRepositoryBootstrapStatus: { method: "GET", path: "/v1/repository/bootstrap", projectScoped: true, request: s.repositoryBootstrapStatusRequestSchema, response: s.repositoryBootstrapStatusSchema },
  planRepositoryBootstrap: { method: "POST", path: "/v1/repository/bootstrap/plan", projectScoped: true, request: s.repositoryBootstrapPlanRequestSchema, response: s.repositoryBootstrapPlanSchema },
  cancelRepositoryBootstrap: { method: "POST", path: "/v1/repository/bootstrap/cancel", projectScoped: true, request: s.repositoryBootstrapCancelRequestSchema, response: s.repositoryBootstrapStatusSchema },
  listRepositoryBootstrapRuns: { method: "GET", path: "/v1/repository/bootstrap/runs", projectScoped: true, request: s.repositoryBootstrapRunsRequestSchema, response: s.repositoryBootstrapRunsResponseSchema },
  decideRepositoryBootstrap: { method: "POST", path: "/v1/repository/bootstrap", projectScoped: true, request: s.repositoryBootstrapRequestSchema, response: s.repositoryBootstrapStatusSchema },
  remember: { method: "POST", path: "/v1/remember", projectScoped: true, request: s.rememberRequestSchema, response: s.ingestionResponseSchema },
  ingest: { method: "POST", path: "/v1/ingest", projectScoped: true, request: s.ingestRequestSchema, response: s.ingestionResponseSchema },
  getProjectRules: { method: "POST", path: "/v1/context/rules", projectScoped: true, request: s.rulesRequestSchema, response: s.rulesResponseSchema },
  getRelevantContext: { method: "POST", path: "/v1/context/query", projectScoped: true, request: s.contextRequestSchema, response: s.contextResponseSchema },
  searchMemory: { method: "POST", path: "/v1/search", projectScoped: true, request: s.searchRequestSchema, response: s.searchResponseSchema },
  listMemories: { method: "POST", path: "/v1/memories", projectScoped: true, request: s.listMemoriesRequestSchema, response: s.searchResponseSchema },
  getCliContext: { method: "POST", path: "/v1/context/cli", projectScoped: true, request: s.cliContextRequestSchema, response: s.cliContextResponseSchema },
  listMemoryCandidates: { method: "GET", path: "/v1/candidates", projectScoped: true, request: s.candidatesRequestSchema, response: s.candidatesResponseSchema },
  approveMemoryCandidate: { method: "POST", path: "/v1/candidates/:id/approve", idField: "candidateId", projectScoped: true, request: s.approveCandidateRequestSchema, response: s.approveCandidateResponseSchema },
  rejectMemoryCandidate: { method: "POST", path: "/v1/candidates/:id/reject", idField: "candidateId", projectScoped: true, request: s.rejectCandidateRequestSchema, response: s.rejectCandidateResponseSchema },
  approveAllCandidates: { method: "POST", path: "/v1/candidates/approve-all", projectScoped: true, request: s.approveAllRequestSchema, response: s.approveAllResponseSchema },
  updateMemoryCandidate: { method: "PATCH", path: "/v1/candidates/:id", idField: "candidateId", projectScoped: true, request: s.updateMemoryCandidateRequestSchema, response: s.memoryCandidateSchema },
  rejectAllCandidates: { method: "POST", path: "/v1/candidates/reject-all", projectScoped: true, request: s.rejectAllRequestSchema, response: s.rejectAllResponseSchema },
  updateMemory: { method: "PATCH", path: "/v1/memory/:id", idField: "memoryId", projectScoped: true, request: s.updateMemoryRequestSchema, response: s.updateMemoryResponseSchema },
  supersedeMemory: { method: "POST", path: "/v1/memory/:id/supersede", idField: "memoryId", projectScoped: true, request: s.supersedeMemoryRequestSchema, response: s.supersedeMemoryResponseSchema },
  reviewStaleMemories: { method: "GET", path: "/v1/memory/stale", projectScoped: true, request: s.staleMemoriesRequestSchema, response: s.staleMemoriesResponseSchema },
  getMemory: { method: "GET", path: "/v1/memory/:id", idField: "memoryId", projectScoped: true, request: s.getMemoryRequestSchema, response: s.getMemoryResponseSchema },
  exportStaticMemoryFiles: { method: "POST", path: "/v1/export", projectScoped: true, request: s.exportRequestSchema, response: s.exportResponseSchema },
  approveKnowledgeGateRule: { method: "POST", path: "/v1/knowledge-gate/rules", projectScoped: true, request: s.approveKnowledgeGateRuleRequestSchema, response: s.knowledgeGateUpdateResponseSchema },
  revokeKnowledgeGateRule: { method: "POST", path: "/v1/knowledge-gate/rules/revoke", projectScoped: true, request: s.revokeKnowledgeGateRuleRequestSchema, response: s.knowledgeGateUpdateResponseSchema },
  supersedeKnowledgeGateRule: { method: "POST", path: "/v1/knowledge-gate/rules/supersede", projectScoped: true, request: s.supersedeKnowledgeGateRuleRequestSchema, response: s.knowledgeGateUpdateResponseSchema },
  getDiagnostics: { method: "GET", path: "/v1/diagnostics", projectScoped: true, request: s.diagnosticsRequestSchema, response: s.diagnosticsResponseSchema },
  listAuditLog: { method: "GET", path: "/v1/audit", projectScoped: true, request: s.auditRequestSchema, response: s.auditResponseSchema },
  getKnowledgeGraph: { method: "GET", path: "/v1/graph", projectScoped: true, request: s.knowledgeGraphRequestSchema, response: s.knowledgeGraphResponseSchema },
  getKnowledgeGraphEntity: { method: "GET", path: "/v1/graph/entity", projectScoped: true, request: s.knowledgeGraphEntityRequestSchema, response: s.knowledgeGraphEntityResponseSchema },
  createRelationship: { method: "POST", path: "/v1/graph/relationships", projectScoped: true, request: s.createRelationshipRequestSchema, response: s.relationshipResponseSchema },
  removeRelationship: { method: "POST", path: "/v1/graph/relationships/remove", projectScoped: true, request: s.removeRelationshipRequestSchema, response: s.relationshipResponseSchema },
  health: { method: "GET", path: "/v1/health", projectScoped: false, request: s.healthRequestSchema, response: s.healthResponseSchema },
  configureGitHubTeamMode: { method: "POST", path: "/v1/collaboration/github-team", projectScoped: true, request: s.configureGitHubTeamRequestSchema, response: s.configureGitHubTeamResponseSchema },
  getCollaborationStatus: { method: "GET", path: "/v1/collaboration/status", projectScoped: true, request: s.collaborationStatusRequestSchema, response: s.collaborationStatusResponseSchema },
  listCollaborationProposals: { method: "GET", path: "/v1/collaboration/proposals", projectScoped: true, request: s.listCollaborationProposalsRequestSchema, response: s.listCollaborationProposalsResponseSchema },
  getGitHubTeamOnboarding: { method: "GET", path: "/v1/collaboration/github-team/onboarding", projectScoped: true, request: s.githubTeamOnboardingRequestSchema, response: s.githubTeamOnboardingResponseSchema },
  listGitHubRepositories: { method: "GET", path: "/v1/collaboration/github-team/repositories", projectScoped: true, request: s.listGitHubRepositoriesRequestSchema, response: s.listGitHubRepositoriesResponseSchema },
  validateGitHubRepository: { method: "POST", path: "/v1/collaboration/github-team/validate", projectScoped: true, request: s.validateGitHubRepositoryRequestSchema, response: s.validateGitHubRepositoryResponseSchema },
  connectGitHubTeam: { method: "POST", path: "/v1/collaboration/github-team/connect", projectScoped: true, request: s.connectGitHubTeamRequestSchema, response: s.connectGitHubTeamResponseSchema },
} as const;

export type EndpointName = keyof typeof endpoints;
export type EndpointRequest<K extends EndpointName> = z.input<(typeof endpoints)[K]["request"]>;
export type EndpointResponse<K extends EndpointName> = z.output<(typeof endpoints)[K]["response"]>;
