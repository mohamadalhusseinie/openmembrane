export const bootstrapStates = ["consent_required", "declined", "running", "completed", "failed"] as const;
export type BootstrapState = (typeof bootstrapStates)[number];

export interface RepositoryBootstrapRecord {
  state: BootstrapState;
  updatedAt: string;
  consentToken?: string;
  snapshotCommit?: string;
  lookupPullRequests?: boolean;
  processedFiles: string[];
  scannedFiles: number;
  skippedFiles: number;
  pendingCount: number;
  rejectedCount: number;
}

export interface RepositoryBootstrapStatus {
  state: BootstrapState;
  consentToken: string;
  snapshotCommit?: string;
  extractionDestination: string;
  canScan: boolean;
  message: string;
  scannedFiles: number;
  skippedFiles: number;
  pendingCount: number;
  rejectedCount: number;
}

export interface RepositoryBootstrapDecision {
  decision: "accept" | "decline" | "retry";
  consentToken?: string;
  lookupPullRequests?: boolean;
}
