import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryApprovalService, MemoryConflictService, MemoryPipeline, MockMemoryExtractor } from "@openmembrane/core";
import type { AuditLogStore } from "@openmembrane/core";
import { JsonAuditLogStore, JsonMemoryStore, JsonPendingCandidateStore } from "@openmembrane/storage";
import { candidate } from "./helpers";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createPipeline() {
  const baseDir = await mkdtemp(join(tmpdir(), "openmembrane-test-"));
  tempDirs.push(baseDir);

  const memoryStore = new JsonMemoryStore(baseDir);
  const pendingCandidateStore = new JsonPendingCandidateStore(baseDir);
  const auditLogStore = new JsonAuditLogStore(baseDir);
  const pipeline = new MemoryPipeline({
    extractor: new MockMemoryExtractor(),
    memoryStore,
    pendingCandidateStore,
    auditLogStore
  });

  return { pipeline, memoryStore, pendingCandidateStore, auditLogStore };
}

describe("MemoryPipeline.processStructured", () => {
  it("queues high-confidence bootstrap facts without replacing conflicting active memory", async () => {
    const stores = await createPipeline();
    const original = await stores.pipeline.processStructured("project-a", [candidate({
      content: "Use React for the frontend UI framework.", scope: "frontend",
    })]);
    const result = await stores.pipeline.processStructured("project-a", [candidate({
      content: "Use Angular for the frontend UI framework.", scope: "frontend",
    })], { requireReview: true });
    expect(result.saved).toHaveLength(0);
    expect(result.superseded).toHaveLength(0);
    expect(result.pending).toHaveLength(1);
    expect(result.pending[0]?.conflictWith).toEqual([original.saved[0]!.id]);
    expect((await stores.memoryStore.list("project-a"))[0]?.content).toContain("React");
  });

  it("does not re-propose user-rejected repository evidence after a retry", async () => {
    const stores = await createPipeline();
    const source = {
      kind: "import" as const, tool: "repository-bootstrap",
      repository: {
        filePath: "src/rules.ts", startLine: 1, endLine: 1, snapshotCommit: "a".repeat(40),
        observedAt: "2026-11-28T00:00:00.000Z", attribution: "line_history" as const,
        historyStatus: "available" as const, commits: [],
        pullRequestStatus: "not_requested" as const, pullRequests: [],
      },
    };
    const first = await stores.pipeline.processStructured("project-a", [candidate({ source })], { requireReview: true });
    await new MemoryApprovalService(stores).reject("project-a", first.pending[0]!.id, "Not an agreed requirement.");
    const replay = await stores.pipeline.processStructured("project-a", [candidate({ source })], { requireReview: true });
    expect(replay.pending).toHaveLength(0);
    expect(replay.saved).toHaveLength(0);
    expect(replay.rejected).toHaveLength(1);
  });

  it.each(["automatic", "approval", "duplicate"] as const)("retains handled session identities after supersession: %s", async (mode) => {
    const stores = await createPipeline();
    const approval = new MemoryApprovalService(stores);
    const content = "Use React for the frontend UI framework.";
    const source = { kind: "session", tool: "opencode", sessionId: "ses_A" } as const;
    if (mode === "duplicate") {
      await stores.pipeline.processStructured("project-a", [candidate({ content, source: { kind: "manual" } })]);
    }
    const first = await stores.pipeline.processStructured("project-a", [
      candidate({ content, source, scope: "frontend", confidence: mode === "approval" ? "medium" : "high" }),
    ]);
    if (mode === "approval") await approval.approve("project-a", first.pending[0]!.id);
    const replacement = await stores.pipeline.processStructured("project-a", [candidate({
      id: "cand_replacement", content: "Use Angular for the frontend UI framework.", scope: "frontend",
      source: { kind: "session", tool: "opencode", sessionId: "ses_B" },
    })]);
    expect(replacement.pending).toHaveLength(1);
    const conflicts = new MemoryConflictService({ ...stores, approvalService: approval });
    const [conflict] = await conflicts.list("project-a");
    await conflicts.resolve("project-a", {
      candidateId: conflict!.candidate.id, conflictToken: conflict!.conflictToken, resolution: "replace_existing",
    });
    const replay = await stores.pipeline.processStructured("project-a", [candidate({ content, source, scope: "frontend" })]);
    expect(replay.saved).toHaveLength(0);
    expect(replay.pending).toHaveLength(0);
    expect((await stores.memoryStore.list("project-a")).map((memory) => memory.content))
      .toEqual(["Use Angular for the frontend UI framework."]);
  });

  it("does not propose the original text again after it was merged with the existing memory", async () => {
    const stores = await createPipeline();
    await stores.pipeline.processStructured("project-a", [candidate({ content: "Use React for the frontend UI framework.", source: { kind: "manual" } })]);
    const proposal = candidate({
      id: "cand_session", content: "Use Angular for the frontend UI framework.",
      source: { kind: "session", tool: "opencode", sessionId: "ses_merge" },
    });
    await stores.pipeline.processStructured("project-a", [proposal]);
    const conflicts = new MemoryConflictService({ ...stores, approvalService: new MemoryApprovalService(stores) });
    const [conflict] = await conflicts.list("project-a");
    const content = "New frontend screens follow the shared component guide.";
    await conflicts.resolve("project-a", {
      candidateId: conflict!.candidate.id, conflictToken: conflict!.conflictToken, resolution: "merge", content,
    });
    const replay = await stores.pipeline.processStructured("project-a", [{ ...proposal, id: "cand_replay" }]);
    expect(replay.saved).toEqual([]);
    expect(replay.pending).toEqual([]);
    expect((await stores.memoryStore.list("project-a")).map((memory) => memory.content)).toEqual([content]);
  });

  it("allows a later retry after policy rejection rather than marking incomplete extraction handled", async () => {
    const { pipeline } = await createPipeline();
    const source = { kind: "session", tool: "opencode", sessionId: "ses_retry" } as const;
    const content = "Use explicit TypeScript return types.";
    const first = await pipeline.processStructured("project-a", [candidate({ content, source, confidence: "low" })]);
    expect(first.rejected).toHaveLength(1);
    const retry = await pipeline.processStructured("project-a", [candidate({ content, source, confidence: "high" })]);
    expect(retry.saved).toHaveLength(1);
  });

  it("leaves a contradiction within one extraction batch to the reviewer and ignores the replayed original", async () => {
    const { pipeline, memoryStore } = await createPipeline();
    const content = "Use React for the frontend UI framework.";
    await pipeline.processStructured("project-a", [candidate({ id: "initial", content, source: { kind: "manual" } })]);
    const source = { kind: "session", tool: "opencode", sessionId: "ses_A" } as const;
    const result = await pipeline.processStructured("project-a", [
      candidate({ id: "duplicate", content, source, scope: "frontend" }),
      candidate({ id: "replacement", content: "Use Angular for the frontend UI framework.", scope: "frontend",
        source: { kind: "session", tool: "opencode", sessionId: "ses_B" } }),
      candidate({ id: "replay", content, source, scope: "frontend" }),
    ]);
    expect(result.saved).toEqual([]);
    expect(result.pending.map(({ content }) => content)).toEqual(["Use Angular for the frontend UI framework."]);
    expect(result.rejected).toHaveLength(2);
    expect((await memoryStore.list("project-a")).map((memory) => memory.content)).toEqual([content]);
  });

  it("suppresses normalized rejected session content without blocking explicit manual proposals", async () => {
    const stores = await createPipeline();
    const approval = new MemoryApprovalService(stores);
    const source = { kind: "session", tool: "opencode", sessionId: "ses_replay" } as const;
    const first = await stores.pipeline.processStructured("project-a", [
      candidate({ content: "Prefer explicit return types.", confidence: "medium", source }),
    ]);
    await approval.reject("project-a", first.pending[0]!.id);
    vi.spyOn(stores.auditLogStore, "list").mockRejectedValue(new Error("Full audit scans are forbidden."));
    const replay = await stores.pipeline.processStructured("project-a", [
      candidate({ content: "Prefer   explicit RETURN types!", source }),
    ]);
    expect(replay.pending).toHaveLength(0);
    expect(replay.saved).toHaveLength(0);
    expect(replay.rejected[0]?.rejectionReason).toBe("Previously handled content from this session.");
    const lookup = vi.spyOn(stores.auditLogStore, "findProcessedSessionFingerprints");
    const manual = await stores.pipeline.processStructured("project-a", [
      candidate({ content: "Prefer explicit return types.", source: { kind: "manual" } }),
    ]);
    expect(manual.saved).toHaveLength(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("saves a valid single candidate", async () => {
    const { pipeline } = await createPipeline();

    const result = await pipeline.processStructured("project-a", [
      candidate({ id: "cand_s1", content: "Always use strict mode in TypeScript." })
    ]);

    expect(result.saved).toHaveLength(1);
    expect(result.pending).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
  });

  it("saves multiple candidates in batch", async () => {
    const { pipeline } = await createPipeline();

    const result = await pipeline.processStructured("project-a", [
      candidate({ id: "cand_b1", content: "Use ESM modules exclusively." }),
      candidate({ id: "cand_b2", content: "Prefer explicit return types on exported functions." }),
      candidate({ id: "cand_b3", content: "No enums, use as const arrays." })
    ]);

    expect(result.saved).toHaveLength(3);
  });

  it("rejects duplicate candidates", async () => {
    const { pipeline } = await createPipeline();

    const first = await pipeline.processStructured("project-a", [
      candidate({ id: "cand_d1", content: "Use vitest for all unit tests." })
    ]);
    expect(first.saved).toHaveLength(1);

    const second = await pipeline.processStructured("project-a", [
      candidate({ id: "cand_d2", content: "Use vitest for all unit tests." })
    ]);

    expect(second.rejected).toHaveLength(1);
    expect(second.rejected[0]?.duplicateOf).toBeDefined();
    expect(second.saved).toHaveLength(0);
  });

  it.each([
    ["names another technology", "Use React for the frontend UI framework.", "Use Angular for the frontend UI framework."],
    ["differs in the version only", "Use Node 20 for every backend service in this repository.", "Use Node 22 for every backend service in this repository."],
    ["negates it", "Commit generated files to the repository.", "Do not commit generated files to the repository."],
  ])("queues a proposal that contradicts a saved memory because it %s, and changes nothing else", async (_case, saved, proposed) => {
    const { pipeline, memoryStore } = await createPipeline();
    await pipeline.processStructured("project-a", [candidate({ id: "cand_old", content: saved })]);

    const result = await pipeline.processStructured("project-a", [candidate({ id: "cand_new", content: proposed })]);

    expect(result.pending).toMatchObject([{ id: "cand_new", conflictWith: ["mem_old"] }]);
    expect(result.saved).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(await memoryStore.list("project-a", {})).toMatchObject([{ id: "mem_old", status: "active", content: saved }]);
  });

  it("queues ask_user candidates for architecture decisions", async () => {
    const { pipeline } = await createPipeline();

    const result = await pipeline.processStructured("project-a", [
      candidate({
        id: "cand_a1",
        type: "architecture_decision",
        content: "The API layer uses a thin controller pattern with no business logic.",
        confidence: "high"
      })
    ]);

    expect(result.pending).toHaveLength(1);
    expect(result.saved).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
  });

  it("returns empty redactions", async () => {
    const { pipeline } = await createPipeline();

    const result = await pipeline.processStructured("project-a", [
      candidate({ id: "cand_r1", content: "Keep files focused." })
    ]);

    expect(result.redactions).toEqual([]);
  });

  it("rejects candidates with redacted secret markers", async () => {
    const { pipeline } = await createPipeline();

    const result = await pipeline.processStructured("project-a", [
      candidate({
        id: "cand_sec1",
        content: "The API key is [REDACTED:openai_api_key] and should be rotated."
      })
    ]);

    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.sensitivity).toBe("secret");
    expect(result.saved).toHaveLength(0);
    expect(result.pending).toHaveLength(0);
  });

  it("propagates a memory_saved audit failure by default", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "openmembrane-test-"));
    tempDirs.push(baseDir);
    const memoryStore = new JsonMemoryStore(baseDir);
    const pendingCandidateStore = new JsonPendingCandidateStore(baseDir);
    const auditLogStore: AuditLogStore = {
      append: async (event) => {
        if (event.type === "memory_saved") throw new Error("simulated audit write failure");
      },
      list: async () => [],
      findProcessedSessionFingerprints: async () => [],
    };
    const pipeline = new MemoryPipeline({
      extractor: new MockMemoryExtractor(),
      memoryStore,
      pendingCandidateStore,
      auditLogStore,
    });

    await expect(pipeline.processStructured("project-a", [
      candidate({ id: "cand_audit_failure", content: "Use standalone components." }),
    ])).rejects.toThrow("simulated audit write failure");
  });
});
