import type { ManagementOperation } from "./parseArgs";

export const EXIT_CODES = {
  success: 0,
  failure: 1,
  invalid: 2,
  consentRequired: 3,
  prerequisite: 4,
  partial: 5,
  cancelled: 6,
  violation: 7,
} as const;
export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

const errorExitCodes: Readonly<Record<string, ExitCode>> = {
  VALIDATION_ERROR: EXIT_CODES.invalid,
  CANDIDATE_NOT_FOUND: EXIT_CODES.invalid,
  MEMORY_NOT_FOUND: EXIT_CODES.invalid,
  GRAPH_ENTITY_NOT_FOUND: EXIT_CODES.invalid,
  MEMORY_ALREADY_SUPERSEDED: EXIT_CODES.invalid,
  SECRET_CANDIDATE: EXIT_CODES.invalid,
  SENSITIVITY_DOWNGRADE: EXIT_CODES.invalid,
  REPOSITORY_CONFLICT: EXIT_CODES.invalid,
  EXPORT_PATH_OUTSIDE_ROOT: EXIT_CODES.invalid,
  E_CLIENT_CONFIG: EXIT_CODES.invalid,
  BOOTSTRAP_CONSENT_REQUIRED: EXIT_CODES.consentRequired,
  BOOTSTRAP_PREREQUISITE: EXIT_CODES.prerequisite,
  EXTRACTION_CONFIG_ERROR: EXIT_CODES.prerequisite,
  E_DAEMON_NOT_RUNNING: EXIT_CODES.prerequisite,
  E_TOKEN_UNAVAILABLE: EXIT_CODES.prerequisite,
  E_ENDPOINT_INVALID: EXIT_CODES.prerequisite,
  DAEMON_STARTING: EXIT_CODES.prerequisite,
};

export function exitCodeForError(code: string): ExitCode {
  return errorExitCodes[code] ?? EXIT_CODES.failure;
}

export interface ResultOutcome {
  readonly exitCode: ExitCode;
  readonly notice?: string;
}

export function outcomeForResult(operation: ManagementOperation, result: unknown): ResultOutcome {
  if (operation === "decideRepositoryBootstrap" && isRecord(result)) {
    if (result.state === "cancelled") {
      return { exitCode: EXIT_CODES.cancelled, notice: "Repository scan was cancelled. Partial proposals remain pending for review." };
    }
    if (result.state === "failed") {
      return { exitCode: EXIT_CODES.partial, notice: "Repository scan ended with partial coverage. Partial proposals remain pending; review them or retry explicitly." };
    }
    if (result.state === "completed" && typeof result.skippedFiles === "number" && result.skippedFiles > 0) {
      return { exitCode: EXIT_CODES.partial, notice: `Repository scan completed but skipped ${result.skippedFiles} selected file(s); coverage is incomplete. Review proposals or retry explicitly.` };
    }
  }
  if (operation === "approveAllCandidates" && isRecord(result) && Array.isArray(result.skipped) && result.skipped.length > 0) {
    return { exitCode: EXIT_CODES.partial, notice: `${result.skipped.length} candidate(s) were skipped and remain pending; see "skipped" for reasons.` };
  }
  return { exitCode: EXIT_CODES.success };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
