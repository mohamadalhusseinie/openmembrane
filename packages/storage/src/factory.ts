import { join } from "node:path";
import type { AuditLogStore, DiagnosticsLogStore, MemoryStore, PendingCandidateStore, RelationshipStore, RepositoryBootstrapRunStore } from "@openmembrane/core";
import { JsonMemoryStore } from "./MemoryStore";
import { JsonPendingCandidateStore } from "./PendingCandidateStore";
import { JsonAuditLogStore } from "./AuditLogStore";
import { JsonDiagnosticsLogStore } from "./DiagnosticsLogStore";
import { JsonRelationshipStore } from "./RelationshipStore";
import { JsonRepositoryBootstrapRunStore } from "./RepositoryBootstrapRunStore";

export type StorageBackend = "json" | "sqlite";

export interface StorageBackendConfig {
  backend: StorageBackend;
  baseDir: string;
}

export interface StoreSet {
  memoryStore: MemoryStore;
  pendingCandidateStore: PendingCandidateStore;
  auditLogStore: AuditLogStore;
  diagnosticsLogStore: DiagnosticsLogStore;
  relationshipStore: RelationshipStore;
  repositoryBootstrapRunStore: RepositoryBootstrapRunStore;
  close?: () => void;
}

export async function createStores(config: StorageBackendConfig): Promise<StoreSet> {
  if (config.backend === "sqlite") {
    const { openDatabase } = await import("./sqlite/db");
    const { SqliteMemoryStore } = await import("./sqlite/SqliteMemoryStore");
    const { SqlitePendingCandidateStore } = await import("./sqlite/SqlitePendingCandidateStore");
    const { SqliteAuditLogStore } = await import("./sqlite/SqliteAuditLogStore");
    const { SqliteDiagnosticsLogStore } = await import("./sqlite/SqliteDiagnosticsLogStore");
    const { SqliteRelationshipStore } = await import("./sqlite/SqliteRelationshipStore");
    const { SqliteRepositoryBootstrapRunStore } = await import("./sqlite/SqliteRepositoryBootstrapRunStore");

    const dbPath = join(config.baseDir, "openmembrane.db");
    const db = openDatabase(dbPath);
    return {
      memoryStore: new SqliteMemoryStore(db),
      pendingCandidateStore: new SqlitePendingCandidateStore(db),
      auditLogStore: new SqliteAuditLogStore(db),
      diagnosticsLogStore: new SqliteDiagnosticsLogStore(db),
      relationshipStore: new SqliteRelationshipStore(db),
      repositoryBootstrapRunStore: new SqliteRepositoryBootstrapRunStore(db),
      close: () => db.close(),
    };
  }

  return {
    memoryStore: new JsonMemoryStore(config.baseDir),
    pendingCandidateStore: new JsonPendingCandidateStore(config.baseDir),
    auditLogStore: new JsonAuditLogStore(config.baseDir),
    diagnosticsLogStore: new JsonDiagnosticsLogStore(config.baseDir),
    relationshipStore: new JsonRelationshipStore(config.baseDir),
    repositoryBootstrapRunStore: new JsonRepositoryBootstrapRunStore(config.baseDir),
  };
}
