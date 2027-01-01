import { createId, nowIso } from "@openmembrane/shared";
import { MemoryClassifier } from "../classification/MemoryClassifier";
import { Deduplicator, sessionCandidateFingerprint } from "../deduplication/Deduplicator";
import { ConflictDetector } from "../deduplication/ConflictDetector";
import { OpenMembraneError } from "../errors/OpenMembraneError";
import { SecretDetector } from "../filtering/SecretDetector";
import { PolicyEngine } from "../policy/PolicyEngine";
import { memoryEntryFromCandidate, saveAcceptedMemory, type MemoryEntry, type StageMemory } from "../types/MemoryEntry";
import { sensitivityRank, type MemoryCandidate } from "../types/MemoryCandidate";
import type { AuditLogStore, MemoryStore, PendingCandidateStore } from "../types/Storage";

export interface MemoryApprovalServiceOptions {
  memoryStore: MemoryStore;
  pendingCandidateStore: PendingCandidateStore;
  auditLogStore: AuditLogStore;
  secretDetector?: SecretDetector;
  deduplicator?: Deduplicator;
  policyEngine?: PolicyEngine;
}

export interface BatchApproveResult {
  projectId: string;
  approved: MemoryEntry[];
  skipped: Array<{ candidateId: string; reason: string }>;
}

export interface MemoryApprovalOptions {
  preserveExistingConflicts?: boolean;
  /** The approved memory waits for a review outside this service instead of being put in use. */
  stage?: StageMemory;
  runId?: string;
}

export interface BatchRejectResult {
  projectId: string;
  rejectedCount: number;
}

export class MemoryApprovalService {
  private readonly memoryStore: MemoryStore;
  private readonly pendingCandidateStore: PendingCandidateStore;
  private readonly auditLogStore: AuditLogStore;
  private readonly secretDetector: SecretDetector;
  private readonly deduplicator: Deduplicator;
  private readonly policyEngine: PolicyEngine;
  private readonly classifier: MemoryClassifier;

  constructor(options: MemoryApprovalServiceOptions) {
    this.memoryStore = options.memoryStore;
    this.pendingCandidateStore = options.pendingCandidateStore;
    this.auditLogStore = options.auditLogStore;
    this.secretDetector = options.secretDetector ?? new SecretDetector();
    this.deduplicator = options.deduplicator ?? new Deduplicator();
    this.policyEngine = options.policyEngine ?? new PolicyEngine();
    this.classifier = new MemoryClassifier(this.secretDetector);
  }

  async approve(
    projectId: string,
    candidateId: string,
    options: MemoryApprovalOptions = {},
  ): Promise<MemoryEntry> {
    const candidate = await this.pendingCandidateStore.findById(projectId, candidateId);
    if (!candidate) {
      throw new OpenMembraneError({
        code: "CANDIDATE_NOT_FOUND",
        message: `Pending memory candidate ${candidateId} was not found.`,
        safeMessage: "The pending memory candidate was not found.",
        details: { candidateId }
      });
    }

    if (candidate.sensitivity === "secret" || this.secretDetector.containsSecret(candidate.content)) {
      throw new OpenMembraneError({
        code: "SECRET_CANDIDATE",
        message: "Secret candidates cannot be approved.",
        safeMessage: "This memory candidate contains secret material and cannot be approved.",
        details: { candidateId }
      });
    }

    const existing = await this.memoryStore.list(projectId);
    const currentConflicts = this.currentConflictIds(candidate, existing);
    if (candidate.source.repository && currentConflicts.length > 0) {
      throw new OpenMembraneError({
        code: "REPOSITORY_CONFLICT",
        message: "This repository proposal conflicts with active memory. Review and resolve the existing memory before approving it.",
        details: { candidateId },
      });
    }
    const duplicate = this.deduplicator.findDuplicate(candidate, existing);
    const fingerprint = sessionCandidateFingerprint(candidate);
    const approvedAt = nowIso();
    const memory = duplicate ?? await saveAcceptedMemory(
      this.memoryStore,
      memoryEntryFromCandidate(candidate, approvedAt),
      // Links resolved since detection must not reach the shared proposal's removal list.
      currentConflicts.filter(id => candidate.conflictWith?.includes(id)),
      options.stage,
    );
    await this.auditMemorySaved({
      id: createId("audit"),
      projectId,
      type: "memory_saved",
      entityId: memory.id,
      createdAt: approvedAt,
      details: {
        candidateId,
        approvedManually: true,
        ...(fingerprint ? { sessionFingerprint: fingerprint } : {})
      }
    }, options.preserveExistingConflicts === true);
    if (!options.preserveExistingConflicts) {
      const recorded = new Set(candidate.conflictWith ?? []);
      for (const conflictId of currentConflicts) {
        if (conflictId === memory.id || !recorded.has(conflictId)) continue;
        const conflict = await this.memoryStore.findById(projectId, conflictId);
        if (!conflict || conflict.status !== "active") continue;
        await this.memoryStore.supersede(projectId, conflictId, memory.id);
        await this.auditLogStore.append({
          id: createId("audit"),
          projectId,
          type: "memory_superseded",
          entityId: conflictId,
          createdAt: nowIso(),
          details: { supersededBy: memory.id, reason: "Superseded by approved candidate." }
        });
      }
    }

    await this.pendingCandidateStore.remove(projectId, candidateId);
    return memory;
  }

  private currentConflictIds(candidate: MemoryCandidate, existing: MemoryEntry[]): string[] {
    return new ConflictDetector().findConflicts(candidate, existing.filter(memory => memory.status === "active"))
      .map(conflict => conflict.memory.id);
  }

  async approveAll(projectId: string, options: MemoryApprovalOptions = {}): Promise<BatchApproveResult> {
    const candidates = (await this.pendingCandidateStore.list(projectId)).filter(candidate =>
      options.runId === undefined || candidate.source.repository?.runId === options.runId);
    const approved: MemoryEntry[] = [];
    const skipped: Array<{ candidateId: string; reason: string }> = [];

    const skippableCodes = new Set(["CANDIDATE_NOT_FOUND", "SECRET_CANDIDATE", "REPOSITORY_CONFLICT"]);

    for (const candidate of candidates) {
      try {
        const memory = await this.approve(projectId, candidate.id, options);
        approved.push(memory);
      } catch (error) {
        if (error instanceof OpenMembraneError && skippableCodes.has(error.code)) {
          skipped.push({ candidateId: candidate.id, reason: error.safeMessage });
        } else {
          throw error;
        }
      }
    }

    return { projectId, approved, skipped };
  }

  async rejectAll(projectId: string, reason?: string, runId?: string): Promise<BatchRejectResult> {
    const candidates = (await this.pendingCandidateStore.list(projectId)).filter(candidate =>
      runId === undefined || candidate.source.repository?.runId === runId);
    for (const candidate of candidates) {
      await this.reject(projectId, candidate.id, reason);
    }
    return { projectId, rejectedCount: candidates.length };
  }

  async updateRepositoryCandidate(
    projectId: string,
    input: {
      candidateId: string;
      runId: string;
      expectedUpdatedAt: string;
      content?: string;
      type?: MemoryCandidate["type"];
      scope?: MemoryCandidate["scope"];
      reason?: string;
      tags?: string[];
    },
    beforeSave?: () => Promise<void>,
  ): Promise<MemoryCandidate> {
    const candidate = await this.pendingCandidateStore.findById(projectId, input.candidateId);
    if (!candidate) throw new OpenMembraneError({
      code: "CANDIDATE_NOT_FOUND", message: "The pending repository proposal was not found.",
      safeMessage: "The pending proposal was not found.",
    });
    const repository = candidate.source.repository;
    if (!repository || repository.runId !== input.runId) throw new OpenMembraneError({
      code: "VALIDATION_ERROR", message: "The proposal does not belong to this repository scan.",
    });
    if (candidate.updatedAt !== input.expectedUpdatedAt) throw new OpenMembraneError({
      code: "VALIDATION_ERROR", message: "The proposal changed since it was loaded. Refresh before editing.",
    });
    const editedAt = nowIso();
    const edited = {
      ...candidate,
      ...(input.content === undefined ? {} : { content: input.content }),
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.tags === undefined ? {} : { tags: input.tags }),
      source: { ...candidate.source, repository: { ...repository, userEditedAt: editedAt } },
      updatedAt: editedAt,
    };
    let updated: MemoryCandidate = edited;
    if (input.content !== undefined || input.type !== undefined || input.scope !== undefined) {
      // Edits can resolve or introduce conflicts, so recorded links must reflect the edited proposal.
      const { conflictWith: _stale, ...rest } = edited;
      const conflicts = new ConflictDetector().findConflicts(rest, await this.memoryStore.list(projectId));
      updated = conflicts.length > 0 ? { ...rest, conflictWith: conflicts.map(conflict => conflict.memory.id) } : rest;
    }
    if (candidate.sensitivity === "secret" ||
      [updated.content, updated.reason, ...updated.tags].some(value => this.secretDetector.containsSecretInAnyCase(value))) {
      throw new OpenMembraneError({
        code: "SECRET_CANDIDATE", message: "Edited repository proposals cannot contain detected secrets.",
        safeMessage: "This proposal contains detected secret material and cannot be saved.",
      });
    }
    // Extraction-time classification must also apply to edits, including type/scope-only changes.
    const classified = this.classifier.classify(updated).sensitivity;
    if (sensitivityRank(classified) > sensitivityRank(updated.sensitivity)) updated = { ...updated, sensitivity: classified };
    if (input.content !== undefined) {
      const check = this.policyEngine.evaluate(updated);
      if (!check.allowed) throw new OpenMembraneError({
        code: "VALIDATION_ERROR",
        message: `Edited proposal violates policy: ${check.violations.join("; ")}`,
        safeMessage: "The edited proposal does not pass policy validation.",
        details: { candidateId: candidate.id, violations: check.violations },
      });
      // Secret escalation is rejected above, so any other raised sensitivity is kept.
      if (sensitivityRank(check.sensitivity) > sensitivityRank(updated.sensitivity)) updated = { ...updated, sensitivity: check.sensitivity };
    }
    await beforeSave?.();
    await this.pendingCandidateStore.save(updated);
    await this.auditLogStore.append({
      id: createId("audit"), projectId, type: "candidate_updated", entityId: candidate.id, createdAt: updated.updatedAt,
      details: { runId: input.runId, fields: Object.keys(input).filter(key => key !== "candidateId" && key !== "runId" && key !== "expectedUpdatedAt") },
    });
    return updated;
  }

  async reject(projectId: string, candidateId: string, reason?: string): Promise<void> {
    const candidate = await this.pendingCandidateStore.findById(projectId, candidateId);
    if (!candidate) {
      throw new OpenMembraneError({
        code: "CANDIDATE_NOT_FOUND",
        message: `Pending memory candidate ${candidateId} was not found.`,
        safeMessage: "The pending memory candidate was not found.",
        details: { candidateId }
      });
    }

    const fingerprint = sessionCandidateFingerprint(candidate);
    await this.auditLogStore.append({
      id: createId("audit"),
      projectId,
      type: "candidate_rejected",
      entityId: candidateId,
      createdAt: nowIso(),
      details: {
        reason: reason ?? "Rejected by user.",
        rejectedByUser: true,
        ...(fingerprint ? { sessionFingerprint: fingerprint } : {})
      }
    });
    await this.pendingCandidateStore.remove(projectId, candidateId);
  }

  private async auditMemorySaved(event: Parameters<AuditLogStore["append"]>[0], allowHandoffOnFailure: boolean): Promise<void> {
    if (!allowHandoffOnFailure) {
      await this.auditLogStore.append(event);
      return;
    }
    try {
      await this.auditLogStore.append(event);
    } catch {
      // GitHub handlers persist the resulting proposal after this approval step.
    }
  }
}
