import { describe, expect, it } from "vitest";
import {
  absolutePathSchema, auditResponseSchema, collaborationStatusResponseSchema, endpoints, errorResponseSchema,
  ingestRequestSchema, memoryMutationResponseSchema, rememberRequestSchema, resolveDaemonPaths,
} from "@openmembrane/protocol";
import type { EndpointName } from "@openmembrane/protocol";
import { entry } from "./helpers";
import { projectRoot, protocolFixtures } from "./protocolFixtures";

describe("v1 protocol", () => {
  it("defines endpoints with unique methods and versioned paths", () => {
    const routes = Object.values(endpoints).map((endpoint) => `${endpoint.method} ${endpoint.path}`);
    expect(new Set(routes).size).toBe(routes.length);
    for (const endpoint of Object.values(endpoints)) expect(endpoint.path).toMatch(/^\/v1\//);
  });

  for (const name of Object.keys(endpoints) as EndpointName[]) {
    it(`round-trips the ${name} request and response without losing fields`, () => {
      const fixture = protocolFixtures[name];
      expect(endpoints[name].request.parse(JSON.parse(JSON.stringify(fixture.request)))).toEqual(fixture.request);
      expect(endpoints[name].response.parse(JSON.parse(JSON.stringify(fixture.response)))).toEqual(fixture.response);
      if (endpoints[name].projectScoped) {
        expect(endpoints[name].request.safeParse({ ...fixture.request, projectRoot: "relative" }).success).toBe(false);
        expect(endpoints[name].request.safeParse({ ...fixture.request, storageBackend: "unknown" }).success).toBe(false);
      }
    });
  }

  it("carries every knowledge gate assertion kind and rejects unsupported ones", () => {
    const { request } = endpoints.approveKnowledgeGateRule;
    for (const assertion of [
      { kind: "companion_change", companionPaths: ["docs/**"] }, { kind: "forbidden_import", modules: ["lodash"] },
    ]) {
      expect(request.parse({ projectRoot, memoryId: "mem_1", assertion })).toMatchObject({ assertion });
    }
    expect(request.safeParse({ projectRoot, memoryId: "mem_1", assertion: { kind: "companion_change", pattern: "x" } }).success).toBe(false);
    expect(request.safeParse({ projectRoot, memoryId: "mem_1", assertion: { kind: "natural_language" } }).success).toBe(false);
  });

  it("accepts relationship and candidate edit audit events", () => {
    const events = (["relationship_created", "relationship_removed", "candidate_updated"] as const).map((type) => ({
      id: `audit_${type}`, projectId: "project-a", type, entityId: "rel_1", createdAt: "2026-05-08T00:00:00.000Z",
    }));
    expect(auditResponseSchema.parse(events)).toEqual(events);
  });

  it("validates required inputs and existing MCP bounds", () => {
    expect(absolutePathSchema.safeParse("relative").success).toBe(false);
    expect(rememberRequestSchema.safeParse({ projectRoot }).success).toBe(false);
    expect(rememberRequestSchema.safeParse({ projectRoot, items: [] }).success).toBe(false);
    expect(rememberRequestSchema.safeParse({ projectRoot, content: "Too short", type: "coding_rule" }).success).toBe(false);
    expect(rememberRequestSchema.safeParse({ projectRoot, content: "Use standalone components.", type: "coding_rule" }).success).toBe(true);
    expect(ingestRequestSchema.safeParse({ projectRoot }).success).toBe(false);
    expect(ingestRequestSchema.safeParse({ projectRoot, transcript: "x".repeat(100_001) }).success).toBe(false);
    expect(ingestRequestSchema.safeParse({ projectRoot, summary: "x".repeat(10_001) }).success).toBe(false);
    expect(endpoints.getRelevantContext.request.safeParse({ projectRoot, query: "x", limit: 51 }).success).toBe(false);
    expect(endpoints.getDiagnostics.request.safeParse({ projectRoot, limit: 501 }).success).toBe(false);
    expect(endpoints.getKnowledgeGraph.request.safeParse({ projectRoot, limit: 501 }).success).toBe(false);
    expect(endpoints.getKnowledgeGraph.request.safeParse({ projectRoot, relationshipTypes: ["invalid"] }).success).toBe(false);
    expect(endpoints.getKnowledgeGraph.request.safeParse({ projectRoot, unexpected: true }).success).toBe(false);
    expect(endpoints.getKnowledgeGraphEntity.request.safeParse({ projectRoot, kind: "invalid", id: "x" }).success).toBe(false);
    expect(endpoints.health.response.safeParse({ projectRoot }).success).toBe(false);
  });

  it("does not silently discard malformed publication responses", () => {
    expect(memoryMutationResponseSchema.safeParse({ ...entry(), kind: "published" }).success).toBe(false);
    expect(memoryMutationResponseSchema.safeParse({ ...entry(), kind: "retry_scheduled", code: "wrong" }).success).toBe(false);
    expect(memoryMutationResponseSchema.safeParse({ ...entry(), sensitivity: "secret" }).success).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("rejects drive-dependent rooted paths but accepts drive and UNC absolute paths", () => {
    for (const path of ["\\project", "/project", "\\", "/", "D:project", "\\\\server"]) {
      expect(absolutePathSchema.safeParse(path).success, path).toBe(false);
      expect(endpoints.searchMemory.request.safeParse({ projectRoot: path }).success, path).toBe(false);
      expect(endpoints.searchMemory.request.safeParse({ projectRoot, storageDir: path }).success, path).toBe(false);
    }
    for (const path of ["D:\\project", "D:/project", "D:\\", "\\\\server\\share", "\\\\server\\share\\project"]) {
      expect(absolutePathSchema.safeParse(path).success, path).toBe(true);
    }
  });

  it("round-trips safe errors and local collaboration status", () => {
    const error = { error: { code: "VALIDATION_ERROR", safeMessage: "Invalid request.", diagnosticId: "diag_1" } };
    expect(errorResponseSchema.parse(JSON.parse(JSON.stringify(error)))).toEqual(error);
    expect(errorResponseSchema.safeParse({ error: { code: "INVALID", safeMessage: "Invalid" } }).success).toBe(false);
    const local = { mode: "local_private", proposals: { proposed: 0, active: 0, rejected: 0, syncFailed: 0, conflict: 0 }, retries: [] };
    expect(collaborationStatusResponseSchema.parse(local)).toEqual(local);
    expect(endpoints.configureGitHubTeamMode.response.parse({ kind: "rejected", code: "GITHUB_AUTH_REQUIRED", message: "Authenticate." })).toEqual({ kind: "rejected", code: "GITHUB_AUTH_REQUIRED", message: "Authenticate." });
  });

  it("requires an explicit diagnostic when the CLI pending reminder is unavailable", () => {
    const response = {
      memories: [entry()], pendingCandidateCount: null,
      pendingReminderError: { code: "STORAGE_ERROR", safeMessage: "Could not load pending candidates.", diagnosticId: "diag_pending" },
    };
    expect(endpoints.getCliContext.response.parse(JSON.parse(JSON.stringify(response)))).toEqual(response);
    expect(endpoints.getCliContext.response.safeParse({ memories: [], pendingCandidateCount: null }).success).toBe(false);
    expect(endpoints.getCliContext.response.parse({ memories: [], pendingCandidateCount: 0 })).toEqual({
      memories: [], pendingCandidateCount: 0,
    });
  });

  it("allows ingestion callers to restrict extraction but never enable a provider", () => {
    expect(ingestRequestSchema.parse({ projectRoot, transcript: "Rule: Use ESM.", extractionEnabled: false })).toMatchObject({
      extractionEnabled: false,
    });
    expect(ingestRequestSchema.safeParse({ projectRoot, transcript: "Rule: Use ESM.", extractionEnabled: true }).success).toBe(false);
  });
});

describe("shared per-user daemon paths", () => {
  it("uses XDG_RUNTIME_DIR on Unix and the home fallback otherwise", () => {
    const xdg = resolveDaemonPaths({ platform: "linux", homeDir: "/home/alice", runtimeDir: "/run/user/1000" });
    expect(xdg.runDir).toBe("/run/user/1000/openmembrane");
    expect(xdg.socketPath).toBe("/run/user/1000/openmembrane/daemon.sock");
    expect(xdg.tokenPath).toBe("/run/user/1000/openmembrane/token");
    expect(resolveDaemonPaths({ platform: "darwin", homeDir: "/Users/alice", runtimeDir: "" }).runDir).toBe("/Users/alice/.openmembrane/run");
  });

  it("ignores XDG on Windows and uses Windows path semantics", () => {
    const paths = resolveDaemonPaths({ platform: "win32", homeDir: "C:\\Users\\alice", runtimeDir: "/run/user/1000" });
    expect(paths.runDir).toBe("C:\\Users\\alice\\.openmembrane\\run");
    expect(paths.endpointPath).toBe("C:\\Users\\alice\\.openmembrane\\run\\endpoint.json");
    expect(() => resolveDaemonPaths({ platform: "linux", homeDir: "/home/alice", runtimeDir: "relative" })).toThrow("absolute");
  });
});
