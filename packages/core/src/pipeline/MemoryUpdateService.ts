import { createId, nowIso } from "@openmembrane/shared";
import { ConflictDetector, type ConflictResult } from "../deduplication/ConflictDetector";
import { assertConflictToken, conflictResolvedEvent, conflictToken } from "../deduplication/conflictResolution";
import { OpenMembraneError } from "../errors/OpenMembraneError";
import { SecretDetector } from "../filtering/SecretDetector";
import { PolicyEngine } from "../policy/PolicyEngine";
import type { MemoryScope, MemoryType, Sensitivity } from "../types/MemoryCandidate";
import { sensitivityRank } from "../types/MemoryCandidate";
import type { MemoryEntry } from "../types/MemoryEntry";
import type { AuditLogStore, MemoryStore } from "../types/Storage";

export interface MemoryUpdateFields {
  content?: string | undefined;
  type?: MemoryType | undefined;
  scope?: MemoryScope | undefined;
  tags?: string[] | undefined;
}

/** Keeping the existing memory needs no resolution: leave the edit out. Merging is an edit with other content. */
export const memoryUpdateResolutions = ["replace_existing", "keep_both"] as const;

export interface MemoryUpdateResolution {
  resolution: (typeof memoryUpdateResolutions)[number];
  conflictToken: string;
}

export interface MemoryUpdatePreview {
  existing: MemoryEntry;
  updated: MemoryEntry;
  previousSnapshot: Record<string, unknown>;
  /** Conflicts with other active memories that the edit introduces, and those of an unfinished replacement. */
  conflicts: ConflictResult[];
  conflictToken?: string;
}

export interface MemoryUpdateServiceOptions {
  memoryStore: MemoryStore;
  auditLogStore: AuditLogStore;
  secretDetector?: SecretDetector;
  policyEngine?: PolicyEngine;
}

export class MemoryUpdateService {
  private readonly memoryStore: MemoryStore;
  private readonly auditLogStore: AuditLogStore;
  private readonly secretDetector: SecretDetector;
  private readonly policyEngine: PolicyEngine;

  constructor(options: MemoryUpdateServiceOptions) {
    this.memoryStore = options.memoryStore;
    this.auditLogStore = options.auditLogStore;
    this.secretDetector = options.secretDetector ?? new SecretDetector();
    this.policyEngine = options.policyEngine ?? new PolicyEngine();
  }

  async update(projectId: string, memoryId: string, fields: MemoryUpdateFields, resolution?: MemoryUpdateResolution): Promise<MemoryEntry> {
    const { updated, previousSnapshot, conflicts } = await this.prepare(projectId, memoryId, fields, resolution);
    const now = updated.updatedAt;
    // Recorded first, so that an interrupted replacement can be recognized and repeated.
    if (resolution !== undefined) await this.recordResolution(projectId, memoryId, resolution, conflicts);
    await this.memoryStore.save(updated);
    await this.auditLogStore.append({
      id: createId("audit"),
      projectId,
      type: "memory_updated",
      entityId: memoryId,
      createdAt: now,
      details: previousSnapshot
    });
    if (resolution?.resolution === "replace_existing") {
      for (const { memory } of conflicts) {
        await this.memoryStore.supersede(projectId, memory.id, memoryId);
        await this.auditLogStore.append({
          id: createId("audit"), projectId, type: "memory_superseded", entityId: memory.id, createdAt: nowIso(),
          details: { supersededBy: memoryId, reason: "Replaced when a conflict was resolved." },
        });
      }
    }

    return updated;
  }

  /** Memories that an earlier decision for this memory replaces. One that is still active was missed by an interruption. */
  private async unfinishedReplacements(projectId: string, memoryId: string): Promise<string[]> {
    const replaced = new Map<string, boolean>();
    for (const { type, entityId, details } of await this.auditLogStore.list(projectId)) {
      if (type !== "conflict_resolved" || entityId !== memoryId || !Array.isArray(details?.conflicts)) continue;
      for (const conflict of details.conflicts as Array<{ memoryId: string }>) {
        replaced.set(conflict.memoryId, details.resolution !== "keep_both");
      }
    }
    return [...replaced].filter(([, value]) => value).map(([id]) => id);
  }

  async recordResolution(
    projectId: string, memoryId: string, { resolution }: MemoryUpdateResolution, conflicts: readonly ConflictResult[],
  ): Promise<void> {
    await this.auditLogStore.append(conflictResolvedEvent(projectId, resolution, conflicts, { memoryId }));
  }

  /** Like `preview`, but refuses an edit whose new conflicts are not decided for exactly this edit. */
  async prepare(projectId: string, memoryId: string, fields: MemoryUpdateFields, resolution?: MemoryUpdateResolution): Promise<MemoryUpdatePreview> {
    const preview = await this.preview(projectId, memoryId, fields);
    if (resolution !== undefined) {
      assertConflictToken(resolution.conflictToken, preview.conflictToken);
    } else if (preview.conflicts.length > 0) {
      throw new OpenMembraneError({
        code: "MEMORY_CONFLICT",
        message: "This edit would contradict another saved memory, so nothing was changed. " +
          "Preview the update to see the conflict, then repeat it with a resolution or change the edit.",
        details: { memoryId },
      });
    }
    return preview;
  }

  async preview(projectId: string, memoryId: string, fields: MemoryUpdateFields): Promise<MemoryUpdatePreview> {
    const existing = await this.memoryStore.findById(projectId, memoryId);
    if (!existing) {
      throw new OpenMembraneError({
        code: "MEMORY_NOT_FOUND",
        message: `Memory ${memoryId} was not found.`,
        safeMessage: "The memory was not found.",
        details: { memoryId }
      });
    }

    if (existing.status === "superseded") {
      throw new OpenMembraneError({
        code: "MEMORY_ALREADY_SUPERSEDED",
        message: `Memory ${memoryId} is superseded and cannot be updated.`,
        safeMessage: "Superseded memories cannot be updated.",
        details: { memoryId }
      });
    }

    const newContent = fields.content ?? existing.content;

    if (fields.content !== undefined && this.secretDetector.containsSecret(newContent)) {
      throw new OpenMembraneError({
        code: "VALIDATION_ERROR",
        message: "Updated content contains secrets.",
        safeMessage: "The updated memory content contains secret material and cannot be saved.",
        details: { memoryId }
      });
    }

    if (fields.tags !== undefined) {
      const tagText = fields.tags.join(" ");
      if (tagText.length > 0 && this.secretDetector.containsSecret(tagText)) {
        throw new OpenMembraneError({
          code: "VALIDATION_ERROR",
          message: "Updated tags contain secrets.",
          safeMessage: "The updated tags contain secret material and cannot be saved.",
          details: { memoryId }
        });
      }
    }

    let newSensitivity: Exclude<Sensitivity, "secret"> = existing.sensitivity;

    if (fields.content !== undefined) {
      const syntheticCandidate = {
        id: existing.id,
        projectId,
        type: fields.type ?? existing.type,
        content: newContent,
        scope: fields.scope ?? existing.scope,
        confidence: existing.confidence,
        sensitivity: existing.sensitivity as Sensitivity,
        source: existing.source,
        reason: existing.reason,
        recommendedAction: "ask_user" as const,
        tags: fields.tags ?? existing.tags,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt
      };

      const check = this.policyEngine.evaluate(syntheticCandidate);
      if (!check.allowed) {
        throw new OpenMembraneError({
          code: "VALIDATION_ERROR",
          message: `Updated content violates policy: ${check.violations.join("; ")}`,
          safeMessage: "The updated memory content does not pass policy validation.",
          details: { memoryId, violations: check.violations }
        });
      }

      if (sensitivityRank(check.sensitivity) > sensitivityRank(existing.sensitivity)) {
        if (check.sensitivity === "secret") {
          throw new OpenMembraneError({
            code: "VALIDATION_ERROR",
            message: "Updated content was classified as secret.",
            safeMessage: "The updated memory content contains secret material and cannot be saved.",
            details: { memoryId }
          });
        }
        newSensitivity = check.sensitivity as Exclude<Sensitivity, "secret">;
      }
    }

    const previousSnapshot: Record<string, unknown> = {};
    if (fields.content !== undefined) previousSnapshot.previousContent = existing.content;
    if (fields.type !== undefined) previousSnapshot.previousType = existing.type;
    if (fields.scope !== undefined) previousSnapshot.previousScope = existing.scope;
    if (fields.tags !== undefined) previousSnapshot.previousTags = existing.tags;
    if (newSensitivity !== existing.sensitivity) previousSnapshot.previousSensitivity = existing.sensitivity;

    const now = nowIso();
    const updated: MemoryEntry = {
      ...existing,
      content: newContent,
      type: fields.type ?? existing.type,
      scope: fields.scope ?? existing.scope,
      tags: fields.tags ?? existing.tags,
      sensitivity: newSensitivity,
      ...(existing.source.repository
        ? { source: { ...existing.source, repository: { ...existing.source.repository, userEditedAt: now } } }
        : {}),
      updatedAt: now
    };

    // Only what this edit introduces needs a decision; a conflict that was there before would block every edit.
    const others = (await this.memoryStore.list(projectId)).filter((memory) => memory.status === "active" && memory.id !== memoryId);
    const detector = new ConflictDetector();
    const known = new Set(detector.findConflicts(existing, others).map(({ memory }) => memory.id));
    if (known.size > 0) {
      for (const id of await this.unfinishedReplacements(projectId, memoryId)) known.delete(id);
    }
    const conflicts = detector.findConflicts(updated, others).filter(({ memory }) => !known.has(memory.id));
    return {
      existing,
      updated,
      previousSnapshot,
      conflicts,
      ...(conflicts.length === 0 ? {} : {
        conflictToken: conflictToken([memoryId, existing.updatedAt, updated.content, updated.type, updated.scope, updated.tags], conflicts),
      }),
    };
  }
}
