import { createHash } from "node:crypto";
import { createId, nowIso } from "@openmembrane/shared";
import { OpenMembraneError } from "../errors/OpenMembraneError";
import type { MemoryCandidate } from "../types/MemoryCandidate";
import type { MemoryEntry } from "../types/MemoryEntry";
import type { AuditEvent, AuditLogStore, MemoryStore } from "../types/Storage";
import type { ConflictKind, ConflictResult } from "./ConflictDetector";

/** Deferring is no resolution: an undecided candidate stays pending and the saved memory stays in use. */
export const conflictResolutions = ["keep_existing", "replace_existing", "merge", "keep_both"] as const;
export type ConflictResolution = (typeof conflictResolutions)[number];

/** Everything that a reviewer can change. A shared memory can change without a new `updatedAt`. */
export function memoryVersion(memory: MemoryEntry | MemoryCandidate): readonly unknown[] {
  return [
    memory.id, memory.updatedAt, memory.content, memory.type, memory.scope, memory.sensitivity,
    memory.confidence, memory.reason, memory.tags,
  ];
}

/** Binds a decision to exactly what was shown. */
export function conflictToken(subject: readonly unknown[], conflicts: readonly ConflictResult[]): string {
  const memories = [...conflicts]
    .sort((left, right) => left.memory.id < right.memory.id ? -1 : 1)
    .map(({ memory, kind }) => [kind, memoryVersion(memory)]);
  return createHash("sha256").update(JSON.stringify([subject, memories])).digest("hex");
}

export function assertConflictToken(provided: string, current: string | undefined): void {
  if (provided === current) return;
  throw new OpenMembraneError({
    code: "VALIDATION_ERROR",
    message: "The conflict changed since it was loaded, so nothing was changed. Load it again before deciding.",
  });
}

/** Memories that earlier decisions replace, with the recorded kind. One that is still active was missed by an interruption. */
export function recordedReplacements(events: readonly AuditEvent[], decidedFor: (event: AuditEvent) => boolean): Map<string, ConflictKind> {
  const replaced = new Map<string, ConflictKind>();
  for (const event of events) {
    const { type, details } = event;
    if (type !== "conflict_resolved" || !Array.isArray(details?.conflicts) || !decidedFor(event)) continue;
    for (const { memoryId, kind } of details.conflicts as Array<{ memoryId: string; kind: ConflictKind }>) {
      if (details.resolution === "replace_existing" || details.resolution === "merge") replaced.set(memoryId, kind);
      else replaced.delete(memoryId);
    }
  }
  return replaced;
}

/** The event comes first, because a retry skips a memory that is no longer active and would never add a missing one. */
export async function supersedeReplaced(
  memoryStore: MemoryStore, auditLogStore: AuditLogStore, projectId: string, memoryId: string, supersededBy: string,
): Promise<void> {
  await auditLogStore.append({
    id: createId("audit"), projectId, type: "memory_superseded", entityId: memoryId, createdAt: nowIso(),
    details: { supersededBy, reason: "Replaced when a conflict was resolved." },
  });
  await memoryStore.supersede(projectId, memoryId, supersededBy);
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
