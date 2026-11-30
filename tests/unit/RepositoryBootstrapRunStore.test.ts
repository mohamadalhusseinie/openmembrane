import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyExtractionFailure, dominantExtractionFailure, maxRetainedBootstrapRuns, OpenMembraneError } from "@openmembrane/core";
import type { RepositoryBootstrapRunSummary } from "@openmembrane/core";
import { createStores } from "@openmembrane/storage";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function summary(index: number, overrides: Partial<RepositoryBootstrapRunSummary> = {}): RepositoryBootstrapRunSummary {
  const startedAt = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
  return {
    runId: `run_${String(index).padStart(3, "0")}`, state: "completed", outcome: "findings",
    startedAt, updatedAt: startedAt, endedAt: startedAt, source: "snapshot",
    snapshotCommit: "a".repeat(40), selectionFingerprint: "b".repeat(64), budget: "standard",
    limits: { maxFiles: 50, maxFileBytes: 65_536, maxTotalBytes: 524_288, maxCandidates: 400, maxDurationSeconds: 300 },
    coverage: { planned: 1, analysed: 1, skipped: 0, failed: 0, excluded: 0, skipReasons: {}, excludedReasons: {} },
    candidates: { extracted: 1, pending: 1, conflicts: 0, duplicates: 0, filtered: 0 },
    partialCoverage: false, retryCount: 0, ...overrides,
  };
}

describe.each(["json", "sqlite"] as const)("repository bootstrap run store (%s)", backend => {
  async function open() {
    const baseDir = await mkdtemp(join(tmpdir(), "om-runs-"));
    dirs.push(baseDir);
    const stores = await createStores({ backend, baseDir });
    return { baseDir, stores, store: stores.repositoryBootstrapRunStore };
  }

  it("upserts summaries newest first, isolates scopes, and survives reopening", async () => {
    const { baseDir, stores, store } = await open();
    await store.save("p", "scope-a", { ...summary(1), state: "running" });
    await store.save("p", "scope-a", summary(2));
    await store.save("p", "scope-a", summary(1, { state: "failed", outcome: "rate_limited" }));
    await store.save("p", "scope-b", summary(3));
    stores.close?.();
    const reopened = await createStores({ backend, baseDir });
    try {
      const runs = await reopened.repositoryBootstrapRunStore.list("p", "scope-a");
      expect(runs.map(run => [run.runId, run.state, run.outcome])).toEqual([
        ["run_002", "completed", "findings"], ["run_001", "failed", "rate_limited"],
      ]);
      expect(await reopened.repositoryBootstrapRunStore.list("p", "scope-a", 1)).toHaveLength(1);
      expect(await reopened.repositoryBootstrapRunStore.list("other", "scope-a")).toEqual([]);
    } finally {
      reopened.close?.();
    }
  });

  it("retains only the newest bounded number of runs", async () => {
    const { stores, store } = await open();
    for (let index = 0; index < maxRetainedBootstrapRuns + 5; index++) await store.save("p", "s", summary(index));
    const runs = await store.list("p", "s", 500);
    expect(runs).toHaveLength(maxRetainedBootstrapRuns);
    expect(runs[0]!.runId).toBe(`run_${String(maxRetainedBootstrapRuns + 4).padStart(3, "0")}`);
    expect(runs.at(-1)!.runId).toBe("run_005");
    stores.close?.();
  });
});

describe("json repository bootstrap run store", () => {
  it("fails closed on a corrupted history file", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "om-runs-"));
    dirs.push(baseDir);
    const { repositoryBootstrapRunStore: store } = await createStores({ backend: "json", baseDir });
    await store.save("p", "s", summary(1));
    const dir = join(baseDir, "bootstrap", "runs");
    const [file] = await readdir(dir);
    await writeFile(join(dir, file!), JSON.stringify([{ runId: "x" }]));
    await expect(store.list("p", "s")).rejects.toMatchObject({ code: "STORAGE_INVALID_JSON" });
  });
});

describe("extraction failure classification", () => {
  it.each([
    [{ status: 429, message: "Too many requests" }, "rate_limited"],
    [{ name: "APIConnectionTimeoutError", message: "Request timed out." }, "timeout"],
    [{ code: "ETIMEDOUT", message: "socket" }, "timeout"],
    [{ status: 404, message: "Not found" }, "unsupported_capability"],
    [{ status: 400, message: "response_format json_object is not supported by this model" }, "unsupported_capability"],
    [{ status: 400, message: "Bad request" }, "provider_error"],
    [{ status: 500, message: "Internal error" }, "provider_error"],
    [new OpenMembraneError({ code: "EXTRACTION_PROVIDER_ERROR", message: "bad", details: { failureKind: "invalid_output" } }), "invalid_output"],
    ["string failure", "provider_error"],
  ])("classifies %o as %s", (error, kind) => {
    expect(classifyExtractionFailure(error)).toBe(kind);
  });

  it("prefers a specific chunk failure over generic provider errors", () => {
    expect(dominantExtractionFailure([
      { chunk: 0, message: "x", kind: "provider_error" }, { chunk: 1, message: "y", kind: "rate_limited" },
    ])).toBe("rate_limited");
    expect(dominantExtractionFailure([{ chunk: 0, message: "x" }])).toBe("provider_error");
  });
});
