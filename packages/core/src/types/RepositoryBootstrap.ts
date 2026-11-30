export const bootstrapStates = ["consent_required", "declined", "running", "completed", "failed", "cancelled"] as const;
export type BootstrapState = (typeof bootstrapStates)[number];

/** Honest, user-facing result of a bootstrap attempt; independent of the coarse lifecycle state. */
export const bootstrapOutcomes = [
  "findings", "no_findings", "all_filtered", "partial",
  "missing_provider", "unsupported_capability", "consent_refused", "no_eligible_files",
  "unreadable_files", "changed_files", "invalid_provider_output", "rate_limited", "timeout",
  "provider_error", "budget_exhausted", "cancelled", "interrupted",
] as const;
export type BootstrapOutcome = (typeof bootstrapOutcomes)[number];

export const bootstrapRunStates = ["running", "completed", "failed", "cancelled"] as const;
export type BootstrapRunState = (typeof bootstrapRunStates)[number];

/** Bounded per-run metadata. It never contains file paths, source, prompts, or provider responses. */
export interface RepositoryBootstrapRunSummary {
  runId: string;
  state: BootstrapRunState;
  outcome?: BootstrapOutcome;
  budgetLimit?: "candidates" | "duration";
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  source: "snapshot" | "working_tree";
  snapshotCommit: string;
  selectionFingerprint: string;
  budget: "standard" | "expanded";
  limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number; maxCandidates: number; maxDurationSeconds: number };
  coverage: {
    planned: number;
    analysed: number;
    skipped: number;
    failed: number;
    excluded: number;
    skipReasons: Record<string, number>;
    excludedReasons: Record<string, number>;
  };
  candidates: { extracted: number; pending: number; conflicts: number; duplicates: number; filtered: number };
  partialCoverage: boolean;
  retryCount: number;
  diagnosticId?: string;
}

export interface RepositoryBootstrapRunStore {
  /** Newest first. `scopeKey` isolates runs per project root. */
  list(projectId: string, scopeKey: string, limit?: number): Promise<RepositoryBootstrapRunSummary[]>;
  save(projectId: string, scopeKey: string, summary: RepositoryBootstrapRunSummary): Promise<void>;
}

export const maxRetainedBootstrapRuns = 50;

export interface RepositoryBootstrapHistory {
  runCount: number;
  latestRun?: RepositoryBootstrapRunSummary;
  activeBaselineMemories: number;
  pendingBaselineCandidates: number;
}

export interface RepositoryBootstrapRecord {
  state: BootstrapState;
  updatedAt: string;
  startedAt?: string;
  endedAt?: string;
  outcome?: BootstrapOutcome;
  budgetLimit?: "candidates" | "duration";
  failedFiles?: number;
  skipReasons?: Record<string, number>;
  excludedReasons?: Record<string, number>;
  duplicateCount?: number;
  conflictCount?: number;
  diagnosticId?: string;
  consentToken?: string;
  snapshotCommit?: string;
  lookupPullRequests?: boolean;
  runId?: string;
  selectedPaths?: string[];
  contentHashes?: Record<string, string>;
  selectionToken?: string;
  budget?: "standard" | "expanded";
  source?: "snapshot" | "working_tree";
  retryCount?: number;
  extractedCandidateCount?: number;
  outputLimitReached?: boolean;
  timeLimitExceeded?: boolean;
  processedFiles: string[];
  scannedFiles: number;
  skippedFiles: number;
  pendingCount: number;
  rejectedCount: number;
}

export interface RepositoryBootstrapStatus {
  state: BootstrapState;
  source?: "snapshot" | "working_tree";
  runId?: string;
  consentToken: string;
  snapshotCommit?: string;
  extractionDestination: string;
  canScan: boolean;
  /** Set when no scan is possible because the project root is not in a Git repository or has no commits. */
  prerequisite?: "git_repository" | "initial_commit";
  message: string;
  scannedFiles: number;
  skippedFiles: number;
  pendingCount: number;
  rejectedCount: number;
  availableFiles: RepositoryBootstrapPlan["files"];
  omittedFiles: number;
  processedFileCount?: number;
  plannedFileCount?: number;
  extractedCandidateCount?: number;
  maxCandidates?: number;
  maxDurationSeconds?: number;
  retryCount?: number;
  maxRetries?: number;
  outputLimitReached?: boolean;
  timeLimitExceeded?: boolean;
  outcome?: BootstrapOutcome;
  history?: RepositoryBootstrapHistory;
}

export interface RepositoryBootstrapDecision {
  decision: "accept" | "decline" | "retry";
  consentToken?: string;
  lookupPullRequests?: boolean;
  selectionToken?: string;
  selectedPaths?: string[];
  budget?: "standard" | "expanded";
  confirmExpandedBudget?: boolean;
  source?: "snapshot" | "working_tree";
}

export interface RepositoryBootstrapCancelRequest {
  runId: string;
}

export interface RepositoryBootstrapPlan {
  selectionToken: string;
  snapshotCommit: string;
  files: Array<{
    path: string;
    size: number;
    contentHash: string;
    tracked: boolean;
    modified: boolean;
    category: string;
  }>;
  omittedFiles: number;
  inputBytes: number;
  estimatedTokens: number;
  budget: "standard" | "expanded";
  source: "snapshot" | "working_tree";
}
