import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  bootstrapOutcomes, bootstrapRunStates, bootstrapStates, collaborationEventTypes, collaborationModes, collaborationReviewProviders, confidenceValues, conflictKinds, conflictResolutions,
  diagnosticSeverities, entityKinds, evidenceFreshnessStates, knowledgeFeedbackKinds, knowledgeGateChanges, knowledgeGateLevels,
  knowledgeGateRuleStatuses, knowledgeGateRuleTypes, MAX_SUMMARY_LENGTH, MAX_TRANSCRIPT_LENGTH, maxAssertionListEntries, memoryScopes, memoryUpdateResolutions,
  memoryStatuses, memoryTypes, proposalStates, recommendedActions, relationshipOrigins, relationshipStatuses,
  relationshipTypes, retryStatuses, sensitivityValues,
} from "@openmembrane/core";
import type { AuditEvent, MemorySource } from "@openmembrane/core";

const text = z.string().min(1);
const count = z.number().int().nonnegative();
const limit = (max: number) => z.number().int().positive().max(max).optional();
export const absolutePathSchema = text.refine((path) =>
  isAbsolute(path) && (process.platform !== "win32" ||
    /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/i.test(path)),
"A fully qualified absolute path is required.");
export const projectRequestSchema = z.object({
  projectRoot: absolutePathSchema,
  projectId: text.refine((value) => value.trim().length > 0).optional(),
  storageDir: absolutePathSchema.optional(),
  storageBackend: z.enum(["json", "sqlite"]).optional(),
});
export const errorResponseSchema = z.object({
  error: z.object({ code: text, safeMessage: text, diagnosticId: text }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

export const memorySourceSchema = z.object({
  kind: z.enum(["session", "manual", "import", "system"] satisfies [MemorySource["kind"], ...MemorySource["kind"][]]),
  sessionId: text.optional(),
  tool: text.optional(),
  excerpt: z.string().optional(),
  transcriptHash: text.optional(),
  repository: z.object({
    runId: text.optional(),
    evidenceClassification: z.enum(["documented_intent", "observed_implementation", "inference"]).optional(),
    filePath: text,
    startLine: z.number().int().positive(), endLine: z.number().int().positive(),
    snapshotCommit: z.string().regex(/^[a-f0-9]{40,64}$/), observedAt: z.iso.datetime(),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    evidenceHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), workingTree: z.boolean().optional(),
    uncommitted: z.boolean().optional(), userEditedAt: z.iso.datetime().optional(),
    attribution: z.literal("line_history"), historyStatus: z.enum(["available", "shallow", "unavailable"]),
    commits: z.array(z.object({ sha: z.string().regex(/^[a-f0-9]{40,64}$/), committedAt: z.iso.datetime() })),
    pullRequestStatus: z.enum(["resolved", "not_requested", "unavailable"]),
    pullRequests: z.array(z.object({ number: z.number().int().positive(), url: z.url(), mergedAt: z.iso.datetime() })),
  }).optional(),
});
const countRecord = z.record(z.string().max(64), count).refine(value => Object.keys(value).length <= 16, "Too many reason keys.");
export const repositoryBootstrapRunSummarySchema = z.object({
  runId: text, state: z.enum(bootstrapRunStates), outcome: z.enum(bootstrapOutcomes).optional(),
  budgetLimit: z.enum(["candidates", "duration"]).optional(),
  startedAt: text, updatedAt: text, endedAt: text.optional(),
  source: z.enum(["snapshot", "working_tree"]), snapshotCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
  selectionFingerprint: z.string().regex(/^[a-f0-9]{64}$/), budget: z.enum(["standard", "expanded"]),
  limits: z.object({ maxFiles: count, maxFileBytes: count, maxTotalBytes: count, maxCandidates: count, maxDurationSeconds: count }),
  coverage: z.object({
    planned: count, analysed: count, skipped: count, failed: count, excluded: count,
    skipReasons: countRecord, excludedReasons: countRecord,
  }),
  candidates: z.object({ extracted: count, pending: count, conflicts: count, duplicates: count, filtered: count }),
  partialCoverage: z.boolean(), retryCount: count, diagnosticId: text.optional(),
});
export const repositoryBootstrapHistorySchema = z.object({
  runCount: count, latestRun: repositoryBootstrapRunSummarySchema.optional(),
  activeBaselineMemories: count, pendingBaselineCandidates: count,
});
export const repositoryBootstrapStatusSchema = z.object({
  state: z.enum(bootstrapStates), runId: text.optional(), source: z.enum(["snapshot", "working_tree"]).optional(), consentToken: z.string().regex(/^[a-f0-9]{64}$/),
  snapshotCommit: z.string().regex(/^[a-f0-9]{40,64}$/).optional(),
  extractionDestination: text, canScan: z.boolean(), message: text,
  prerequisite: z.enum(["git_repository", "initial_commit"]).optional(),
  scannedFiles: count, skippedFiles: count, pendingCount: count, rejectedCount: count,
  availableFiles: z.array(z.object({
    path: text, size: count, contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    tracked: z.boolean(), modified: z.boolean(), category: text,
  })).max(500),
  omittedFiles: count,
  processedFileCount: count.optional(), plannedFileCount: count.optional(),
  extractedCandidateCount: count.optional(), maxCandidates: count.optional(),
  maxDurationSeconds: count.optional(), retryCount: count.optional(), maxRetries: count.optional(),
  outputLimitReached: z.boolean().optional(), timeLimitExceeded: z.boolean().optional(),
  outcome: z.enum(bootstrapOutcomes).optional(), history: repositoryBootstrapHistorySchema.optional(),
});
export const repositoryBootstrapRunsRequestSchema = projectRequestSchema.extend({ limit: limit(50), runId: text.optional() });
export const repositoryBootstrapRunsResponseSchema = z.object({ runs: z.array(repositoryBootstrapRunSummarySchema).max(50) });
export const repositoryBootstrapPlanSchema = z.object({
  selectionToken: z.string().regex(/^[a-f0-9]{64}$/), snapshotCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
  files: z.array(z.object({
    path: text, size: count, contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    tracked: z.boolean(), modified: z.boolean(), category: text,
  })).min(1).max(200),
  omittedFiles: count, inputBytes: count, estimatedTokens: count,   budget: z.enum(["standard", "expanded"]), source: z.enum(["snapshot", "working_tree"]),
});
export const repositoryBootstrapStatusRequestSchema = projectRequestSchema.extend({
  extractionEnabled: z.literal(false).optional(), source: z.enum(["snapshot", "working_tree"]).optional(),
});
const repositoryBootstrapInputSchema = repositoryBootstrapStatusRequestSchema.extend({
  decision: z.enum(["accept", "decline", "retry"]), consentToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  lookupPullRequests: z.boolean().optional(),
  selectionToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  selectedPaths: z.array(text).min(1).max(200).optional(),
  budget: z.enum(["standard", "expanded"]).optional(), confirmExpandedBudget: z.boolean().optional(),
  source: z.enum(["snapshot", "working_tree"]).optional(),
});
export const repositoryBootstrapPlanRequestSchema = projectRequestSchema.extend({
  selectedPaths: z.array(text).min(1).max(200),
  budget: z.enum(["standard", "expanded"]).optional(),
  confirmExpandedBudget: z.boolean().optional(),
  source: z.enum(["snapshot", "working_tree"]).optional(),
});
export const repositoryBootstrapPlanInputSchema = repositoryBootstrapPlanRequestSchema
  .omit({ projectRoot: true, projectId: true, storageDir: true, storageBackend: true });
export const repositoryBootstrapCancelRequestSchema = projectRequestSchema.extend({ runId: text });
export const repositoryBootstrapCancelInputSchema = repositoryBootstrapCancelRequestSchema
  .omit({ projectRoot: true, projectId: true, storageDir: true, storageBackend: true });
const hasBootstrapConsent = (input: { decision: string; consentToken?: string | undefined }): boolean =>
  input.decision === "decline" || input.consentToken !== undefined;
const hasBootstrapScope = (input: { decision: string; selectionToken?: string | undefined; selectedPaths?: string[] | undefined }): boolean =>
  input.decision === "decline" || (input.selectionToken !== undefined && input.selectedPaths !== undefined);
export const repositoryBootstrapRequestSchema = repositoryBootstrapInputSchema
  .refine(hasBootstrapConsent, "Confirm the current scan consent token.")
  .refine(hasBootstrapScope, "Preview and confirm a selected file scope before scanning.");
export const repositoryBootstrapDecisionSchema = repositoryBootstrapInputSchema
  .omit({ projectRoot: true, projectId: true, storageDir: true, storageBackend: true })
  .refine(hasBootstrapConsent, "Confirm the current scan consent token.")
  .refine(hasBootstrapScope, "Preview and confirm a selected file scope before scanning.");
const memoryShape = {
  id: text, projectId: text, type: z.enum(memoryTypes), content: text,
  scope: z.enum(memoryScopes), confidence: z.enum(confidenceValues),
  reason: z.string(), tags: z.array(text), createdAt: text, updatedAt: text,
};
export const memoryCandidateSchema = z.object({
  ...memoryShape, source: memorySourceSchema, sensitivity: z.enum(sensitivityValues),
  recommendedAction: z.enum(recommendedActions),
  rejectionReason: z.string().optional(), duplicateOf: text.optional(), conflictWith: z.array(text).optional(),
  evidenceFreshness: z.enum(evidenceFreshnessStates).optional(),
});
export const sharedMemoryEntrySchema = z.object({
  ...memoryShape, sensitivity: z.enum(["public", "internal", "confidential"]),
  status: z.enum(memoryStatuses), approvedAt: text.optional(),
  supersededBy: text.optional(), supersededAt: text.optional(),
});
export const memoryEntrySchema = sharedMemoryEntrySchema.extend({
  source: memorySourceSchema, evidenceFreshness: z.enum(evidenceFreshnessStates).optional(),
});
export const contextMemorySchema = memoryEntrySchema.extend({
  conflicts: z.array(z.object({ memoryId: text, kind: z.enum(conflictKinds) })).optional(),
});
export const repositoryInputSchema = z.object({ host: text, owner: text, name: text });
export const repositorySchema = repositoryInputSchema.extend({ defaultBranch: text });
export const collaborationConfigSchema = z.object({
  projectId: text, mode: z.enum(collaborationModes), repository: repositorySchema,
  checkoutPath: text, repositoryInitialized: z.boolean().optional(), createdAt: text, updatedAt: text,
});
export const collaborationProposalSchema = z.object({
  projectId: text, memory: sharedMemoryEntrySchema, operation: z.enum(["upsert", "remove"]).optional(),
  removalMemoryIds: z.array(text).optional(), removalHashes: z.record(text, text).optional(),
  skippedRemovalIds: z.array(text).optional(), baseHashes: z.array(text).optional(), baseShared: z.boolean().optional(),
  branchCommits: z.array(text).optional(), state: z.enum(proposalStates),
  review: z.object({
    provider: z.enum(collaborationReviewProviders), id: text, url: text, branch: text,
    mergedAt: text.optional(), mergedCommit: text.optional(), closedAt: text.optional(), closedBy: text.optional(),
  }).optional(),
  retry: z.object({
    status: z.enum(retryStatuses), attempts: count, lastAttemptAt: text.optional(),
    nextAttemptAt: text.optional(), failureCode: text.optional(), branch: text.optional(), acceptedAt: text.optional(),
    commits: z.array(text).optional(), descriptionPending: z.boolean().optional(),
  }),
  createdAt: text, updatedAt: text,
});
const publicationShapes = [
  { kind: z.literal("published"), proposal: collaborationProposalSchema },
  { kind: z.literal("retry_scheduled"), code: z.literal("GITHUB_PUBLICATION_FAILED"), nextAttemptAt: text },
  { kind: z.literal("retry_deferred"), nextAttemptAt: text },
  { kind: z.literal("rejected"), code: z.enum(["GITHUB_TEAM_NOT_CONFIGURED", "GITHUB_MEMORY_INVALID", "GITHUB_PROPOSAL_REJECTED"]), message: text },
] as const;
export const memoryMutationResponseSchema = z.union([
  memoryEntrySchema.extend(publicationShapes[0]).strict(),
  memoryEntrySchema.extend(publicationShapes[1]).strict(),
  memoryEntrySchema.extend(publicationShapes[2]).strict(),
  memoryEntrySchema.extend(publicationShapes[3]).strict(),
  memoryEntrySchema.strict(),
]);
export const ingestionResponseSchema = z.object({
  projectId: text, savedCount: count, pendingCount: count, rejectedCount: count,
  supersededCount: count, redactionCount: count,
  saved: z.array(z.object({
    id: text, type: z.enum(memoryTypes), scope: z.enum(memoryScopes), content: text, replaces: z.array(text).optional(),
  })),
  pending: z.array(z.object({
    id: text, type: z.enum(memoryTypes), scope: z.enum(memoryScopes), content: text,
    recommendedAction: z.enum(recommendedActions), conflictWith: z.array(text).optional(),
  })),
  rejected: z.array(z.object({
    id: text, type: z.enum(memoryTypes), rejectionReason: z.string().optional(), duplicateOf: text.optional(),
  })),
  superseded: z.array(z.object({ id: text, supersededBy: text.optional() })),
  proposalCount: count.optional(),
  proposals: z.array(z.object({ memoryId: text, state: text, nextAttemptAt: text.optional() })).optional(),
});
export const rememberItemSchema = z.object({
  content: z.string().min(10).max(2000), type: z.enum(memoryTypes),
  scope: z.enum(memoryScopes).optional(), confidence: z.enum(confidenceValues).optional(), tags: z.array(text).optional(),
});
export const rememberRequestSchema = projectRequestSchema.extend({
  ...rememberItemSchema.partial().shape, items: z.array(rememberItemSchema).optional(),
}).refine((input) => (input.items?.length ?? 0) > 0 || (input.content !== undefined && input.type !== undefined),
  "Provide content and type, or non-empty items.");
export const ingestRequestSchema = projectRequestSchema.extend({
  extractionEnabled: z.literal(false).optional(),
  transcript: text.max(MAX_TRANSCRIPT_LENGTH).optional(), summary: text.max(MAX_SUMMARY_LENGTH).optional(),
  tool: text.optional(), sessionId: text.optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
}).refine((input) => input.transcript !== undefined || input.summary !== undefined, "Provide transcript or summary.");
export const rememberResponseSchema = ingestionResponseSchema;
export const ingestResponseSchema = ingestionResponseSchema;
export const rulesRequestSchema = projectRequestSchema.extend({ scope: z.enum(memoryScopes).optional(), limit: limit(200) });
export const rulesResponseSchema = z.object({
  rules: z.array(memoryEntrySchema), pendingCandidateCount: count,
  repositoryBootstrap: repositoryBootstrapStatusSchema.optional(),
});
export const contextRequestSchema = projectRequestSchema.extend({
  query: text, scope: z.enum(memoryScopes).optional(), limit: limit(50),
});
export const contextResponseSchema = z.object({
  memories: z.array(contextMemorySchema), pendingCandidateCount: count,
  repositoryBootstrap: repositoryBootstrapStatusSchema.optional(),
});
export const searchRequestSchema = projectRequestSchema.extend({
  query: z.string().optional(), scopes: z.array(z.enum(memoryScopes)).optional(),
  types: z.array(z.enum(memoryTypes)).optional(), tags: z.array(text).optional(), limit: limit(200),
});
export const searchResponseSchema = z.array(memoryEntrySchema);
export const listMemoriesRequestSchema = projectRequestSchema.extend({
  query: z.string().optional(), types: z.array(z.enum(memoryTypes)).optional(),
  scopes: z.array(z.enum(memoryScopes)).optional(), limit: limit(200),
});
export const getMemoryRequestSchema = projectRequestSchema.extend({ memoryId: text });
export const getMemoryResponseSchema = memoryEntrySchema.nullable();
export const cliContextRequestSchema = projectRequestSchema.extend({
  query: z.string().optional(), type: z.enum(memoryTypes).optional(), scope: z.enum(memoryScopes).optional(),
});
export const cliContextResponseSchema = z.union([
  contextResponseSchema,
  z.object({
    memories: z.array(contextMemorySchema),
    pendingCandidateCount: z.null(),
    pendingReminderError: errorResponseSchema.shape.error,
  }),
]);
export const candidatesRequestSchema = projectRequestSchema.extend({ limit: limit(200).nullable(), runId: text.optional() });
export const candidatesResponseSchema = z.array(memoryCandidateSchema);
export const approveCandidateRequestSchema = projectRequestSchema.extend({ candidateId: text });
export const approveCandidateResponseSchema = memoryMutationResponseSchema;
const conflictingMemorySchema = z.object({ memory: memoryEntrySchema, kind: z.enum(conflictKinds) });
export const memoryConflictsRequestSchema = candidatesRequestSchema;
export const memoryConflictsResponseSchema = z.array(z.object({
  candidate: memoryCandidateSchema, conflicts: z.array(conflictingMemorySchema), conflictToken: text,
}));
const resolveMemoryConflictFields = approveCandidateRequestSchema.extend({
  conflictToken: text, resolution: z.enum(conflictResolutions), content: text.optional(), reason: text.optional(),
});
const hasMergedContent = (input: { resolution: string; content?: string | undefined }): boolean =>
  (input.resolution === "merge") === (input.content !== undefined);
const mergedContentProblem = "Provide the merged content for a merge, and only for a merge.";
export const resolveMemoryConflictRequestSchema = resolveMemoryConflictFields.refine(hasMergedContent, mergedContentProblem);
// Derived before refining for the same reason as updateMemoryCandidateInputSchema.
export const resolveMemoryConflictInputSchema = resolveMemoryConflictFields
  .omit({ projectRoot: true, projectId: true, storageDir: true, storageBackend: true, candidateId: true })
  .refine(hasMergedContent, mergedContentProblem);
export const resolveMemoryConflictResponseSchema = z.object({
  projectId: text, candidateId: text, resolution: z.enum(conflictResolutions), memory: memoryMutationResponseSchema.optional(),
});
export const rejectCandidateRequestSchema = approveCandidateRequestSchema.extend({ reason: text.optional() });
export const rejectCandidateResponseSchema = z.object({ projectId: text, candidateId: text, rejected: z.literal(true) });
export const approveAllRequestSchema = projectRequestSchema.extend({ runId: text.optional() });
export const approveAllResponseSchema = z.object({
  projectId: text, approved: z.array(memoryMutationResponseSchema),
  skipped: z.array(z.object({ candidateId: text, reason: z.string() })),
});
export const rejectAllRequestSchema = projectRequestSchema.extend({ reason: text.optional(), runId: text.optional() });
const updateMemoryCandidateFields = projectRequestSchema.extend({
  candidateId: text, runId: text, expectedUpdatedAt: text,
  content: text.optional(), type: z.enum(memoryTypes).optional(), scope: z.enum(memoryScopes).optional(),
  reason: z.string().max(4000).optional(), tags: z.array(text).max(100).optional(),
});
const hasCandidateEdit = (input: { content?: string | undefined; type?: string | undefined; scope?: string | undefined; reason?: string | undefined; tags?: string[] | undefined }): boolean =>
  input.content !== undefined || input.type !== undefined || input.scope !== undefined || input.reason !== undefined || input.tags !== undefined;
export const updateMemoryCandidateRequestSchema = updateMemoryCandidateFields
  .refine(hasCandidateEdit, "Provide at least one proposal field to update.");
// Zod rejects .omit() on refined objects, so the route-input schema is derived before refining.
export const updateMemoryCandidateInputSchema = updateMemoryCandidateFields
  .omit({ projectRoot: true, projectId: true, storageDir: true, storageBackend: true, candidateId: true })
  .refine(hasCandidateEdit, "Provide at least one proposal field to update.");
export const rejectAllResponseSchema = z.object({ projectId: text, rejectedCount: count });
export const previewMemoryUpdateRequestSchema = projectRequestSchema.extend({
  memoryId: text, content: text.optional(), type: z.enum(memoryTypes).optional(),
  scope: z.enum(memoryScopes).optional(), tags: z.array(text).optional(),
});
export const previewMemoryUpdateResponseSchema = z.object({
  projectId: text, memoryId: text, conflicts: z.array(conflictingMemorySchema), conflictToken: text.optional(),
});
export const updateMemoryRequestSchema = previewMemoryUpdateRequestSchema.extend({
  conflictResolution: z.object({ resolution: z.enum(memoryUpdateResolutions), conflictToken: text }).optional(),
});
export const updateMemoryResponseSchema = memoryMutationResponseSchema;
export const supersedeMemoryRequestSchema = projectRequestSchema.extend({
  memoryId: text, reason: text.optional(), replacementId: text.optional(),
});
export const supersedeMemoryResponseSchema = memoryMutationResponseSchema;
export const staleMemoriesRequestSchema = projectRequestSchema.extend({ staleAfterMonths: limit(120) });
export const staleMemoriesResponseSchema = z.array(memoryEntrySchema);
export const exportTargets = ["agents", "claude", "copilot", "cursor", "project_memory"] as const;
export const exportRequestSchema = projectRequestSchema.extend({
  targets: z.array(z.enum(exportTargets)).optional(), outputDir: text.optional(), includeConfidential: z.boolean().optional(),
  preview: z.boolean().optional(),
});
export const exportResponseSchema = z.object({
  projectId: text,
  files: z.array(z.object({ target: z.enum(exportTargets), path: text, content: z.string(), memoryCount: count })),
});
const knowledgeGateAssertionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("forbidden_regex"), pattern: text, flags: text.optional() }),
  z.object({ kind: z.literal("companion_change"), companionPaths: z.array(text).max(maxAssertionListEntries) }),
  z.object({ kind: z.literal("forbidden_import"), modules: z.array(text).max(maxAssertionListEntries) }),
]);
export const knowledgeGateRuleSchema = z.object({
  id: text, revision: z.number().int().positive(), status: z.enum(knowledgeGateRuleStatuses), sourceMemoryId: text,
  type: z.enum(knowledgeGateRuleTypes), content: text, scope: z.enum(memoryScopes), paths: z.array(text),
  level: z.enum(knowledgeGateLevels), assertion: knowledgeGateAssertionSchema.optional(),
  approval: z.object({ approvedAt: text, enforcementApprovedAt: text.optional() }),
  supersededBy: text.optional(),
  history: z.array(z.object({
    revision: z.number().int().positive(), change: z.enum(knowledgeGateChanges), at: text, reason: text.optional(),
  })),
});
export const approveKnowledgeGateRuleRequestSchema = projectRequestSchema.extend({
  memoryId: text, paths: z.array(text).max(50).optional(), level: z.enum(knowledgeGateLevels).optional(),
  assertion: knowledgeGateAssertionSchema.optional(), preview: z.boolean().optional(),
});
export const revokeKnowledgeGateRuleRequestSchema = projectRequestSchema.extend({
  ruleId: text, reason: text, preview: z.boolean().optional(),
});
export const supersedeKnowledgeGateRuleRequestSchema = projectRequestSchema.extend({
  ruleId: text, replacementRuleId: text, reason: text.optional(), preview: z.boolean().optional(),
});
export const knowledgeGateUpdateResponseSchema = z.object({
  path: text, change: z.enum([...knowledgeGateChanges, "unchanged"]), written: z.boolean(),
  rule: knowledgeGateRuleSchema, content: text,
});
export const recordKnowledgeFeedbackRequestSchema = projectRequestSchema.extend({
  ruleId: text, ruleRevision: z.number().int().positive(), kind: z.enum(knowledgeFeedbackKinds), reason: text,
  findingId: text.optional(), headRevision: text.optional(), paths: z.array(text).max(50).optional(), expiresOn: text.optional(), preview: z.boolean().optional(),
});
export const withdrawKnowledgeFeedbackRequestSchema = projectRequestSchema.extend({
  feedbackId: text, reason: text, preview: z.boolean().optional(),
});
export const knowledgeFeedbackUpdateResponseSchema = z.object({
  path: text, written: z.boolean(),
  entry: z.object({
    id: text, kind: z.enum(knowledgeFeedbackKinds), ruleId: text, ruleRevision: z.number().int().positive(), findingId: text.optional(),
    headRevision: text.optional(), paths: z.array(text).optional(), expiresOn: text.optional(), reason: text, recordedAt: text,
    withdrawn: z.object({ at: text, reason: text }).optional(),
  }),
  rule: knowledgeGateRuleSchema.optional(), nextSteps: z.array(text),
});
export const diagnosticEventSchema = z.object({
  id: text, projectId: text, severity: z.enum(diagnosticSeverities), code: text, message: z.string(),
  operation: text.optional(), source: z.enum(["core", "storage", "mcp-server", "daemon", "exporter", "adapter"]).optional(),
  entityId: text.optional(), createdAt: text, details: z.record(z.string(), z.unknown()).optional(),
});
export const diagnosticsRequestSchema = projectRequestSchema.extend({
  severity: z.enum(diagnosticSeverities).optional(), code: text.optional(), limit: limit(500),
});
export const diagnosticsResponseSchema = z.array(diagnosticEventSchema);
export const auditEventSchema = z.object({
  id: text, projectId: text,
  type: z.enum([
    "session_ingested", "candidate_extracted", "memory_saved", "candidate_queued", "candidate_rejected", "candidate_updated",
    "memory_superseded", "memory_proposed", "memory_updated", "conflict_resolved", "relationship_created", "relationship_removed",
  ] satisfies [AuditEvent["type"], ...AuditEvent["type"][]]),
  entityId: text.optional(), createdAt: text, details: z.record(z.string(), z.unknown()).optional(),
});
export const auditRequestSchema = projectRequestSchema.extend({
  limit: limit(500), order: z.enum(["timestamp", "append"]).optional(),
});
export const auditResponseSchema = z.array(auditEventSchema);
export const knowledgeGraphNodeSchema = z.object({
  id: text.max(500), kind: z.enum(entityKinds), label: text.max(300),
  summary: z.string().max(500).optional(), content: z.string().max(2_000).optional(),
  type: z.enum(memoryTypes).optional(), scope: z.enum(memoryScopes).optional(),
  status: z.enum(memoryStatuses).optional(), sensitivity: z.enum(["public", "internal", "confidential"]).optional(),
  confidence: z.enum(confidenceValues).optional(), recommendedAction: z.enum(recommendedActions).optional(),
  severity: z.enum(diagnosticSeverities).optional(),
  eventType: z.enum([
    "session_ingested", "candidate_extracted", "memory_saved", "candidate_queued", "candidate_rejected", "candidate_updated",
    "memory_superseded", "memory_proposed", "memory_updated", "conflict_resolved", "relationship_created", "relationship_removed",
  ] satisfies [AuditEvent["type"], ...AuditEvent["type"][]]).optional(),
  sourceTool: z.string().max(100).optional(), sourceExcerpt: z.string().max(280).optional(),
  tags: z.array(z.string().min(1).max(200)).max(32).optional(),
  createdAt: text.optional(), updatedAt: text.optional(),
}).strict();
export const knowledgeGraphEntityRefSchema = z.object({
  kind: z.enum(entityKinds), id: text.max(500),
}).strict();
export const knowledgeGraphEdgeSchema = z.object({
  id: text.max(200), source: knowledgeGraphEntityRefSchema, target: knowledgeGraphEntityRefSchema,
  type: z.enum(relationshipTypes), origin: z.enum(relationshipOrigins), confidence: z.number().min(0).max(1),
  rationale: z.string().max(500), status: z.enum(relationshipStatuses),
  createdAt: text, updatedAt: text, removedAt: text.optional(),
}).strict();
export const createRelationshipRequestSchema = projectRequestSchema.extend({
  source: knowledgeGraphEntityRefSchema,
  target: knowledgeGraphEntityRefSchema,
  type: z.enum(relationshipTypes),
  rationale: z.string().max(500),
  confidence: z.number().min(0).max(1).optional(),
}).strict();
export const removeRelationshipRequestSchema = projectRequestSchema.extend({
  relationshipId: text.max(200),
  rationale: z.string().max(500).optional(),
}).strict();
export const relationshipResponseSchema = knowledgeGraphEdgeSchema.extend({ projectId: text });
export const knowledgeGraphRequestSchema = projectRequestSchema.extend({
  search: z.string().max(200).optional(),
  entityKinds: z.array(z.enum(entityKinds)).min(1).max(entityKinds.length).optional(),
  relationshipTypes: z.array(z.enum(relationshipTypes)).min(1).max(relationshipTypes.length).optional(),
  limit: limit(500),
}).strict();
export const knowledgeGraphResponseSchema = z.object({
  nodes: z.array(knowledgeGraphNodeSchema).max(500),
  edges: z.array(knowledgeGraphEdgeSchema).max(5_000),
  truncated: z.boolean(),
}).strict();
export const knowledgeGraphEntityRequestSchema = projectRequestSchema.extend({
  kind: z.enum(entityKinds), id: text.max(500),
}).strict();
export const knowledgeGraphEntityResponseSchema = z.object({
  entity: knowledgeGraphNodeSchema,
  edges: z.array(knowledgeGraphEdgeSchema).max(5_000),
  neighbors: z.array(knowledgeGraphNodeSchema).max(499),
  truncated: z.boolean(),
}).strict();
export const healthRequestSchema = z.object({});
export const healthResponseSchema = z.object({}).strict();
export const configureGitHubTeamRequestSchema = projectRequestSchema.extend({ repository: repositoryInputSchema });
export const configureGitHubTeamResponseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("configured"), config: collaborationConfigSchema }),
  z.object({
    kind: z.literal("rejected"),
    code: z.enum([
      "GITHUB_CONFIGURATION_INVALID", "GITHUB_CLI_UNAVAILABLE", "GITHUB_AUTH_REQUIRED",
      "GITHUB_REPOSITORY_UNAVAILABLE", "GITHUB_REPOSITORY_NOT_PRIVATE",
      "GITHUB_REPOSITORY_NOT_INITIALIZED", "GITHUB_CHECKOUT_FAILED",
    ]),
    message: text,
  }),
]);
export const collaborationStatusRequestSchema = projectRequestSchema;
export const collaborationStatusResponseSchema = z.object({
  mode: z.enum(collaborationModes), repository: repositorySchema.optional(),
  repositoryInitialized: z.boolean().optional(),
  proposals: z.object({ proposed: count, active: count, rejected: count, syncFailed: count, conflict: count }),
  retries: z.array(z.object({ memoryId: text, attempts: count, nextAttemptAt: text })),
});
export const listCollaborationProposalsRequestSchema = projectRequestSchema.extend({ limit: limit(500) });
export const listCollaborationProposalsResponseSchema = z.object({
  proposals: z.array(z.object({
    memoryId: text, content: text, operation: z.enum(["upsert", "remove"]), state: z.enum(proposalStates),
    review: collaborationProposalSchema.shape.review, retry: collaborationProposalSchema.shape.retry,
    createdAt: text, updatedAt: text,
    history: z.array(z.object({
      type: z.enum(collaborationEventTypes), createdAt: text, reviewUrl: text.optional(), closedBy: text.optional(),
    })),
  })),
});
const toolStatusSchema = z.object({ available: z.boolean(), version: text.optional() });
export const githubTeamOnboardingRequestSchema = projectRequestSchema;
export const githubTeamOnboardingResponseSchema = z.object({
  host: text,
  projectId: text,
  gh: toolStatusSchema,
  git: toolStatusSchema,
  authenticated: z.boolean(),
  account: text.optional(),
  connection: z.object({ repository: repositorySchema, repositoryInitialized: z.boolean() }).optional(),
  unresolvedProposals: count,
  loginCommand: text,
});
export const listGitHubRepositoriesRequestSchema = projectRequestSchema.extend({
  query: z.string().max(200).optional(),
  page: z.number().int().positive().max(1_000).optional(),
});
export const listGitHubRepositoriesResponseSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("listed"),
    repositories: z.array(z.object({ owner: text, name: text, archived: z.boolean(), canPush: z.boolean() })),
    page: z.number().int().positive(),
    nextPage: z.number().int().positive().optional(),
    complete: z.boolean(),
  }),
  z.object({
    kind: z.literal("rejected"),
    code: z.enum(["GITHUB_CLI_UNAVAILABLE", "GITHUB_AUTH_REQUIRED", "GITHUB_RATE_LIMITED", "GITHUB_REPOSITORY_LIST_FAILED"]),
    message: text,
  }),
]);
const repositoryValidationCodes = [
  "GITHUB_REPOSITORY_REFERENCE_INVALID", "GITHUB_REPOSITORY_UNAVAILABLE", "GITHUB_REPOSITORY_NOT_PRIVATE",
  "GITHUB_REPOSITORY_ARCHIVED", "GITHUB_REPOSITORY_READ_ONLY", "GITHUB_REPOSITORY_NOT_EMPTY",
  "GITHUB_REPOSITORY_INCOMPATIBLE", "GITHUB_PROJECT_ID_MISMATCH", "GITHUB_RATE_LIMITED",
] as const;
export const validateGitHubRepositoryRequestSchema = projectRequestSchema.extend({ repository: text.max(500) });
export const validateGitHubRepositoryResponseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("valid"), repository: repositorySchema, state: z.enum(["empty", "initialized"]) }),
  z.object({
    kind: z.literal("invalid"),
    code: z.enum(repositoryValidationCodes),
    message: text,
    localProjectId: text.optional(),
    repositoryProjectId: text.optional(),
  }),
]);
export const connectGitHubTeamRequestSchema = projectRequestSchema.extend({
  repository: z.object({ host: z.literal("github.com").optional(), owner: text, name: text }),
  confirmReplace: z.boolean().optional(),
});
export const connectGitHubTeamResponseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["connected", "unchanged"]), config: collaborationConfigSchema }),
  z.object({
    kind: z.literal("rejected"),
    code: z.enum([
      "GITHUB_CONFIGURATION_INVALID", "GITHUB_CLI_UNAVAILABLE", "GITHUB_AUTH_REQUIRED",
      "GITHUB_REPOSITORY_NOT_INITIALIZED", "GITHUB_CHECKOUT_FAILED",
      "GITHUB_REPLACE_CONFIRMATION_REQUIRED", "GITHUB_UNRESOLVED_PROPOSALS",
      ...repositoryValidationCodes,
    ]),
    message: text,
  }),
]);
