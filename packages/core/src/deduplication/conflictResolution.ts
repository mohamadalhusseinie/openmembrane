import { createHash } from "node:crypto";
import { createId, nowIso } from "@openmembrane/shared";
import { OpenMembraneError } from "../errors/OpenMembraneError";
import type { AuditEvent } from "../types/Storage";
import type { ConflictResult } from "./ConflictDetector";

/** Deferring is no resolution: an undecided candidate stays pending and the saved memory stays in use. */
export const conflictResolutions = ["keep_existing", "replace_existing", "merge", "keep_both"] as const;
export type ConflictResolution = (typeof conflictResolutions)[number];

/** Binds a decision to the exact texts it was made for. */
export function conflictToken(subject: readonly unknown[], conflicts: readonly ConflictResult[]): string {
  const memories = conflicts.map(({ memory, kind }) => [memory.id, memory.updatedAt, kind, memory.content])
    .sort((left, right) => left[0]! < right[0]! ? -1 : 1);
  return createHash("sha256").update(JSON.stringify([subject, memories])).digest("hex");
}

export function assertConflictToken(provided: string, current: string | undefined): void {
  if (provided === current) return;
  throw new OpenMembraneError({
    code: "VALIDATION_ERROR",
    message: "The conflict changed since it was loaded, so nothing was changed. Load it again before deciding.",
  });
}

export function conflictResolvedEvent(
  projectId: string,
  resolution: ConflictResolution,
  conflicts: readonly ConflictResult[],
  subject: { memoryId?: string; candidateId?: string; sessionFingerprint?: string },
): AuditEvent {
  return {
    id: createId("audit"), projectId, type: "conflict_resolved", createdAt: nowIso(),
    entityId: subject.memoryId ?? subject.candidateId!,
    details: { resolution, ...subject, conflicts: conflicts.map(({ memory, kind }) => ({ memoryId: memory.id, kind })) },
  };
}
