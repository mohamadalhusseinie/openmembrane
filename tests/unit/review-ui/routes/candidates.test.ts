import { describe, it, expect, vi } from "vitest";
import { createCandidateRoutes } from "../../../../apps/review-ui/src/routes/candidates";
import type { IncomingMessage, ServerResponse } from "node:http";
import { entry } from "../../helpers";

function mockContext(params: Record<string, string> = {}, query = new URLSearchParams(), body: unknown = undefined) {
  return {
    params,
    query,
    body,
    req: {} as IncomingMessage,
    res: {} as ServerResponse,
  };
}

describe("candidate routes", () => {
  const mockProject = {
    listMemoryCandidates: vi.fn().mockResolvedValue([
      { id: "cand_1", projectId: "test", type: "coding_rule", content: "Test rule", scope: "global", confidence: "high", sensitivity: "internal", source: { kind: "session" }, reason: "detected", recommendedAction: "ask_user", tags: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
    ]),
    approveMemoryCandidate: vi.fn().mockResolvedValue({ id: "mem_1", status: "active" }),
    updateMemoryCandidate: vi.fn().mockResolvedValue({ id: "cand_1", content: "Updated" }),
    rejectMemoryCandidate: vi.fn().mockResolvedValue(undefined),
    approveAllCandidates: vi.fn().mockResolvedValue({ approved: [{ id: "mem_1" }], skipped: [] }),
    listMemoryConflicts: vi.fn().mockResolvedValue([]),
    resolveMemoryConflict: vi.fn().mockResolvedValue({ resolution: "keep_existing" }),
    rejectAllCandidates: vi.fn().mockResolvedValue({ rejectedCount: 1 }),
  };

  const routes = createCandidateRoutes(mockProject);

  it("listCandidates returns pending candidates", async () => {
    const result = await routes.listCandidates(mockContext());
    expect(result.status).toBe(200);
    expect(Array.isArray(result.body)).toBe(true);
    expect((result.body as unknown[]).length).toBe(1);
    expect(mockProject.listMemoryCandidates).toHaveBeenCalledWith({ limit: null });
  });

  it("approveCandidate calls approval service", async () => {
    const result = await routes.approveCandidate(mockContext({ id: "cand_1" }));
    expect(result.status).toBe(200);
    expect((result.body as { ok: boolean }).ok).toBe(true);
    expect(mockProject.approveMemoryCandidate).toHaveBeenCalledWith({ candidateId: "cand_1" });
  });

  it("approveCandidate propagates errors to the safe server envelope", async () => {
    mockProject.approveMemoryCandidate.mockRejectedValueOnce(new Error("Secret candidate"));
    await expect(routes.approveCandidate(mockContext({ id: "cand_secret" }))).rejects.toThrow("Secret candidate");
  });

  it("rejectCandidate calls approval service with reason", async () => {
    const result = await routes.rejectCandidate(mockContext({ id: "cand_1" }, new URLSearchParams(), { reason: "Not relevant" }));
    expect(result.status).toBe(200);
    expect(mockProject.rejectMemoryCandidate).toHaveBeenCalledWith({ candidateId: "cand_1", reason: "Not relevant" });
  });

  it("updateCandidate forwards a proposal edit with the route id and rejects empty edits", async () => {
    const body = { runId: "run_1", expectedUpdatedAt: "2026-01-01T00:00:00Z", content: "Updated" };
    const result = await routes.updateCandidate(mockContext({ id: "cand_1" }, new URLSearchParams(), body));
    expect(result.status).toBe(200);
    expect(mockProject.updateMemoryCandidate).toHaveBeenCalledWith({ ...body, candidateId: "cand_1" });
    await expect(routes.updateCandidate(mockContext({ id: "cand_1" }, new URLSearchParams(),
      { runId: "run_1", expectedUpdatedAt: "2026-01-01T00:00:00Z" }))).rejects.toThrow("at least one proposal field");
  });

  it("lists conflicts for one scan and sends a decision for the candidate in the route", async () => {
    await routes.listConflicts(mockContext({}, new URLSearchParams("runId=run_1")));
    expect(mockProject.listMemoryConflicts).toHaveBeenCalledWith({ limit: null, runId: "run_1" });
    const body = { conflictToken: "a".repeat(64), resolution: "keep_existing" };
    await routes.resolveConflict(mockContext({ id: "cand_1" }, new URLSearchParams(), { ...body, candidateId: "cand_other" }));
    expect(mockProject.resolveMemoryConflict).toHaveBeenCalledWith({ ...body, candidateId: "cand_1" });
    await expect(routes.resolveConflict(mockContext({ id: "cand_1" }, new URLSearchParams(), { ...body, resolution: "merge" })))
      .rejects.toThrow();
  });

  it("approveAll returns count of approved", async () => {
    const result = await routes.approveAll(mockContext());
    expect(result.status).toBe(200);
    expect((result.body as { approved: number }).approved).toBe(1);
    expect(mockProject.approveAllCandidates).toHaveBeenCalledWith({});
  });

  it("preserves every bulk publication outcome and excludes terminal rejections from the count", async () => {
    const outcomes = [
      entry({ id: "local" }),
      { ...entry({ id: "published" }), kind: "published", proposal: { state: "proposed" } },
      { ...entry({ id: "retry" }), kind: "retry_scheduled", nextAttemptAt: "2030-01-01T12:00:00Z" },
      { ...entry({ id: "deferred" }), kind: "retry_deferred", nextAttemptAt: "2030-01-02T12:00:00Z" },
      { ...entry({ id: "failed" }), kind: "rejected", message: "Cannot publish safely." },
    ];
    const skipped = [{ candidateId: "secret", reason: "Secret candidates cannot be approved." }];
    mockProject.approveAllCandidates.mockResolvedValueOnce({ approved: outcomes, skipped });
    const result = await routes.approveAll(mockContext());
    expect(result).toEqual({ status: 200, body: { approved: 4, outcomes, skipped } });
  });

  it("returns zero approved when all publications are terminally rejected", async () => {
    const outcomes = [{ ...entry(), kind: "rejected", message: "Not configured." }];
    mockProject.approveAllCandidates.mockResolvedValueOnce({ approved: outcomes, skipped: [] });
    expect(await routes.approveAll(mockContext())).toEqual({
      status: 200, body: { approved: 0, outcomes, skipped: [] },
    });
  });

  it("rejectAll returns count of rejected", async () => {
    const result = await routes.rejectAll(mockContext({}, new URLSearchParams(), { reason: "Cleanup" }));
    expect(result.status).toBe(200);
    expect((result.body as { rejected: number }).rejected).toBe(1);
    expect(mockProject.rejectAllCandidates).toHaveBeenCalledWith({ reason: "Cleanup" });
  });
});
