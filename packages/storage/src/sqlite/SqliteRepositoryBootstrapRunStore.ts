import type Database from "better-sqlite3";
import { maxRetainedBootstrapRuns, OpenMembraneError } from "@openmembrane/core";
import type { RepositoryBootstrapRunStore, RepositoryBootstrapRunSummary } from "@openmembrane/core";
import { isRepositoryBootstrapRunSummary } from "../RepositoryBootstrapRunStore";

export class SqliteRepositoryBootstrapRunStore implements RepositoryBootstrapRunStore {
  constructor(private readonly db: Database.Database) {}

  async list(projectId: string, scopeKey: string, limit = maxRetainedBootstrapRuns): Promise<RepositoryBootstrapRunSummary[]> {
    const rows = this.db.prepare(
      "SELECT data FROM bootstrap_runs WHERE projectId = ? AND scopeKey = ? ORDER BY startedAt DESC, runId DESC LIMIT ?",
    ).all(projectId, scopeKey, Math.max(0, Math.min(limit, maxRetainedBootstrapRuns))) as Array<{ data: string }>;
    return rows.map(({ data }) => {
      let parsed: unknown;
      try { parsed = JSON.parse(data); } catch { parsed = undefined; }
      if (!isRepositoryBootstrapRunSummary(parsed)) {
        throw new OpenMembraneError({ code: "STORAGE_INVALID_JSON", message: "The local repository bootstrap run history is invalid." });
      }
      return parsed;
    });
  }

  async save(projectId: string, scopeKey: string, summary: RepositoryBootstrapRunSummary): Promise<void> {
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO bootstrap_runs (projectId, scopeKey, runId, startedAt, updatedAt, data)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(projectId, scopeKey, runId) DO UPDATE SET updatedAt = excluded.updatedAt, data = excluded.data
      `).run(projectId, scopeKey, summary.runId, summary.startedAt, summary.updatedAt, JSON.stringify(summary));
      this.db.prepare(`
        DELETE FROM bootstrap_runs WHERE projectId = ? AND scopeKey = ? AND runId NOT IN (
          SELECT runId FROM bootstrap_runs WHERE projectId = ? AND scopeKey = ? ORDER BY startedAt DESC, runId DESC LIMIT ?
        )
      `).run(projectId, scopeKey, projectId, scopeKey, maxRetainedBootstrapRuns);
    })();
  }
}
