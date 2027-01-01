import { join } from "node:path";
import type { MemoryEntry, MemoryListOptions, MemorySearchOptions, MemoryStore } from "@openmembrane/core";
import { OpenMembraneError } from "@openmembrane/core";
import { nowIso } from "@openmembrane/shared";
import { findEntry, listEntries, saveEntry } from "./directoryStore";
import { migrateMemories } from "./migrate";
import { searchEntries } from "./searchEntries";

export class JsonMemoryStore implements MemoryStore {
  private readonly baseDir: string;
  private readonly legacyPath: string;
  private migrated = false;

  constructor(baseDir: string) {
    this.baseDir = join(baseDir, "memories");
    this.legacyPath = join(baseDir, "memories.json");
  }

  private async ensureMigrated(): Promise<void> {
    if (!this.migrated) {
      await migrateMemories(this.legacyPath, this.baseDir);
      this.migrated = true;
    }
  }

  async list(projectId: string, options: MemoryListOptions = {}): Promise<MemoryEntry[]> {
    await this.ensureMigrated();
    const entries = await listEntries<MemoryEntry>(this.baseDir);
    return entries.filter((m) => m.projectId === projectId && (options.includeSuperseded || m.status === "active"));
  }

  async findById(projectId: string, memoryId: string): Promise<MemoryEntry | undefined> {
    await this.ensureMigrated();
    return findEntry<MemoryEntry>(this.baseDir, projectId, memoryId);
  }

  async save(entry: MemoryEntry): Promise<MemoryEntry> {
    await this.ensureMigrated();
    await saveEntry(this.baseDir, entry);
    return entry;
  }

  async supersede(projectId: string, memoryId: string, supersededBy?: string): Promise<MemoryEntry> {
    await this.ensureMigrated();
    const existing = await this.findById(projectId, memoryId);
    if (existing === undefined) {
      throw new OpenMembraneError({
        code: "MEMORY_NOT_FOUND",
        message: `Memory ${memoryId} was not found.`,
        safeMessage: "The memory was not found.",
        details: { memoryId },
      });
    }

    if (existing.status === "superseded") {
      throw new OpenMembraneError({
        code: "MEMORY_ALREADY_SUPERSEDED",
        message: `Memory ${memoryId} is already superseded.`,
        safeMessage: "The memory is already superseded.",
        details: { memoryId },
      });
    }

    const updated: MemoryEntry = {
      ...existing,
      status: "superseded",
      supersededAt: nowIso(),
      ...(supersededBy !== undefined ? { supersededBy } : {}),
    };
    await saveEntry(this.baseDir, updated);
    return updated;
  }

  async search(projectId: string, query: string, options: MemorySearchOptions = {}): Promise<MemoryEntry[]> {
    await this.ensureMigrated();
    const rows = await this.list(projectId);
    return searchEntries(rows, query, options)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
      .slice(0, options.limit === null ? undefined : options.limit ?? 20);
  }
}
