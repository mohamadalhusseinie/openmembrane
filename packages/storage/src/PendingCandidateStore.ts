import { join } from "node:path";
import type { MemoryCandidate, PendingCandidateStore } from "@openmembrane/core";
import { deleteEntry, findEntry, listEntries, saveEntry } from "./directoryStore";
import { migratePending } from "./migrate";

export class JsonPendingCandidateStore implements PendingCandidateStore {
  private readonly baseDir: string;
  private readonly legacyPath: string;
  private migrated = false;

  constructor(baseDir: string) {
    this.baseDir = join(baseDir, "pending");
    this.legacyPath = join(baseDir, "pending-candidates.json");
  }

  private async ensureMigrated(): Promise<void> {
    if (!this.migrated) {
      await migratePending(this.legacyPath, this.baseDir);
      this.migrated = true;
    }
  }

  async list(projectId: string): Promise<MemoryCandidate[]> {
    await this.ensureMigrated();
    const entries = await listEntries<MemoryCandidate>(this.baseDir);
    return entries.filter((c) => c.projectId === projectId);
  }

  async findById(projectId: string, candidateId: string): Promise<MemoryCandidate | undefined> {
    await this.ensureMigrated();
    return findEntry<MemoryCandidate>(this.baseDir, projectId, candidateId);
  }

  async save(candidate: MemoryCandidate): Promise<MemoryCandidate> {
    await this.ensureMigrated();
    await saveEntry(this.baseDir, candidate);
    return candidate;
  }

  async remove(projectId: string, candidateId: string): Promise<void> {
    await this.ensureMigrated();
    await deleteEntry(this.baseDir, projectId, candidateId);
  }
}
