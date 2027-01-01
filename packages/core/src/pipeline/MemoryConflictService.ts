import type { ConflictResult } from "../deduplication/ConflictDetector";
import { sessionCandidateFingerprint } from "../deduplication/Deduplicator";
import { assertConflictToken, conflictResolvedEvent, conflictToken, type ConflictResolution } from "../deduplication/conflictResolution";
import { OpenMembraneError } from "../errors/OpenMembraneError";
import { sensitivityRank, type MemoryCandidate } from "../types/MemoryCandidate";
import { memoryIdForCandidate, type MemoryEntry, type StageMemory } from "../types/MemoryEntry";
import type { AuditLogStore, MemoryStore, PendingCandidateStore } from "../types/Storage";
import type { MemoryApprovalService } from "./MemoryApprovalService";

export interface MemoryConflict {
  candidate: MemoryCandidate;
  conflicts: ConflictResult[];
  conflictToken: string;
}

export interface ResolveConflictInput {
  candidateId: string;
  conflictToken: string;
  resolution: ConflictResolution;
  /** The merged text. Required for `merge` and not allowed otherwise. */
  content?: string;
  reason?: string;
}

export interface ResolveConflictOptions {
  stage?: StageMemory;
  /** Runs once the decision is recorded and before the candidate is rejected, its text changes or another memory replaces it. */
  beforeChange?: () => Promise<void>;
}

/** Decisions on pending candidates that contradict saved memories. */
export class MemoryConflictService {
  constructor(private readonly options: {
    approvalService: MemoryApprovalService;
    memoryStore: MemoryStore;
    pendingCandidateStore: PendingCandidateStore;
    auditLogStore: AuditLogStore;
  }) {}

  async list(projectId: string): Promise<MemoryConflict[]> {
    const items: MemoryConflict[] = [];
    const memories = await this.options.memoryStore.list(projectId);
    for (const candidate of await this.options.pendingCandidateStore.list(projectId)) {
      const item = await this.describe(candidate, memories);
      if (item.conflicts.length > 0) items.push(item);
    }
    return items.sort((left, right) => right.candidate.updatedAt.localeCompare(left.candidate.updatedAt));
  }

  /** Returns the accepted memory, or undefined if the existing memory was kept. */
  async resolve(projectId: string, input: ResolveConflictInput, options: ResolveConflictOptions = {}): Promise<MemoryEntry | undefined> {
    if ((input.resolution === "merge") !== (input.content !== undefined)) {
      throw new OpenMembraneError({
        code: "VALIDATION_ERROR",
        message: "Provide the merged content for a merge, and only for a merge.",
      });
    }
    const { approvalService, auditLogStore } = this.options;
    const { candidate, conflicts, conflictToken: current } = await this.describe(
      await approvalService.pendingCandidate(projectId, input.candidateId));
    if (conflicts.length === 0) {
      throw new OpenMembraneError({
        code: "VALIDATION_ERROR",
        message: "This candidate no longer contradicts a saved memory. Approve or reject it instead.",
      });
    }
    assertConflictToken(input.conflictToken, current);

    // Recorded before anything else is stored, so that no decision takes effect unrecorded and a failure leaves it to be repeated.
    // The fingerprint is that of the original proposal: a merge saves another text, and the same session may be processed again.
    const sessionFingerprint = sessionCandidateFingerprint(candidate);
    const record = (memoryId?: string): Promise<void> => auditLogStore.append(conflictResolvedEvent(projectId, input.resolution, conflicts, {
      ...(memoryId === undefined ? {} : { memoryId }), candidateId: candidate.id,
      ...(sessionFingerprint === undefined ? {} : { sessionFingerprint }),
    }));
    if (input.resolution === "keep_existing") {
      const saved = await this.options.memoryStore.findById(projectId, memoryIdForCandidate(candidate.id));
      if (saved?.status === "active") {
        throw new OpenMembraneError({
          code: "VALIDATION_ERROR",
          message: "An earlier decision already saved this text but could not finish. Repeat that decision, then edit or remove the saved memory if needed.",
        });
      }
      await record();
      await options.beforeChange?.();
      await approvalService.reject(projectId, candidate.id, input.reason ?? "The existing memory was kept.");
      return undefined;
    }
    const accepted = input.content === undefined ? candidate : await this.merge(candidate, conflicts, input.content);
    const replaces = input.resolution === "keep_both" ? [] : conflicts.map((conflict) => conflict.memory.id);
    return approvalService.accept(accepted, replaces, {
      beforeSave: async (memoryId) => {
        await record(memoryId);
        if (input.resolution !== "merge") return;
        await options.beforeChange?.();
        // If anything after this fails, the merged text stays pending with its sensitivity, never the text that it replaced.
        await this.options.pendingCandidateStore.save(accepted);
      },
      ...(options.beforeChange === undefined || input.resolution === "merge" ? {} : { beforeReuse: options.beforeChange }),
      ...(options.stage === undefined ? {} : { stage: options.stage }),
    });
  }

  private async describe(candidate: MemoryCandidate, memories?: readonly MemoryEntry[]): Promise<MemoryConflict> {
    const conflicts = await this.options.approvalService.liveConflicts(candidate, memories);
    return { candidate, conflicts, conflictToken: conflictToken([
      candidate.id, candidate.updatedAt, candidate.content, candidate.type, candidate.scope, candidate.sensitivity,
    ], conflicts) };
  }

  private async merge(candidate: MemoryCandidate, conflicts: readonly ConflictResult[], content: string): Promise<MemoryCandidate> {
    const merged = await this.options.approvalService.revise(candidate, { content });
    const replaced = new Set(conflicts.map(({ memory }) => memory.id));
    if ((await this.options.approvalService.liveConflicts(merged)).some(({ memory }) => !replaced.has(memory.id))) {
      throw new OpenMembraneError({
        code: "MEMORY_CONFLICT",
        message: "The merged text contradicts another saved memory, so nothing was changed. Change the text or resolve that memory first.",
        details: { candidateId: candidate.id },
      });
    }
    // The merged text can repeat what a confidential memory says.
    const sensitivity = conflicts.map(({ memory }) => memory.sensitivity)
      .reduce<MemoryCandidate["sensitivity"]>((highest, value) => sensitivityRank(value) > sensitivityRank(highest) ? value : highest, merged.sensitivity);
    return { ...merged, sensitivity, conflictWith: [...replaced] };
  }
}
