import { createHash } from "node:crypto";
import { join } from "node:path";
import { bootstrapOutcomes, bootstrapStates, OpenMembraneError } from "@openmembrane/core";
import type { RepositoryBootstrapRecord } from "@openmembrane/core";
import { readJsonObject, writeJsonObject } from "./jsonFile";
import type { StorageBackend } from "./factory";

export class RepositoryBootstrapStore {
  private readonly path: string;

  constructor(baseDir: string, projectId: string, projectRoot: string, backend: StorageBackend) {
    const rootKey = process.platform === "win32" ? projectRoot.toLowerCase() : projectRoot;
    const key = createHash("sha256").update(JSON.stringify([projectId, rootKey, backend])).digest("hex");
    this.path = join(baseDir, "bootstrap", `${key}.json`);
  }

  async read(): Promise<RepositoryBootstrapRecord | undefined> {
    const value = await readJsonObject<RepositoryBootstrapRecord>(this.path);
    if (value === undefined) return undefined;
    if (!bootstrapStates.includes(value.state) || typeof value.updatedAt !== "string" ||
      !Array.isArray(value.processedFiles) || !value.processedFiles.every((path) => typeof path === "string") ||
      ![value.scannedFiles, value.skippedFiles, value.pendingCount, value.rejectedCount].every((count) => Number.isSafeInteger(count) && count >= 0) ||
      (value.consentToken !== undefined && typeof value.consentToken !== "string") ||
      (value.snapshotCommit !== undefined && typeof value.snapshotCommit !== "string") ||
      (value.lookupPullRequests !== undefined && typeof value.lookupPullRequests !== "boolean") ||
      (value.runId !== undefined && typeof value.runId !== "string") ||
      (value.selectedPaths !== undefined && (!Array.isArray(value.selectedPaths) || !value.selectedPaths.every(path => typeof path === "string"))) ||
      (value.contentHashes !== undefined && (typeof value.contentHashes !== "object" || value.contentHashes === null ||
        !Object.values(value.contentHashes).every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)))) ||
      (value.selectionToken !== undefined && typeof value.selectionToken !== "string") ||
      (value.budget !== undefined && value.budget !== "standard" && value.budget !== "expanded") ||
      (value.source !== undefined && value.source !== "snapshot" && value.source !== "working_tree") ||
      (value.outcome !== undefined && !bootstrapOutcomes.includes(value.outcome)) ||
      [value.failedFiles, value.duplicateCount, value.conflictCount].some(count => count !== undefined && !(Number.isSafeInteger(count) && count >= 0))) {
      throw new OpenMembraneError({ code: "STORAGE_INVALID_JSON", message: "The local repository bootstrap state is invalid." });
    }
    return value;
  }

  async save(value: RepositoryBootstrapRecord): Promise<void> {
    await writeJsonObject(this.path, value);
  }
}
