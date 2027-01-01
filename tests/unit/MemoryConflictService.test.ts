import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryApprovalService, MemoryConflictService, MemoryUpdateService } from "@openmembrane/core";
import { JsonAuditLogStore, JsonMemoryStore, JsonPendingCandidateStore } from "@openmembrane/storage";
import { candidate, entry } from "./helpers";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const react = "Use React for the frontend UI framework.";
const angular = "Use Angular for the frontend UI framework.";
const merged = "New frontend screens follow the shared component guide.";

async function setUp(proposal: Parameters<typeof candidate>[0] = {}) {
  const dir = await mkdtemp(join(tmpdir(), "openmembrane-conflict-test-"));
  tempDirs.push(dir);
  const memoryStore = new JsonMemoryStore(dir);
  const pendingCandidateStore = new JsonPendingCandidateStore(dir);
  const auditLogStore = new JsonAuditLogStore(dir);
  const stores = { memoryStore, pendingCandidateStore, auditLogStore };
  const approvalService = new MemoryApprovalService(stores);
  const conflicts = new MemoryConflictService({ ...stores, approvalService });
  await memoryStore.save(entry({ id: "mem_old", content: react }));
  await pendingCandidateStore.save(candidate({ id: "cand_new", content: angular, ...proposal }));
  const token = async () => (await conflicts.list("project-a"))[0]!.conflictToken;
  const status = async () => Object.fromEntries(
    (await memoryStore.list("project-a", { includeSuperseded: true })).map((memory) => [memory.content, memory.status]));
  const events = async () => (await auditLogStore.list("project-a")).map((event) => event.type);
  return { ...stores, approvalService, conflicts, token, status, events, updates: new MemoryUpdateService(stores) };
}

describe("MemoryConflictService", () => {
  it("lists both sides of a contradiction and leaves out candidates without one", async () => {
    const { conflicts, pendingCandidateStore } = await setUp();
    await pendingCandidateStore.save(candidate({ id: "cand_plain", content: "Keep files focused." }));
    expect(await conflicts.list("project-a")).toMatchObject([{
      candidate: { id: "cand_new", content: angular }, conflicts: [{ memory: { id: "mem_old", content: react } }],
    }]);
  });

  it("keeps the existing memory and rejects the candidate", async () => {
    const { conflicts, pendingCandidateStore, token, status, auditLogStore } = await setUp();
    await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "keep_existing" }))
      .resolves.toBeUndefined();
    expect(await status()).toEqual({ [react]: "active" });
    expect(await pendingCandidateStore.list("project-a")).toEqual([]);
    expect(await auditLogStore.list("project-a")).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "candidate_rejected", entityId: "cand_new" }),
      expect.objectContaining({ type: "conflict_resolved", details: expect.objectContaining({ resolution: "keep_existing" }) }),
    ]));
  });

  it("can be repeated when the decision cannot be recorded", async () => {
    for (const resolution of ["keep_existing", "replace_existing"] as const) {
      const { conflicts, pendingCandidateStore, memoryStore, auditLogStore, token } = await setUp();
      const append = auditLogStore.append.bind(auditLogStore);
      const spy = vi.spyOn(auditLogStore, "append").mockImplementation(async (event) => {
        if (event.type === "conflict_resolved") throw new Error("Disk full.");
        return append(event);
      });
      await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution })).rejects.toThrow("Disk full.");
      expect(await pendingCandidateStore.list("project-a")).toHaveLength(1);
      await expect(memoryStore.findById("project-a", "mem_old")).resolves.toMatchObject({ status: "active" });
      spy.mockRestore();
      await conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution });
      expect(await pendingCandidateStore.list("project-a")).toEqual([]);
    }
  });

  it.each([
    ["a less sensitive one", { content: merged, sensitivity: "internal" as const }],
    ["a merely similar one", { content: "New frontend screens follow the shared component guide always.", sensitivity: "confidential" as const }],
  ])("does not let another memory take over from a merge: %s", async (_name, other) => {
    const { conflicts, memoryStore, token } = await setUp({ sensitivity: "confidential" });
    await memoryStore.save(entry({ id: "mem_other", ...other }));
    const memory = await conflicts.resolve("project-a", {
      candidateId: "cand_new", conflictToken: await token(), resolution: "merge", content: merged,
    });
    expect(memory).toMatchObject({ content: merged, sensitivity: "confidential" });
    expect(memory!.id).not.toBe("mem_other");
  });

  it("does not write a secret in the reason to the audit log", async () => {
    const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    for (const reason of [
      `Leaked ${secret} here`, `Leaked ${secret.toUpperCase()} here`, `Leaked [REDACTED:${secret.toUpperCase()}] here`,
    ]) {
      const { conflicts, token, auditLogStore } = await setUp();
      await conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "keep_existing", reason });
      const log = JSON.stringify(await auditLogStore.list("project-a"));
      expect(log.toLowerCase()).not.toContain(secret.toLowerCase());
      expect(log).toContain("[REDACTED");
    }
  });

  it("replaces the existing memory, which stays in the history", async () => {
    const { conflicts, memoryStore, pendingCandidateStore, token, status, auditLogStore } = await setUp();
    const memory = await conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "replace_existing" });
    expect(await status()).toEqual({ [react]: "superseded", [angular]: "active" });
    expect(await memoryStore.list("project-a")).toMatchObject([{ id: memory!.id }]);
    expect(await pendingCandidateStore.list("project-a")).toEqual([]);
    expect(await auditLogStore.list("project-a")).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "memory_saved", entityId: memory!.id }),
      expect.objectContaining({ type: "memory_superseded", entityId: "mem_old", details: expect.objectContaining({ supersededBy: memory!.id }) }),
      expect.objectContaining({ type: "conflict_resolved" }),
    ]));
  });

  it("keeps both memories", async () => {
    const { conflicts, token, status } = await setUp();
    await conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "keep_both" });
    expect(await status()).toEqual({ [react]: "active", [angular]: "active" });
  });

  it("keeps a confidential proposal on its own although a less sensitive memory says the same", async () => {
    const { conflicts, memoryStore, token } = await setUp({ sensitivity: "confidential" });
    await memoryStore.save(entry({ id: "mem_internal", content: angular }));
    const saved = await conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "keep_both" });
    expect(saved).toMatchObject({ content: angular, sensitivity: "confidential" });
    expect(saved?.id).not.toBe("mem_internal");
  });

  it("saves the merged text in place of both sides with the strictest sensitivity", async () => {
    const { conflicts, memoryStore, token, status } = await setUp();
    await memoryStore.save(entry({ id: "mem_old", content: react, sensitivity: "confidential" }));
    const memory = await conflicts.resolve("project-a", {
      candidateId: "cand_new", conflictToken: await token(), resolution: "merge", content: merged,
    });
    expect(memory).toMatchObject({ content: merged, sensitivity: "confidential" });
    expect(await status()).toEqual({ [react]: "superseded", [merged]: "active" });
  });

  it.each([
    ["repeats a secret", "The deploy token is ghp_abcdefghijklmnopqrstuvwxyz0123456789.", "SECRET_CANDIDATE"],
    ["violates the policy", "x".repeat(1001), "VALIDATION_ERROR"],
    ["contradicts another memory", "Use yarn to install packages.", "MEMORY_CONFLICT"],
  ])("changes nothing when the merged text %s", async (_case, content, code) => {
    const { conflicts, memoryStore, pendingCandidateStore, token, status, events } = await setUp();
    const other = "Use pnpm to install packages.";
    await memoryStore.save(entry({ id: "mem_other", content: other }));
    await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "merge", content }))
      .rejects.toMatchObject({ code });
    expect(await status()).toEqual({ [react]: "active", [other]: "active" });
    expect(await pendingCandidateStore.findById("project-a", "cand_new")).toMatchObject({ content: angular });
    expect(await events()).toEqual([]);
  });

  it("refuses a decision made on an outdated view and one without a contradiction", async () => {
    const { conflicts, memoryStore, token, status } = await setUp();
    const conflictToken = await token();
    await memoryStore.save(entry({ id: "mem_old", content: "Use Vue for the frontend UI framework.", updatedAt: "2026-06-01T00:00:00.000Z" }));
    const decide = (value: string) => conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: value, resolution: "replace_existing" });
    await expect(decide(conflictToken)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await status()).toEqual({ "Use Vue for the frontend UI framework.": "active" });
    const current = await token();
    await memoryStore.supersede("project-a", "mem_old");
    await expect(decide(current)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("requires merged content exactly when merging", async () => {
    const { conflicts, token } = await setUp();
    const conflictToken = await token();
    for (const input of [{ resolution: "merge" }, { resolution: "keep_both", content: merged }] as const) {
      await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken, ...input }))
        .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });

  it("never saves a secret candidate but lets it be rejected", async () => {
    const { conflicts, token, status } = await setUp({ sensitivity: "secret" });
    for (const resolution of ["replace_existing", "keep_both"] as const) {
      await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution }))
        .rejects.toMatchObject({ code: "SECRET_CANDIDATE" });
    }
    await conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "keep_existing" });
    expect(await status()).toEqual({ [react]: "active" });
  });

  it("reuses an identical memory instead of saving it twice or retiring it", async () => {
    const { conflicts, memoryStore, token } = await setUp();
    await memoryStore.save(entry({ id: "mem_same", content: angular }));
    const memory = await conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "replace_existing" });
    expect(memory!.id).toBe("mem_same");
    expect((await memoryStore.list("project-a")).map(({ id }) => id)).toEqual(["mem_same"]);
  });

  it.each(["audit", "supersede"] as const)("can be repeated after a failed %s write", async (failing) => {
    const { conflicts, memoryStore, auditLogStore, pendingCandidateStore, token, status } = await setUp();
    if (failing === "audit") vi.spyOn(auditLogStore, "append").mockRejectedValueOnce(new Error("Unavailable"));
    else vi.spyOn(memoryStore, "supersede").mockRejectedValueOnce(new Error("Unavailable"));
    const decide = async () => conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "replace_existing" });
    await expect(decide()).rejects.toThrow("Unavailable");
    expect(await pendingCandidateStore.list("project-a")).toHaveLength(1);
    await decide();
    expect(await status()).toEqual({ [react]: "superseded", [angular]: "active" });
    expect(await pendingCandidateStore.list("project-a")).toEqual([]);
  });

  it("writes the retirement to the history even if only the event fails", async () => {
    const { conflicts, auditLogStore, token, status } = await setUp();
    const append = auditLogStore.append.bind(auditLogStore);
    let fail = true;
    vi.spyOn(auditLogStore, "append").mockImplementation(async (event) => {
      if (event.type === "memory_superseded" && fail) throw new Error("Unavailable");
      await append(event);
    });
    const decide = async () => conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "replace_existing" });
    await expect(decide()).rejects.toThrow("Unavailable");
    fail = false;
    // The text is already saved, so the opposite decision would leave both memories active.
    await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "keep_existing" }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await decide();
    expect(await status()).toEqual({ [react]: "superseded", [angular]: "active" });
    expect((await auditLogStore.list("project-a")).filter(({ type, entityId }) => type === "memory_superseded" && entityId === "mem_old"))
      .toHaveLength(1);
  });

  it("keeps the strictest sensitivity when an interrupted merge is repeated", async () => {
    const { conflicts, memoryStore, token } = await setUp();
    await memoryStore.save(entry({ id: "mem_old", content: react, sensitivity: "confidential" }));
    await memoryStore.save(entry({ id: "mem_vue", content: "Use Vue for the frontend UI framework.", sensitivity: "internal" }));
    const supersede = memoryStore.supersede.bind(memoryStore);
    vi.spyOn(memoryStore, "supersede").mockImplementation(async (projectId, id, by) => {
      if (id === "mem_vue") throw new Error("Unavailable");
      return supersede(projectId, id, by);
    });
    const decide = async () => conflicts.resolve("project-a", {
      candidateId: "cand_new", conflictToken: await token(), resolution: "merge", content: merged,
    });
    await expect(decide()).rejects.toThrow("Unavailable");
    expect(await memoryStore.findById("project-a", "mem_old")).toMatchObject({ status: "superseded" });
    vi.mocked(memoryStore.supersede).mockRestore();
    expect(await decide()).toMatchObject({ content: merged, sensitivity: "confidential" });
  });

  async function interruptedMerge(text: string, fails: "remove" | "supersede", other = {}) {
    const context = await setUp();
    await context.memoryStore.save(entry({ id: "mem_old", content: react, ...other }));
    await context.memoryStore.save(entry({ id: "mem_vue", content: "Use Vue for the frontend UI framework." }));
    const supersede = context.memoryStore.supersede.bind(context.memoryStore);
    const spy = fails === "remove"
      ? vi.spyOn(context.pendingCandidateStore, "remove").mockRejectedValueOnce(new Error("Unavailable"))
      : vi.spyOn(context.memoryStore, "supersede").mockImplementation(async (projectId, id, by) => {
        if (id === "mem_vue") throw new Error("Unavailable");
        return supersede(projectId, id, by);
      });
    const merge = async (content: string) => context.conflicts.resolve("project-a", {
      candidateId: "cand_new", conflictToken: await context.token(), resolution: "merge", content,
    });
    await expect(merge(text)).rejects.toThrow("Unavailable");
    spy.mockRestore();
    return { ...context, merge };
  }

  it("does not bring the original text back when only the merged candidate could not be removed", async () => {
    const { approvalService, pendingCandidateStore, memoryStore } = await interruptedMerge(merged, "remove");
    await expect(approvalService.approveAll("project-a")).resolves.toMatchObject({ approved: [{ content: merged }], skipped: [] });
    expect(await memoryStore.list("project-a")).toMatchObject([{ content: merged }]);
    expect(await pendingCandidateStore.list("project-a")).toEqual([]);
  });

  it("keeps an interrupted merge listed until every replaced memory is retired", async () => {
    const { approvalService, conflicts, token, memoryStore } = await interruptedMerge(merged, "supersede");
    await expect(approvalService.approve("project-a", "cand_new")).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
    await conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "replace_existing" });
    expect(await memoryStore.list("project-a")).toMatchObject([{ content: merged }]);
  });

  it("retires the first merged version when the repeated merge says what another memory says", async () => {
    const { merge, memoryStore } = await interruptedMerge(merged, "supersede", { sensitivity: "confidential" });
    await memoryStore.save(entry({ id: "mem_same", content: "Follow the shared component guide.", sensitivity: "confidential" }));
    await expect(merge("Follow the shared component guide.")).resolves.toMatchObject({ id: "mem_same" });
    expect((await memoryStore.list("project-a")).map(({ id }) => id)).toEqual(["mem_same"]);
  });

  it("never overwrites or retires an edit of the memory that an interrupted merge saved", async () => {
    const edited = "New screens follow the accessibility checklist.";
    const { merge, memoryStore, updates, approvalService, pendingCandidateStore } = await interruptedMerge(merged, "supersede");
    await memoryStore.save(entry({ id: "mem_same", content: "Follow the shared component guide." }));
    await updates.update("project-a", "mem_new", { content: edited });
    const refusal = { code: "MEMORY_CONFLICT", safeMessage: expect.stringContaining("edited or superseded since") };
    await expect(merge("Follow the shared component guide.")).rejects.toMatchObject(refusal);
    await expect(merge(merged)).rejects.toMatchObject(refusal);
    await expect(memoryStore.findById("project-a", "mem_new")).resolves.toMatchObject({ status: "active", content: edited });
    await approvalService.reject("project-a", "cand_new");
    expect(await pendingCandidateStore.list("project-a")).toEqual([]);
  });

  it("keeps an edit of the memory that an interrupted merge saved even if only its audit event failed", async () => {
    const edited = "New screens follow the accessibility checklist.";
    const { merge, memoryStore, updates, auditLogStore } = await interruptedMerge(merged, "supersede");
    // Later than the approval, which the same millisecond would hide.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1_000 });
    try {
      vi.spyOn(auditLogStore, "append").mockRejectedValueOnce(new Error("Unavailable"));
      await expect(updates.update("project-a", "mem_new", { content: edited })).rejects.toThrow("Unavailable");
      await expect(merge(merged)).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
      expect(await memoryStore.list("project-a")).toContainEqual(expect.objectContaining({ id: "mem_new", content: edited }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not bring back the memory that an interrupted merge saved after it was superseded", async () => {
    const { merge, memoryStore, approvalService } = await interruptedMerge(merged, "supersede");
    await memoryStore.supersede("project-a", "mem_new");
    await expect(merge(merged)).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
    await expect(memoryStore.findById("project-a", "mem_new")).resolves.toMatchObject({ status: "superseded" });
    await approvalService.reject("project-a", "cand_new");
  });

  it("keeps the unfinished replacements of an interrupted merge when the candidate is edited", async () => {
    const { approvalService, pendingCandidateStore } = await interruptedMerge(merged, "supersede");
    const pending = await approvalService.pendingCandidate("project-a", "cand_new");
    await pendingCandidateStore.save(await approvalService.revise(pending, { scope: "testing" }));
    await expect(approvalService.approve("project-a", "cand_new")).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
  });

  it("remembers the sensitivity of a memory retired before a reused merge was interrupted", async () => {
    const context = await setUp();
    const { memoryStore, conflicts, token } = context;
    await memoryStore.save(entry({ id: "mem_old", content: react, sensitivity: "confidential" }));
    await memoryStore.save(entry({ id: "mem_same", content: merged, sensitivity: "confidential" }));
    await memoryStore.save(entry({ id: "mem_vue", content: "Use Vue for the frontend UI framework." }));
    const supersede = memoryStore.supersede.bind(memoryStore);
    const spy = vi.spyOn(memoryStore, "supersede").mockImplementation(async (projectId, id, by) => {
      if (id === "mem_vue") throw new Error("Unavailable");
      return supersede(projectId, id, by);
    });
    const merge = async (content: string) => conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "merge", content });
    await expect(merge(merged)).rejects.toThrow("Unavailable");
    spy.mockRestore();
    await expect(merge("New screens follow the accessibility checklist.")).resolves.toMatchObject({ sensitivity: "confidential" });
  });

  it("refuses a decision after only the metadata of a side changed", async () => {
    const { conflicts, memoryStore, pendingCandidateStore, token } = await setUp();
    const conflictToken = await token();
    const shown = (await memoryStore.findById("project-a", "mem_old"))!;
    for (const change of [{ sensitivity: "confidential" }, { tags: ["ui"] as string[] }, { reason: "Agreed by the team." }, { confidence: "low" }] as const) {
      await memoryStore.save({ ...shown, ...change });
      await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken, resolution: "replace_existing" }))
        .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    await memoryStore.save(shown);
    const proposal = (await pendingCandidateStore.findById("project-a", "cand_new"))!;
    await pendingCandidateStore.save({ ...proposal, tags: ["ui"] });
    await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken, resolution: "replace_existing" }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("does not record a decision that cannot take effect", async () => {
    for (const decision of [{ resolution: "keep_existing" }, { resolution: "merge", content: merged }] as const) {
      const { conflicts, events, token, pendingCandidateStore } = await setUp();
      await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), ...decision },
        { beforeChange: () => Promise.reject(new Error("Already published")) })).rejects.toThrow("Already published");
      expect(await events()).toEqual([]);
      expect(await pendingCandidateStore.list("project-a")).toMatchObject([{ content: angular }]);
    }
  });

  it("does not treat a kept memory as one that is still to be replaced", async () => {
    const { conflicts, approvalService, pendingCandidateStore, token } = await setUp();
    vi.spyOn(pendingCandidateStore, "remove").mockRejectedValueOnce(new Error("Unavailable"));
    await expect(conflicts.resolve("project-a", { candidateId: "cand_new", conflictToken: await token(), resolution: "keep_existing" }))
      .rejects.toThrow("Unavailable");
    const pending = await approvalService.pendingCandidate("project-a", "cand_new");
    await pendingCandidateStore.save({ ...pending, content: merged, conflictWith: ["mem_old"] });
    await expect(approvalService.approve("project-a", "cand_new")).resolves.toMatchObject({ content: merged });
  });
});

describe("contradictions through an edit of a saved memory", () => {
  async function setUpEdit() {
    const context = await setUp();
    await context.memoryStore.save(entry({ id: "mem_edit", content: "Keep files focused." }));
    return context;
  }

  it("refuses the edit without a decision and describes both sides in the preview", async () => {
    const { updates, status, events } = await setUpEdit();
    await expect(updates.update("project-a", "mem_edit", { content: angular })).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
    expect(await status()).toEqual({ [react]: "active", "Keep files focused.": "active" });
    expect(await events()).toEqual([]);
    expect(await updates.preview("project-a", "mem_edit", { content: angular })).toMatchObject({
      conflicts: [{ memory: { id: "mem_old" } }], conflictToken: expect.any(String),
    });
  });

  it.each([
    ["replace_existing", "superseded"],
    ["keep_both", "active"],
  ] as const)("applies the edit with %s", async (resolution, expected) => {
    const { updates, status, events } = await setUpEdit();
    const { conflictToken } = await updates.preview("project-a", "mem_edit", { content: angular });
    await updates.update("project-a", "mem_edit", { content: angular }, { resolution, conflictToken: conflictToken! });
    expect(await status()).toEqual({ [react]: expected, [angular]: "active" });
    expect(await events()).toContain("conflict_resolved");
    // The accepted coexistence does not block unrelated edits.
    await expect(updates.update("project-a", "mem_edit", { tags: ["ui"] })).resolves.toMatchObject({ tags: ["ui"] });
  });

  it("asks again when the edit contradicts the same memory in another way", async () => {
    const { updates, memoryStore } = await setUp();
    await memoryStore.save(entry({ id: "mem_old", content: angular }));
    await memoryStore.save(entry({ id: "mem_edit", content: react }));
    await expect(updates.update("project-a", "mem_edit", { content: "Do not use Angular for the frontend UI framework." }))
      .rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
  });

  it("asks again when the edit changes the text of an accepted contradiction", async () => {
    const { updates, memoryStore } = await setUp();
    await memoryStore.save(entry({ id: "mem_old", content: "Use Node 22 for the backend." }));
    await memoryStore.save(entry({ id: "mem_edit", content: "Use Node 20 for the backend with NODE_ENV=Production." }));
    await expect(updates.update("project-a", "mem_edit", { tags: ["node"] })).resolves.toMatchObject({ tags: ["node"] });
    for (const content of ["Use Node 24 for the backend.", "Use Node 20 for the backend with NODE_ENV=production."]) {
      await expect(updates.update("project-a", "mem_edit", { content })).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
    }
  });

  it("can be repeated after the replaced memory could not be retired", async () => {
    const { updates, memoryStore, status } = await setUpEdit();
    const edit = { content: angular };
    const decide = async () => {
      const { conflictToken } = await updates.preview("project-a", "mem_edit", edit);
      return updates.update("project-a", "mem_edit", edit, { resolution: "replace_existing", conflictToken: conflictToken! });
    };
    vi.spyOn(memoryStore, "supersede").mockRejectedValueOnce(new Error("Unavailable"));
    await expect(decide()).rejects.toThrow("Unavailable");
    expect(await status()).toEqual({ [react]: "active", [angular]: "active" });
    await expect(updates.update("project-a", "mem_edit", edit)).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
    await decide();
    expect(await status()).toEqual({ [react]: "superseded", [angular]: "active" });
  });

  it("accepts a decision only for the edit that was previewed", async () => {
    const { updates, status } = await setUpEdit();
    const { conflictToken } = await updates.preview("project-a", "mem_edit", { content: angular });
    await expect(updates.update("project-a", "mem_edit", { content: "Use Vue for the frontend UI framework." },
      { resolution: "replace_existing", conflictToken: conflictToken! })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await status()).toMatchObject({ [react]: "active" });
  });

  it("refuses a decision when the team changed the edited memory meanwhile", async () => {
    const { updates, memoryStore } = await setUpEdit();
    const { conflictToken, existing } = await updates.preview("project-a", "mem_edit", { content: angular });
    await memoryStore.save({ ...existing, content: "Keep files small and focused." });
    await expect(updates.update("project-a", "mem_edit", { content: angular }, { resolution: "keep_both", conflictToken: conflictToken! }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
