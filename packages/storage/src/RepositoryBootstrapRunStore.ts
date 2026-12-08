import { createHash } from "node:crypto";
import { join } from "node:path";
import { bootstrapOutcomes, bootstrapRunStates, maxRetainedBootstrapRuns, OpenMembraneError } from "@openmembrane/core";
import type { RepositoryBootstrapRunStore, RepositoryBootstrapRunSummary } from "@openmembrane/core";
import { readJsonArray, writeJsonArray } from "./jsonFile";

export function isRepositoryBootstrapRunSummary(value: unknown): value is RepositoryBootstrapRunSummary {
  if (typeof value !== "object" || value === null) return false;
  const run = value as Partial<RepositoryBootstrapRunSummary>;
  const count = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 0;
  return typeof run.runId === "string" && bootstrapRunStates.includes(run.state as never) &&
    (run.outcome === undefined || bootstrapOutcomes.includes(run.outcome)) &&
    typeof run.startedAt === "string" && typeof run.updatedAt === "string" &&
    (run.endedAt === undefined || typeof run.endedAt === "string") &&
    (run.source === "snapshot" || run.source === "working_tree") &&
    (run.budget === "standard" || run.budget === "expanded") &&
    typeof run.snapshotCommit === "string" && typeof run.selectionFingerprint === "string" &&
    typeof run.coverage === "object" && run.coverage !== null &&
    [run.coverage.planned, run.coverage.analysed, run.coverage.skipped, run.coverage.failed, run.coverage.excluded].every(count) &&
    typeof run.candidates === "object" && run.candidates !== null &&
    [run.candidates.extracted, run.candidates.pending, run.candidates.conflicts, run.candidates.duplicates, run.candidates.filtered].every(count) &&
    typeof run.partialCoverage === "boolean" && count(run.retryCount);
}

export function sortAndPruneRuns(runs: RepositoryBootstrapRunSummary[]): RepositoryBootstrapRunSummary[] {
  return [...runs]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId))
    .slice(0, maxRetainedBootstrapRuns);
}

/** JSON backend: one bounded file per project root under `bootstrap/runs/`. */
export class JsonRepositoryBootstrapRunStore implements RepositoryBootstrapRunStore {
  constructor(private readonly baseDir: string) {}

  async list(projectId: string, scopeKey: string, limit = maxRetainedBootstrapRuns): Promise<RepositoryBootstrapRunSummary[]> {
    const rows = await readJsonArray<unknown>(this.path(projectId, scopeKey));
    if (!rows.every(isRepositoryBootstrapRunSummary)) {
      throw new OpenMembraneError({ code: "STORAGE_INVALID_JSON", message: "The local repository bootstrap run history is invalid." });
    }
    return sortAndPruneRuns(rows).slice(0, Math.max(0, limit));
  }

  async save(projectId: string, scopeKey: string, summary: RepositoryBootstrapRunSummary): Promise<void> {
    const rows = await this.list(projectId, scopeKey);
    await writeJsonArray(this.path(projectId, scopeKey), sortAndPruneRuns([summary, ...rows.filter(run => run.runId !== summary.runId)]));
  }

  private path(projectId: string, scopeKey: string): string {
    const key = createHash("sha256").update(JSON.stringify([projectId, scopeKey])).digest("hex");
    return join(this.baseDir, "bootstrap", "runs", `${key}.json`);
  }
}
