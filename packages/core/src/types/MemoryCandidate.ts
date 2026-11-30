export const memoryTypes = [
  "project_fact",
  "coding_rule",
  "architecture_decision",
  "known_gotcha",
  "testing_rule",
  "deployment_rule",
  "security_rule",
  "forbidden_pattern",
  "domain_knowledge",
  "session_summary"
] as const;

export type MemoryType = (typeof memoryTypes)[number];

export const recommendedActions = ["auto_save", "ask_user", "reject"] as const;
export type RecommendedAction = (typeof recommendedActions)[number];

export const sensitivityValues = ["public", "internal", "confidential", "secret"] as const;
export type Sensitivity = (typeof sensitivityValues)[number];

export function sensitivityRank(s: Sensitivity): number {
  return sensitivityValues.indexOf(s);
}

export const confidenceValues = ["low", "medium", "high"] as const;
export type Confidence = (typeof confidenceValues)[number];

export const repositoryEvidenceClassifications = [
  "documented_intent",
  "observed_implementation",
  "inference",
] as const;
export type RepositoryEvidenceClassification = (typeof repositoryEvidenceClassifications)[number];

export const evidenceFreshnessStates = ["unchanged", "changed", "missing", "unavailable"] as const;
export type EvidenceFreshness = (typeof evidenceFreshnessStates)[number];

export const memoryScopes = [
  "global",
  "frontend",
  "backend",
  "database",
  "deployment",
  "testing",
  "security",
  "tooling",
  "unknown"
] as const;

export type MemoryScope = (typeof memoryScopes)[number];

export interface MemorySource {
  kind: "session" | "manual" | "import" | "system";
  sessionId?: string;
  tool?: string;
  excerpt?: string;
  evidenceClassification?: RepositoryEvidenceClassification;
  transcriptHash?: string;
  repository?: {
    runId?: string;
    evidenceClassification?: RepositoryEvidenceClassification;
    filePath: string;
    startLine: number;
    endLine: number;
    snapshotCommit: string;
    observedAt: string;
    contentHash?: string;
    /** SHA-256 of the redacted, LF-normalized evidence lines; never the source text itself. */
    evidenceHash?: string;
    workingTree?: boolean;
    /** True when the evidence came from modified or untracked working-tree content; no Git attribution is claimed. */
    uncommitted?: boolean;
    /** Set when a user edited the proposal or memory after extraction. */
    userEditedAt?: string;
    attribution: "line_history";
    historyStatus: "available" | "shallow" | "unavailable";
    commits: Array<{ sha: string; committedAt: string }>;
    pullRequestStatus: "resolved" | "not_requested" | "unavailable";
    pullRequests: Array<{ number: number; url: string; mergedAt: string }>;
  };
}

export interface MemoryCandidate {
  id: string;
  projectId: string;
  type: MemoryType;
  content: string;
  scope: MemoryScope;
  confidence: Confidence;
  sensitivity: Sensitivity;
  source: MemorySource;
  reason: string;
  recommendedAction: RecommendedAction;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  rejectionReason?: string;
  duplicateOf?: string;
  conflictWith?: string[];
}
