import { createHash } from "node:crypto";
import { join } from "node:path";
import { bootstrapStates, OpenMembraneError } from "@openmembrane/core";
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
      (value.lookupPullRequests !== undefined && typeof value.lookupPullRequests !== "boolean")) {
      throw new OpenMembraneError({ code: "STORAGE_INVALID_JSON", message: "The local repository bootstrap state is invalid." });
    }
    return value;
  }

  async save(value: RepositoryBootstrapRecord): Promise<void> {
    await writeJsonObject(this.path, value);
  }
}
