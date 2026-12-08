export const extractionFailureKinds = ["rate_limited", "timeout", "unsupported_capability", "invalid_output", "provider_error"] as const;
export type ExtractionFailureKind = (typeof extractionFailureKinds)[number];

export interface ExtractionChunkError {
  chunk: number;
  message: string;
  kind?: ExtractionFailureKind;
}

/** Maps a provider/SDK error to a coarse failure kind without retaining provider payloads. */
export function classifyExtractionFailure(error: unknown): ExtractionFailureKind {
  if (typeof error !== "object" || error === null) return "provider_error";
  const value = error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown; details?: { failureKind?: unknown } };
  const declared = value.details?.failureKind;
  if (typeof declared === "string" && (extractionFailureKinds as readonly string[]).includes(declared)) {
    return declared as ExtractionFailureKind;
  }
  const message = typeof value.message === "string" ? value.message.toLowerCase() : "";
  if (value.status === 429) return "rate_limited";
  if (value.code === "ETIMEDOUT" || (typeof value.name === "string" && /timeout/i.test(value.name))) return "timeout";
  if (value.status === 404 || ((value.status === 400 || value.status === 422) &&
    /model|support|response_format|json_object|capabilit/.test(message))) return "unsupported_capability";
  return "provider_error";
}

/** Picks the most specific kind across chunk errors; generic provider errors rank last. */
export function dominantExtractionFailure(errors: readonly ExtractionChunkError[]): ExtractionFailureKind {
  return errors.find(error => error.kind !== undefined && error.kind !== "provider_error")?.kind ?? "provider_error";
}

export interface ExtractionDiagnostics {
  chunks: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  candidatesExtracted: number;
  errors: ExtractionChunkError[];
}

export type OnExtractionDiagnostics = (
  diagnostics: ExtractionDiagnostics,
) => void;
