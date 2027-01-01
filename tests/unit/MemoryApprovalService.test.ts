import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryApprovalService, OpenMembraneError } from "@openmembrane/core";
import type { AuditLogStore } from "@openmembrane/core";
import { JsonAuditLogStore, JsonMemoryStore, JsonPendingCandidateStore } from "@openmembrane/storage";
import { candidate, entry } from "./helpers";

const tempDirs: string[] = [];
const repositorySource = {
  kind: "import" as const,
  tool: "repository-bootstrap",
  repository: {
    filePath: "src/rules.ts", startLine: 1, endLine: 1, snapshotCommit: "a".repeat(40),
    observedAt: "2026-11-28T00:00:00.000Z", attribution: "line_history" as const,
    historyStatus: "available" as const, commits: [],
    pullRequestStatus: "not_requested" as const, pullRequests: [],
  },
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createService() {
  const dir = await mkdtemp(join(tmpdir(), "openmembrane-approval-test-"));
  tempDirs.push(dir);
  const memoryStore = new JsonMemoryStore(dir);
  const pendingCandidateStore = new JsonPendingCandidateStore(dir);
  const auditLogStore = new JsonAuditLogStore(dir);
  const service = new MemoryApprovalService({ memoryStore, pendingCandidateStore, auditLogStore });
  return { service, memoryStore, pendingCandidateStore, auditLogStore };
}

describe("MemoryApprovalService", () => {
  describe("approve", () => {
    it.each([false, true])("blocks repository conflicts, including conflicts detected after extraction (recorded: %s)", async recorded => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      await memoryStore.save(entry({ id: "mem_old", content: "Use React for the frontend UI framework." }));
      await pendingCandidateStore.save(candidate({
        id: "cand_bootstrap", content: "Use Angular for the frontend UI framework.",
        source: repositorySource, ...(recorded ? { conflictWith: ["mem_old"] } : {}),
      }));

      await expect(service.approve("project-a", "cand_bootstrap")).rejects.toMatchObject({ code: "REPOSITORY_CONFLICT" });
      await expect(memoryStore.findById("project-a", "mem_old")).resolves.toMatchObject({ status: "active" });
      await expect(pendingCandidateStore.findById("project-a", "cand_bootstrap")).resolves.toBeDefined();

      await memoryStore.supersede("project-a", "mem_old");
      await expect(service.approve("project-a", "cand_bootstrap")).resolves.toMatchObject({ status: "active" });
    });

    it("recomputes recorded conflicts when a repository proposal is edited", async () => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      await memoryStore.save(entry({ id: "mem_old", content: "Use React for the frontend UI framework." }));
      const saved = candidate({
        id: "cand_bootstrap", content: "Use Angular for the frontend UI framework.",
        source: { ...repositorySource, repository: { ...repositorySource.repository, runId: "run_1" } },
        conflictWith: ["mem_old"],
      });
      await pendingCandidateStore.save(saved);

      const edited = await service.updateRepositoryCandidate("project-a", {
        candidateId: "cand_bootstrap", runId: "run_1", expectedUpdatedAt: saved.updatedAt,
        content: "Orders allow at most ten items.",
      });

      expect(edited.conflictWith).toBeUndefined();
      await expect(service.approve("project-a", "cand_bootstrap")).resolves.toMatchObject({ content: "Orders allow at most ten items." });
      await expect(memoryStore.findById("project-a", "mem_old")).resolves.toMatchObject({ status: "active" });
    });

    it.each([true, false])("ignores recorded conflicts resolved by editing active memory (repository: %s)", async repository => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      await memoryStore.save(entry({ id: "mem_old", content: "Use React for the frontend UI framework." }));
      const pending = candidate({
        id: "cand_resolved", content: "Use Angular for the frontend UI framework.", conflictWith: ["mem_old"],
        ...(repository ? { source: repositorySource } : {}),
      });
      await pendingCandidateStore.save(pending);
      await memoryStore.save(entry({ id: "mem_old", content: "Use Angular for the frontend UI framework with signals." }));

      const replaced: string[][] = [];
      await expect(service.approve("project-a", "cand_resolved", { stage: async (_, replaces) => { replaced.push(replaces); } }))
        .resolves.toMatchObject({ status: "active" });
      expect(replaced).toEqual([[]]);
      await expect(memoryStore.findById("project-a", "mem_old")).resolves.toMatchObject({ status: "active" });
    });

    it("applies policy validation to edited repository proposal content", async () => {
      const { service, pendingCandidateStore } = await createService();
      const saved = candidate({
        id: "cand_bootstrap", content: "Orders allow at most ten items.",
        source: { ...repositorySource, repository: { ...repositorySource.repository, runId: "run_1" } },
      });
      await pendingCandidateStore.save(saved);

      await expect(service.updateRepositoryCandidate("project-a", {
        candidateId: "cand_bootstrap", runId: "run_1", expectedUpdatedAt: saved.updatedAt, content: "x".repeat(1001),
      })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      await expect(pendingCandidateStore.findById("project-a", "cand_bootstrap")).resolves.toMatchObject({ content: "Orders allow at most ten items." });
    });

    it.each([
      ["type", { type: "domain_knowledge" as const }],
      ["scope", { scope: "frontend" as const }],
    ])("relocates a JSON proposal when its %s is edited, leaving one queue entry that approves the edit", async (_field, edit) => {
      const { service, pendingCandidateStore } = await createService();
      const saved = candidate({
        id: "cand_bootstrap", content: "Orders allow at most ten items.", type: "architecture_decision", scope: "backend",
        source: { ...repositorySource, repository: { ...repositorySource.repository, runId: "run_1" } },
      });
      await pendingCandidateStore.save(saved);

      await service.updateRepositoryCandidate("project-a", {
        candidateId: "cand_bootstrap", runId: "run_1", expectedUpdatedAt: saved.updatedAt, ...edit,
      });

      const listed = await pendingCandidateStore.list("project-a");
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject(edit);
      await expect(service.approve("project-a", "cand_bootstrap")).resolves.toMatchObject(edit);
      await expect(pendingCandidateStore.list("project-a")).resolves.toEqual([]);
    });

    it.each([
      ["a security scope edit", { scope: "security" as const }],
      ["customer data content", { content: "Customer email addresses are retained for ninety days." }],
    ])("reclassifies an edited repository proposal as confidential after %s", async (_label, edit) => {
      const { service, pendingCandidateStore } = await createService();
      const saved = candidate({
        id: "cand_bootstrap", content: "Orders allow at most ten items.", sensitivity: "internal", scope: "backend",
        source: { ...repositorySource, repository: { ...repositorySource.repository, runId: "run_1" } },
      });
      await pendingCandidateStore.save(saved);

      await expect(service.updateRepositoryCandidate("project-a", {
        candidateId: "cand_bootstrap", runId: "run_1", expectedUpdatedAt: saved.updatedAt, ...edit,
      })).resolves.toMatchObject({ sensitivity: "confidential" });
    });

    it("throws CANDIDATE_NOT_FOUND when candidate does not exist", async () => {
      const { service } = await createService();
      await expect(service.approve("project-a", "cand_nonexistent")).rejects.toThrow(OpenMembraneError);
      try {
        await service.approve("project-a", "cand_nonexistent");
      } catch (error) {
        expect((error as OpenMembraneError).code).toBe("CANDIDATE_NOT_FOUND");
      }
    });

    it("throws SECRET_CANDIDATE when candidate has secret sensitivity", async () => {
      const { service, pendingCandidateStore } = await createService();
      await pendingCandidateStore.save(candidate({ id: "cand_1", sensitivity: "secret" }));
      await expect(service.approve("project-a", "cand_1")).rejects.toThrow(OpenMembraneError);
      try {
        await service.approve("project-a", "cand_1");
      } catch (error) {
        expect((error as OpenMembraneError).code).toBe("SECRET_CANDIDATE");
      }
    });

    it("throws SECRET_CANDIDATE when candidate content contains a secret", async () => {
      const { service, pendingCandidateStore } = await createService();
      await pendingCandidateStore.save(
        candidate({ id: "cand_1", content: "Key: AKIAIOSFODNN7EXAMPLE", sensitivity: "internal" })
      );
      await expect(service.approve("project-a", "cand_1")).rejects.toThrow(OpenMembraneError);
      try {
        await service.approve("project-a", "cand_1");
      } catch (error) {
        expect((error as OpenMembraneError).code).toBe("SECRET_CANDIDATE");
      }
    });

    it("returns existing memory when duplicate is detected on approve", async () => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      const existingMemory = entry({ id: "mem_existing", content: "Use standalone components." });
      await memoryStore.save(existingMemory);
      await pendingCandidateStore.save(
        candidate({ id: "cand_1", content: "Use standalone components." })
      );
      const result = await service.approve("project-a", "cand_1");
      expect(result.id).toBe("mem_existing");
      await expect(pendingCandidateStore.findById("project-a", "cand_1")).resolves.toBeUndefined();
    });

    it("saves memory and logs audit event on successful approve", async () => {
      const { service, memoryStore, pendingCandidateStore, auditLogStore } = await createService();
      await pendingCandidateStore.save(
        candidate({ id: "cand_1", content: "Angular uses OnPush detection." })
      );
      const result = await service.approve("project-a", "cand_1");
      expect(result.id).toMatch(/^mem_/);
      expect(result.status).toBe("active");
      const memories = await memoryStore.list("project-a");
      expect(memories).toHaveLength(1);
      await expect(pendingCandidateStore.findById("project-a", "cand_1")).resolves.toBeUndefined();
      const events = await auditLogStore.list("project-a");
      expect(events).toHaveLength(1);
      expect(events[0]!.type).toBe("memory_saved");
      expect(events[0]!.details?.approvedManually).toBe(true);
    });

    it("propagates a memory_saved audit failure by default", async () => {
      const dir = await mkdtemp(join(tmpdir(), "openmembrane-approval-test-"));
      tempDirs.push(dir);
      const memoryStore = new JsonMemoryStore(dir);
      const pendingCandidateStore = new JsonPendingCandidateStore(dir);
      const auditLogStore: AuditLogStore = {
        append: async (event) => {
          if (event.type === "memory_saved") throw new Error("simulated audit write failure");
        },
        list: async () => [],
        findProcessedSessionFingerprints: async () => [],
      };
      const service = new MemoryApprovalService({ memoryStore, pendingCandidateStore, auditLogStore });
      await pendingCandidateStore.save(candidate({ id: "cand_audit_failure", content: "Use standalone components." }));

      await expect(service.approve("project-a", "cand_audit_failure")).rejects.toThrow("simulated audit write failure");
    });

    it("finishes supersession when retrying an approval after its save audit fails", async () => {
      const { service, memoryStore, pendingCandidateStore, auditLogStore } = await createService();
      await memoryStore.save(entry({ id: "mem_old", content: "Use React for frontend." }));
      await pendingCandidateStore.save(candidate({
        id: "cand_retry", content: "Use Angular for frontend.", conflictWith: ["mem_old"],
        source: { kind: "session", tool: "opencode", sessionId: "ses_1" },
      }));
      vi.spyOn(auditLogStore, "append").mockRejectedValueOnce(new Error("Audit unavailable"));
      await expect(service.approve("project-a", "cand_retry")).rejects.toThrow("Audit unavailable");
      expect(await memoryStore.list("project-a")).toHaveLength(2);
      expect(await pendingCandidateStore.findById("project-a", "cand_retry")).toBeDefined();
      const replacement = await service.approve("project-a", "cand_retry");
      expect((await memoryStore.list("project-a")).map((memory) => memory.id)).toEqual([replacement.id]);
      expect(await pendingCandidateStore.findById("project-a", "cand_retry")).toBeUndefined();
      expect(await auditLogStore.list("project-a")).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "memory_saved", entityId: replacement.id }),
        expect.objectContaining({ type: "memory_superseded", entityId: "mem_old" }),
      ]));
    });

    it("retains retryable approval when superseding a conflict fails", async () => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      await memoryStore.save(entry({ id: "mem_old", content: "Use React for frontend." }));
      await pendingCandidateStore.save(candidate({
        id: "cand_retry", content: "Use Angular for frontend.", conflictWith: ["mem_old"],
      }));
      vi.spyOn(memoryStore, "supersede").mockRejectedValueOnce(new Error("Storage unavailable"));
      await expect(service.approve("project-a", "cand_retry")).rejects.toThrow("Storage unavailable");
      expect(await pendingCandidateStore.findById("project-a", "cand_retry")).toBeDefined();
      const replacement = await service.approve("project-a", "cand_retry");
      expect((await memoryStore.list("project-a")).map((memory) => memory.id)).toEqual([replacement.id]);
    });

    it("does not supersede the reused duplicate itself while completing approval conflicts", async () => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      await memoryStore.save(entry({ id: "mem_old", content: "Use React for frontend." }));
      await memoryStore.save(entry({ id: "mem_replacement", content: "Use Angular for frontend." }));
      await pendingCandidateStore.save(candidate({
        id: "cand_duplicate", content: "Use Angular for frontend.", conflictWith: ["mem_old", "mem_replacement"],
      }));
      const approved = await service.approve("project-a", "cand_duplicate");
      expect(approved.id).toBe("mem_replacement");
      expect((await memoryStore.list("project-a")).map((memory) => memory.id)).toEqual(["mem_replacement"]);
    });

    it("supersedes conflicting memories when candidate has conflictWith", async () => {
      const { service, memoryStore, pendingCandidateStore, auditLogStore } = await createService();
      const conflicting = entry({ id: "mem_old", content: "Use React for frontend." });
      await memoryStore.save(conflicting);
      await pendingCandidateStore.save(
        candidate({ id: "cand_1", content: "Use Angular for frontend.", conflictWith: ["mem_old"] })
      );

      const result = await service.approve("project-a", "cand_1");
      expect(result.id).toMatch(/^mem_/);

      const memories = await memoryStore.list("project-a");
      expect(memories).toHaveLength(1);
      expect(memories[0]!.id).toBe(result.id);

      const events = await auditLogStore.list("project-a");
      const supersededEvents = events.filter((e) => e.type === "memory_superseded");
      expect(supersededEvents).toHaveLength(1);
      expect(supersededEvents[0]!.entityId).toBe("mem_old");
      expect(supersededEvents[0]!.details?.supersededBy).toBe(result.id);
    });

    it("does not fail when conflicting memory is already superseded", async () => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      const conflicting = entry({ id: "mem_old", content: "Use React for frontend." });
      await memoryStore.save(conflicting);
      await memoryStore.supersede("project-a", "mem_old");
      await pendingCandidateStore.save(
        candidate({ id: "cand_1", content: "Use Angular for frontend.", conflictWith: ["mem_old"] })
      );

      const result = await service.approve("project-a", "cand_1");
      expect(result.id).toMatch(/^mem_/);
    });

    it("does not supersede anything when candidate has no conflictWith", async () => {
      const { service, memoryStore, pendingCandidateStore, auditLogStore } = await createService();
      await memoryStore.save(entry({ id: "mem_existing", content: "Unrelated memory." }));
      await pendingCandidateStore.save(
        candidate({ id: "cand_1", content: "Angular uses OnPush detection." })
      );

      await service.approve("project-a", "cand_1");

      const memories = await memoryStore.list("project-a");
      expect(memories).toHaveLength(2);

      const events = await auditLogStore.list("project-a");
      const supersededEvents = events.filter((e) => e.type === "memory_superseded");
      expect(supersededEvents).toHaveLength(0);
    });
  });

  describe("reject", () => {
    it("throws CANDIDATE_NOT_FOUND when candidate does not exist", async () => {
      const { service } = await createService();
      await expect(service.reject("project-a", "cand_nonexistent")).rejects.toThrow(OpenMembraneError);
      try {
        await service.reject("project-a", "cand_nonexistent");
      } catch (error) {
        expect((error as OpenMembraneError).code).toBe("CANDIDATE_NOT_FOUND");
      }
    });

    it("rejects with custom reason", async () => {
      const { service, pendingCandidateStore, auditLogStore } = await createService();
      await pendingCandidateStore.save(candidate({ id: "cand_1" }));
      await service.reject("project-a", "cand_1", "Not relevant to this project.");
      await expect(pendingCandidateStore.findById("project-a", "cand_1")).resolves.toBeUndefined();
      const events = await auditLogStore.list("project-a");
      expect(events).toHaveLength(1);
      expect(events[0]!.type).toBe("candidate_rejected");
      expect(events[0]!.details?.reason).toBe("Not relevant to this project.");
    });

    it("rejects with default reason when none provided", async () => {
      const { service, pendingCandidateStore, auditLogStore } = await createService();
      await pendingCandidateStore.save(candidate({ id: "cand_1" }));
      await service.reject("project-a", "cand_1");
      const events = await auditLogStore.list("project-a");
      expect(events[0]!.details?.reason).toBe("Rejected by user.");
    });

    it("records only a fingerprint for suppressing rejected session content", async () => {
      const { service, pendingCandidateStore, auditLogStore } = await createService();
      const pending = candidate({ id: "cand_replay", source: { kind: "session", tool: "opencode", sessionId: "ses_1" } });
      await pendingCandidateStore.save(pending);
      await service.reject("project-a", pending.id);
      const events = await auditLogStore.list("project-a");
      expect(events[0]?.details).toMatchObject({ rejectedByUser: true, sessionFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(JSON.stringify(events)).not.toContain(pending.content);
    });

    it("retains the pending candidate if persisting the rejection fails", async () => {
      const { memoryStore, pendingCandidateStore } = await createService();
      await pendingCandidateStore.save(candidate({ id: "cand_retry" }));
      const service = new MemoryApprovalService({
        memoryStore, pendingCandidateStore,
        auditLogStore: {
          append: async () => { throw new Error("Audit unavailable"); },
          list: async () => [],
          findProcessedSessionFingerprints: async () => [],
        },
      });
      await expect(service.reject("project-a", "cand_retry")).rejects.toThrow("Audit unavailable");
      await expect(pendingCandidateStore.findById("project-a", "cand_retry")).resolves.toBeDefined();
    });
  });

  describe("approveAll", () => {
    it("skips conflicting repository proposals without superseding active memory", async () => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      await memoryStore.save(entry({ id: "mem_old", content: "Use React for the frontend UI framework." }));
      await pendingCandidateStore.save(candidate({
        id: "cand_bootstrap", content: "Use Angular for the frontend UI framework.",
        source: repositorySource, conflictWith: ["mem_old"],
      }));
      await pendingCandidateStore.save(candidate({ id: "cand_other", content: "Use Vitest for integration tests.", scope: "testing" }));

      const result = await service.approveAll("project-a");
      expect(result.approved).toHaveLength(1);
      expect(result.skipped).toEqual([{ candidateId: "cand_bootstrap", reason: expect.stringContaining("conflicts") }]);
      await expect(memoryStore.findById("project-a", "mem_old")).resolves.toMatchObject({ status: "active" });
      await expect(pendingCandidateStore.findById("project-a", "cand_bootstrap")).resolves.toBeDefined();
    });

    it("approves multiple pending candidates", async () => {
      const { service, memoryStore, pendingCandidateStore } = await createService();
      await pendingCandidateStore.save(candidate({ id: "cand_1", content: "Rule one" }));
      await pendingCandidateStore.save(candidate({ id: "cand_2", content: "Rule two" }));

      const result = await service.approveAll("project-a");

      expect(result.projectId).toBe("project-a");
      expect(result.approved).toHaveLength(2);
      expect(result.skipped).toHaveLength(0);

      const memories = await memoryStore.list("project-a");
      expect(memories).toHaveLength(2);
    });

    it("skips secret candidates and approves non-secret ones", async () => {
      const { service, pendingCandidateStore } = await createService();
      await pendingCandidateStore.save(candidate({ id: "cand_normal", content: "Safe rule" }));
      await pendingCandidateStore.save(candidate({ id: "cand_secret", content: "Secret stuff", sensitivity: "secret" }));

      const result = await service.approveAll("project-a");

      expect(result.approved).toHaveLength(1);
      expect(result.approved[0]!.content).toBe("Safe rule");
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]!.candidateId).toBe("cand_secret");
      expect(result.skipped[0]!.reason).toContain("secret");
    });

    it("returns empty arrays when no pending candidates", async () => {
      const { service } = await createService();

      const result = await service.approveAll("project-a");

      expect(result.projectId).toBe("project-a");
      expect(result.approved).toHaveLength(0);
      expect(result.skipped).toHaveLength(0);
    });
  });

  describe("rejectAll", () => {
    it("rejects all pending candidates", async () => {
      const { service, pendingCandidateStore } = await createService();
      await pendingCandidateStore.save(candidate({ id: "cand_1" }));
      await pendingCandidateStore.save(candidate({ id: "cand_2" }));

      const result = await service.rejectAll("project-a");

      expect(result.projectId).toBe("project-a");
      expect(result.rejectedCount).toBe(2);

      const remaining = await pendingCandidateStore.list("project-a");
      expect(remaining).toHaveLength(0);
    });

    it("passes reason to audit log", async () => {
      const { service, pendingCandidateStore, auditLogStore } = await createService();
      await pendingCandidateStore.save(candidate({ id: "cand_1" }));

      await service.rejectAll("project-a", "Bulk cleanup");

      const events = await auditLogStore.list("project-a");
      const rejection = events.find((e) => e.type === "candidate_rejected");
      expect(rejection).toBeDefined();
      expect(rejection!.details).toHaveProperty("reason", "Bulk cleanup");
    });

    it("returns rejectedCount 0 when no pending candidates", async () => {
      const { service } = await createService();

      const result = await service.rejectAll("project-a");

      expect(result.projectId).toBe("project-a");
      expect(result.rejectedCount).toBe(0);
    });
  });
});
