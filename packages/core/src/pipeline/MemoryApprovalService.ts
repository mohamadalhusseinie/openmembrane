import { createId, nowIso } from "@openmembrane/shared";
import { MemoryClassifier } from "../classification/MemoryClassifier";
import { Deduplicator, normalizeMemoryContent, sessionCandidateFingerprint } from "../deduplication/Deduplicator";
import { ConflictDetector, type ConflictResult } from "../deduplication/ConflictDetector";
import { recordedReplacements, supersedeReplaced } from "../deduplication/conflictResolution";
import { OpenMembraneError } from "../errors/OpenMembraneError";
import { SecretDetector } from "../filtering/SecretDetector";
import { PolicyEngine } from "../policy/PolicyEngine";
import { memoryEntryFromCandidate, memoryIdForCandidate, saveAcceptedMemory, type MemoryEntry, type StageMemory } from "../types/MemoryEntry";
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
  /** The approved memory and the memories it replaces wait for a review outside this service instead of taking effect. */
  stage?: StageMemory;
  runId?: string;
}

export interface CandidateEdit {
  content?: string;
  type?: MemoryCandidate["type"];
  scope?: MemoryCandidate["scope"];
  reason?: string;
  tags?: string[];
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
    const candidate = await this.pendingCandidate(projectId, candidateId);
    if ((await this.liveConflicts(candidate)).length > 0) {
      throw new OpenMembraneError({
        code: "MEMORY_CONFLICT",
        message: "This candidate contradicts a saved memory. Resolve the conflict explicitly instead of approving it: " +
          "keep the existing memory, replace it, merge both, or keep both.",
        details: { candidateId },
      });
    }
    return this.accept(candidate, [], options);
  }

  /** Active memories the candidate contradicts now, which can differ from those recorded when it was queued. */
  async liveConflicts(candidate: MemoryCandidate, memories?: readonly MemoryEntry[]): Promise<ConflictResult[]> {
    // A decision that stopped halfway has already saved the candidate's own memory.
    const ownId = memoryIdForCandidate(candidate.id);
    const others = (memories ?? await this.memoryStore.list(candidate.projectId))
      .filter((memory) => memory.status === "active" && memory.id !== ownId);
    const conflicts = new ConflictDetector().findConflicts(candidate, others);
    // Merged text no longer contradicts the memories it replaces, so an interrupted merge is recognized by its record.
    const unseen = others.filter(({ id }) => candidate.conflictWith?.includes(id) && !conflicts.some(({ memory }) => memory.id === id));
    if (unseen.length === 0) return conflicts;
    const replaced = recordedReplacements(await this.auditLogStore.list(candidate.projectId), ({ details }) => details?.candidateId === candidate.id);
    return [...conflicts, ...unseen.flatMap((memory) => {
      const kind = replaced.get(memory.id);
      return kind === undefined ? [] : [{ memory, kind }];
    })];
  }

  async pendingCandidate(projectId: string, candidateId: string): Promise<MemoryCandidate> {
    const candidate = await this.pendingCandidateStore.findById(projectId, candidateId);
    if (candidate) return candidate;
    throw new OpenMembraneError({
      code: "CANDIDATE_NOT_FOUND",
      message: `Pending memory candidate ${candidateId} was not found.`,
      safeMessage: "The pending memory candidate was not found.",
      details: { candidateId }
    });
  }

  /**
   * The active memory that an interrupted decision already saved for this candidate. Repeating the decision overwrites or
   * retires it, so that is refused once the memory was edited, or superseded if saving it again would bring it back.
   */
  async alreadySaved(candidate: MemoryCandidate, savesAgain = false): Promise<MemoryEntry | undefined> {
    const saved = await this.memoryStore.findById(candidate.projectId, memoryIdForCandidate(candidate.id));
    if (saved === undefined || (saved.status === "superseded" && !savesAgain)) return undefined;
    const changed = saved.status === "active" ? "memory_updated" : "memory_superseded";
    if (!(await this.auditLogStore.list(candidate.projectId)).some(({ type, entityId }) => type === changed && entityId === saved.id)) {
      return saved.status === "active" ? saved : undefined;
    }
    throw new OpenMembraneError({
      code: "MEMORY_CONFLICT",
      message: "An interrupted decision already saved this candidate, and the saved memory was edited or superseded since, so nothing was changed. " +
        "Edit or supersede the saved memories directly, then reject the candidate.",
      details: { candidateId: candidate.id, memoryId: saved.id },
    });
  }

  /** Saves a candidate whose conflicts are already decided and retires the memories it replaces. */
  async accept(
    candidate: MemoryCandidate,
    replaces: readonly string[],
    options: MemoryApprovalOptions & {
      /** Records the conflict decision. Runs after every check and before anything is saved or handed to a review. */
      beforeSave?: (memoryId: string) => Promise<void>;
      /** Runs after `beforeSave` if another memory takes the candidate's place, so that nothing queued earlier is published. */
      beforeReuse?: () => Promise<void>;
    } = {},
  ): Promise<MemoryEntry> {
    const { projectId, id: candidateId } = candidate;
    if (candidate.sensitivity === "secret" || this.secretDetector.containsSecret(candidate.content)) {
      throw new OpenMembraneError({
        code: "SECRET_CANDIDATE",
        message: "Secret candidates cannot be approved.",
        safeMessage: "This memory candidate contains secret material and cannot be approved.",
        details: { candidateId }
      });
    }

    const detector = new ConflictDetector();
    const decided = options.beforeSave !== undefined;
    // A duplicate is not staged, which would lose the replacements that the reviewer must see.
    const duplicate = options.stage !== undefined && replaces.length > 0 ? undefined : this.deduplicator.findDuplicate(candidate,
      (await this.memoryStore.list(projectId)).filter((memory) =>
        !detector.contradicts(candidate, memory) && (!decided || (
          // After a decision, only a memory in use that says exactly the same can take the place of the accepted text.
          memory.status === "active" && !replaces.includes(memory.id) && memory.scope === candidate.scope &&
          normalizeMemoryContent(memory.content) === normalizeMemoryContent(candidate.content) &&
          sensitivityRank(memory.sensitivity) >= sensitivityRank(candidate.sensitivity)))));
    const fingerprint = sessionCandidateFingerprint(candidate);
    const approvedAt = nowIso();
    const ownId = memoryIdForCandidate(candidateId);
    // With a review, the version in use stays as it is until the pull request is merged.
    const alreadySaved = options.stage === undefined ? await this.alreadySaved(candidate, duplicate === undefined) : undefined;
    await options.beforeSave?.(duplicate?.id ?? ownId);
    if (duplicate !== undefined && duplicate.id !== ownId) await options.beforeReuse?.();
    const memory = duplicate ?? await saveAcceptedMemory(
      this.memoryStore,
      memoryEntryFromCandidate(candidate, approvedAt),
      [...replaces],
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
    }, options.stage !== undefined);
    if (options.stage === undefined) {
      // An interrupted attempt may have saved the candidate's own memory, which the reused one now replaces.
      const retired = decided && alreadySaved !== undefined && memory.id !== ownId ? [...replaces, ownId] : replaces;
      for (const conflictId of retired) {
        const conflict = await this.memoryStore.findById(projectId, conflictId);
        if (!conflict || conflict.status !== "active") continue;
        await supersedeReplaced(this.memoryStore, this.auditLogStore, projectId, conflictId, memory.id);
      }
    }

    await this.pendingCandidateStore.remove(projectId, candidateId);
    return memory;
  }

  async approveAll(projectId: string, options: MemoryApprovalOptions = {}): Promise<BatchApproveResult> {
    const candidates = (await this.pendingCandidateStore.list(projectId)).filter(candidate =>
      options.runId === undefined || candidate.source.repository?.runId === options.runId);
    const approved: MemoryEntry[] = [];
    const skipped: Array<{ candidateId: string; reason: string }> = [];

    const skippableCodes = new Set(["CANDIDATE_NOT_FOUND", "SECRET_CANDIDATE", "MEMORY_CONFLICT"]);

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
    input: CandidateEdit & {
      candidateId: string;
      runId: string;
      expectedUpdatedAt: string;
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
    const updated = await this.revise(candidate, input);
    await beforeSave?.();
    await this.pendingCandidateStore.save(updated);
    await this.auditLogStore.append({
      id: createId("audit"), projectId, type: "candidate_updated", entityId: candidate.id, createdAt: updated.updatedAt,
      details: { runId: input.runId, fields: Object.keys(input).filter(key => key !== "candidateId" && key !== "runId" && key !== "expectedUpdatedAt") },
    });
    return updated;
  }

  /** Applies an edit with every check that a newly extracted candidate passes. Saves nothing. */
  async revise(candidate: MemoryCandidate, input: CandidateEdit): Promise<MemoryCandidate> {
    const editedAt = nowIso();
    const { repository } = candidate.source;
    const edited = {
      ...candidate,
      ...(input.content === undefined ? {} : { content: input.content }),
      ...(input.type === undefined ? {} : { type: input.type }),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.tags === undefined ? {} : { tags: input.tags }),
      ...(repository ? { source: { ...candidate.source, repository: { ...repository, userEditedAt: editedAt } } } : {}),
      updatedAt: editedAt,
    };
    let updated: MemoryCandidate = edited;
    if (input.content !== undefined || input.type !== undefined || input.scope !== undefined) {
      // Edits can resolve or introduce conflicts, so recorded links must reflect the edited proposal.
      // Memories that an interrupted decision still has to replace stay linked whatever the text says.
      const { conflictWith: _stale, ...rest } = edited;
      const conflicts = await this.liveConflicts(edited);
      updated = conflicts.length > 0 ? { ...rest, conflictWith: conflicts.map(conflict => conflict.memory.id) } : rest;
    }
    if (candidate.sensitivity === "secret" ||
      [updated.content, updated.reason, ...updated.tags].some(value => this.secretDetector.containsSecretInAnyCase(value))) {
      throw new OpenMembraneError({
        code: "SECRET_CANDIDATE", message: "Edited proposals cannot contain detected secrets.",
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
    return updated;
  }

  async reject(projectId: string, candidateId: string, reason?: string): Promise<void> {
    const candidate = await this.pendingCandidate(projectId, candidateId);
    const fingerprint = sessionCandidateFingerprint(candidate);
    await this.auditLogStore.append({
      id: createId("audit"),
      projectId,
      type: "candidate_rejected",
      entityId: candidateId,
      createdAt: nowIso(),
      details: {
        reason: this.secretDetector.redactForAudit(reason ?? "Rejected by user."),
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
