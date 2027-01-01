import type {
  Confidence,
  MemoryCandidate,
  MemoryScope,
  MemorySource,
  MemoryType,
  Sensitivity
} from "./MemoryCandidate";

export const memoryStatuses = ["active", "superseded"] as const;
export type MemoryStatus = (typeof memoryStatuses)[number];

export interface MemoryEntry {
  id: string;
  projectId: string;
  type: MemoryType;
  content: string;
  scope: MemoryScope;
  confidence: Confidence;
  sensitivity: Exclude<Sensitivity, "secret">;
  source: MemorySource;
  reason: string;
  tags: string[];
  status: MemoryStatus;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  supersededBy?: string;
  supersededAt?: string;
}

export function memoryIdForCandidate(candidateId: string): string {
  return candidateId.replace(/^cand_/, "mem_");
}

/** Hands an accepted memory to a review. It runs before the memory is saved, which then happens without putting it in use. */
export type StageMemory = (memory: MemoryEntry, replaces: string[]) => Promise<void>;

/** Returns the accepted memory. With `stage`, the stored copy is never active, so an interruption cannot expose it unreviewed. */
export async function saveAcceptedMemory(
  store: {
    save(entry: MemoryEntry): Promise<MemoryEntry>;
    findById(projectId: string, memoryId: string): Promise<MemoryEntry | undefined>;
  },
  memory: MemoryEntry,
  replaces: string[],
  stage: StageMemory | undefined,
): Promise<MemoryEntry> {
  if (stage === undefined) return store.save(memory);
  await stage(memory, replaces);
  // An approval repeated after an interruption can meet the reviewed version, which stays in use until the review decides.
  if ((await store.findById(memory.projectId, memory.id))?.status === "active") return memory;
  await store.save({ ...memory, status: "superseded", supersededAt: memory.updatedAt });
  return memory;
}

export function memoryEntryFromCandidate(candidate: MemoryCandidate, approvedAt: string): MemoryEntry {
  if (candidate.sensitivity === "secret") {
    throw new Error("Secret candidates cannot be converted to saved memory entries.");
  }

  return {
    id: memoryIdForCandidate(candidate.id),
    projectId: candidate.projectId,
    type: candidate.type,
    content: candidate.content,
    scope: candidate.scope,
    confidence: candidate.confidence,
    sensitivity: candidate.sensitivity,
    source: candidate.source,
    reason: candidate.reason,
    tags: candidate.tags,
    status: "active",
    createdAt: candidate.createdAt,
    updatedAt: approvedAt,
    approvedAt
  };
}
