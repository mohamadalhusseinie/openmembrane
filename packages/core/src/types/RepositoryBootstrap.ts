export const bootstrapStates = ["consent_required", "declined", "running", "completed", "failed", "cancelled"] as const;
export type BootstrapState = (typeof bootstrapStates)[number];

export interface RepositoryBootstrapRecord {
  state: BootstrapState;
  updatedAt: string;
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
