import { createId, nowIso } from "@openmembrane/shared";
import { ActionRecommender } from "../classification/ActionRecommender";
import { MemoryClassifier } from "../classification/MemoryClassifier";
import { ConflictDetector } from "../deduplication/ConflictDetector";
import type { ConflictResult } from "../deduplication/ConflictDetector";
import { Deduplicator, sessionCandidateFingerprint } from "../deduplication/Deduplicator";
import type { MemoryExtractor } from "../extraction/MemoryExtractor";
import { PolicyEngine } from "../policy/PolicyEngine";
import type { MemoryCandidate } from "../types/MemoryCandidate";
import { memoryEntryFromCandidate, saveAcceptedMemory, type MemoryEntry, type StageMemory } from "../types/MemoryEntry";
import type { AuditLogStore, MemoryStore, PendingCandidateStore } from "../types/Storage";
import { SessionIngestor } from "./SessionIngestor";
import type { SessionInput } from "../types/SessionInput";
import type { SecretFinding } from "../filtering/SecretDetector";

export interface MemoryPipelineOptions {
  extractor: MemoryExtractor;
  memoryStore: MemoryStore;
  pendingCandidateStore: PendingCandidateStore;
  auditLogStore: AuditLogStore;
  ingestor?: SessionIngestor;
  classifier?: MemoryClassifier;
  policyEngine?: PolicyEngine;
  deduplicator?: Deduplicator;
  conflictDetector?: ConflictDetector;
  actionRecommender?: ActionRecommender;
}

export interface MemoryPipelineResult {
  projectId: string;
  candidates: MemoryCandidate[];
  saved: MemoryEntry[];
  pending: MemoryCandidate[];
  rejected: MemoryCandidate[];
  superseded: MemoryEntry[];
  redactions: SecretFinding[];
}

export interface MemoryProcessingOptions {
  preserveExistingConflicts?: boolean;
  requireReview?: boolean;
  /** Accepted memories wait for a review outside this pipeline instead of being put in use. */
  stage?: StageMemory;
}

export class MemoryPipeline {
  private readonly extractor: MemoryExtractor;
  private readonly memoryStore: MemoryStore;
  private readonly pendingCandidateStore: PendingCandidateStore;
  private readonly auditLogStore: AuditLogStore;
  private readonly ingestor: SessionIngestor;
  private readonly classifier: MemoryClassifier;
  private readonly policyEngine: PolicyEngine;
  private readonly deduplicator: Deduplicator;
  private readonly conflictDetector: ConflictDetector;
  private readonly actionRecommender: ActionRecommender;

  constructor(options: MemoryPipelineOptions) {
    this.extractor = options.extractor;
    this.memoryStore = options.memoryStore;
    this.pendingCandidateStore = options.pendingCandidateStore;
    this.auditLogStore = options.auditLogStore;
    this.ingestor = options.ingestor ?? new SessionIngestor();
    this.classifier = options.classifier ?? new MemoryClassifier();
    this.policyEngine = options.policyEngine ?? new PolicyEngine();
    this.deduplicator = options.deduplicator ?? new Deduplicator();
    this.conflictDetector = options.conflictDetector ?? new ConflictDetector();
    this.actionRecommender = options.actionRecommender ?? new ActionRecommender();
  }

  async processStructured(
    projectId: string,
    candidates: MemoryCandidate[],
    options: MemoryProcessingOptions = {},
  ): Promise<MemoryPipelineResult> {
    const normalized = candidates.map((c) => c.projectId === projectId ? c : { ...c, projectId });
    const existing = await this.memoryStore.list(projectId);
    const pendingCandidates: MemoryCandidate[] = await this.pendingCandidateStore.list(projectId);

    const result = await this.processCandidates(projectId, normalized, existing, pendingCandidates, undefined, options);

    return {
      projectId,
      ...result,
      redactions: []
    };
  }

  async process(input: SessionInput, options: MemoryProcessingOptions = {}): Promise<MemoryPipelineResult> {
    const ingested = this.ingestor.ingest(input);
    const extracted = await this.extractor.extract(ingested.input);
    const existing = await this.memoryStore.list(input.projectId);
    const pendingCandidates: MemoryCandidate[] = await this.pendingCandidateStore.list(input.projectId);

    await this.auditLogStore.append({
      id: createId("audit"),
      projectId: input.projectId,
      type: "session_ingested",
      createdAt: nowIso(),
      details: {
        redactionCount: ingested.redactions.length,
        transcriptHash: ingested.transcriptHash
      }
    });

    const result = await this.processCandidates(
      input.projectId,
      extracted,
      existing,
      pendingCandidates,
      ingested.transcriptHash,
      options,
    );

    return {
      projectId: input.projectId,
      ...result,
      redactions: ingested.redactions
    };
  }

  private async processCandidates(
    projectId: string,
    extracted: MemoryCandidate[],
    existing: MemoryEntry[],
    pendingCandidates: MemoryCandidate[],
    transcriptHash: string | undefined,
    options: MemoryProcessingOptions,
  ): Promise<{ saved: MemoryEntry[]; pending: MemoryCandidate[]; rejected: MemoryCandidate[]; candidates: MemoryCandidate[]; superseded: MemoryEntry[] }> {
    const saved: MemoryEntry[] = [];
    const pending: MemoryCandidate[] = [];
    const rejected: MemoryCandidate[] = [];
    const candidates: MemoryCandidate[] = [];
    const supersededEntries: MemoryEntry[] = [];
    const fingerprints = extracted.flatMap((candidate) => {
      const fingerprint = sessionCandidateFingerprint(this.withTranscriptHash(candidate, transcriptHash));
      return fingerprint ? [fingerprint] : [];
    });
    const processedFingerprints = new Set(fingerprints.length > 0
      ? await this.auditLogStore.findProcessedSessionFingerprints(projectId, [...new Set(fingerprints)])
      : []);

    for (const rawCandidate of extracted) {
      await this.auditLogStore.append({
        id: createId("audit"),
        projectId,
        type: "candidate_extracted",
        entityId: rawCandidate.id,
        createdAt: nowIso(),
        details: { type: rawCandidate.type }
      });

      let candidate = this.withTranscriptHash(this.classifier.classify(rawCandidate), transcriptHash);
      const policyCheck = this.policyEngine.evaluate(candidate);
      candidate = {
        ...candidate,
        sensitivity: policyCheck.sensitivity
      };

      if (!policyCheck.allowed) {
        const rejectedCandidate = this.reject(candidate, policyCheck.violations.join(" "));
        rejected.push(rejectedCandidate);
        candidates.push(rejectedCandidate);
        await this.auditRejected(rejectedCandidate);
        continue;
      }

      const fingerprint = sessionCandidateFingerprint(candidate);
      const duplicate = this.deduplicator.findDuplicate(candidate, [...existing, ...saved, ...pendingCandidates]);
      if (duplicate) {
        const rejectedCandidate = this.reject(
          {
            ...candidate,
            duplicateOf: duplicate.id
          },
          "Duplicate memory already exists."
        );
        rejected.push(rejectedCandidate);
        candidates.push(rejectedCandidate);
        const alreadyStored = "status" in duplicate && duplicate.status === "active";
        await this.auditRejected(rejectedCandidate, alreadyStored);
        if (alreadyStored && fingerprint) processedFingerprints.add(fingerprint);
        continue;
      }

      if (fingerprint && processedFingerprints.has(fingerprint)) {
        const rejectedCandidate = this.reject(candidate, "Previously handled content from this session.");
        rejected.push(rejectedCandidate);
        candidates.push(rejectedCandidate);
        await this.auditRejected(rejectedCandidate);
        continue;
      }

      const conflicts = this.conflictDetector.findConflicts(candidate, [...existing, ...saved]);

      const canAutoSupersede =
        conflicts.length > 0 &&
        candidate.confidence === "high" &&
        conflicts.every((c) => c.kind === "version_mismatch" || c.kind === "alternative");

      if (canAutoSupersede && !options.preserveExistingConflicts && !options.requireReview) {
        for (const conflict of conflicts) {
          const superseded = await this.memoryStore.supersede(projectId, conflict.memory.id);
          supersededEntries.push(superseded);
          const idx = existing.findIndex((m) => m.id === conflict.memory.id);
          if (idx >= 0) {
            existing.splice(idx, 1);
          }
          await this.auditLogStore.append({
            id: createId("audit"),
            projectId,
            type: "memory_superseded",
            entityId: conflict.memory.id,
            createdAt: nowIso(),
            details: { supersededBy: candidate.id, reason: "Auto-superseded by clear-cut conflict." }
          });
        }
      }

      if (conflicts.length > 0 && (!canAutoSupersede || options.preserveExistingConflicts || options.requireReview)) {
        candidate = {
          ...candidate,
          conflictWith: conflicts.map((c) => c.memory.id)
        };
      }

      const action = this.actionRecommender.recommend(candidate, {
        hasConflict: !canAutoSupersede && conflicts.length > 0,
        isDuplicate: false
      });
      const recommendedAction = options.requireReview && action !== "reject" ? "ask_user" : action;
      candidate = {
        ...candidate,
        recommendedAction,
        updatedAt: nowIso()
      };

      candidates.push(candidate);

      if (recommendedAction === "auto_save") {
        const entry = memoryEntryFromCandidate(candidate, nowIso());
        const stored = await saveAcceptedMemory(this.memoryStore, entry, candidate.conflictWith ?? [], options.stage);
        saved.push(stored);
        existing.push(stored);
        await this.auditMemorySaved({
          id: createId("audit"),
          projectId,
          type: "memory_saved",
          entityId: stored.id,
          createdAt: nowIso(),
          details: { candidateId: candidate.id, ...(fingerprint ? { sessionFingerprint: fingerprint } : {}) }
        }, options.preserveExistingConflicts === true);
        if (fingerprint) processedFingerprints.add(fingerprint);
        continue;
      }

      if (recommendedAction === "ask_user") {
        const storedCandidate = await this.pendingCandidateStore.save(candidate);
        pending.push(storedCandidate);
        pendingCandidates.push(storedCandidate);
        await this.auditLogStore.append({
          id: createId("audit"),
          projectId,
          type: "candidate_queued",
          entityId: candidate.id,
          createdAt: nowIso(),
          details: { conflictWith: candidate.conflictWith ?? [] }
        });
        continue;
      }

      const rejectedCandidate = this.reject(candidate, "Rejected by recommendation policy.");
      rejected.push(rejectedCandidate);
      await this.auditRejected(rejectedCandidate);
    }

    return {
      saved,
      pending,
      rejected,
      candidates,
      superseded: supersededEntries
    };
  }

  private withTranscriptHash(candidate: MemoryCandidate, transcriptHash: string | undefined): MemoryCandidate {
    if (!transcriptHash) {
      return candidate;
    }

    return {
      ...candidate,
      source: {
        ...candidate.source,
        transcriptHash
      }
    };
  }

  private reject(candidate: MemoryCandidate, reason: string): MemoryCandidate {
    return {
      ...candidate,
      recommendedAction: "reject",
      rejectionReason: reason,
      updatedAt: nowIso()
    };
  }

  private async auditRejected(candidate: MemoryCandidate, processedSession = false): Promise<void> {
    const fingerprint = processedSession ? sessionCandidateFingerprint(candidate) : undefined;
    await this.auditLogStore.append({
      id: createId("audit"),
      projectId: candidate.projectId,
      type: "candidate_rejected",
      entityId: candidate.id,
      createdAt: nowIso(),
      details: {
        reason: candidate.rejectionReason,
        duplicateOf: candidate.duplicateOf,
        ...(fingerprint ? { sessionFingerprint: fingerprint, processedSession: true } : {})
      }
    });
  }

  private async auditMemorySaved(event: Parameters<AuditLogStore["append"]>[0], allowHandoffOnFailure: boolean): Promise<void> {
    if (!allowHandoffOnFailure) {
      await this.auditLogStore.append(event);
      return;
    }
    try {
      await this.auditLogStore.append(event);
    } catch {
      // GitHub handlers persist the resulting proposal after this processing step.
    }
  }
}
