import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonMemoryStore, JsonPendingCandidateStore } from "@openmembrane/storage";
import { writeEntry } from "../../packages/storage/src/directoryStore";
import { candidate, entry } from "./helpers";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "openmembrane-store-move-"));
  tempDirs.push(dir);
  return dir;
}

const older = { type: "project_fact", scope: "backend", updatedAt: "2026-01-01T00:00:00.000Z" } as const;
const newer = { type: "coding_rule", scope: "frontend", updatedAt: "2026-01-02T00:00:00.000Z", content: "Edited." } as const;

describe("moving a stored record to another type or scope", () => {
  it("still finds a record when only its scope changed", async () => {
    const store = new JsonMemoryStore(await tempDir());
    await store.save(entry({ id: "mem_1", ...older }));
    await store.save(entry({ id: "mem_1", ...older, scope: "frontend" }));
    await expect(store.findById("project-a", "mem_1")).resolves.toMatchObject({ scope: "frontend" });
    await expect(store.list("project-a")).resolves.toHaveLength(1);
  });

  it("reads the newest version after an interrupted move and cleans up with the next save", async () => {
    const dir = await tempDir();
    const store = new JsonMemoryStore(dir);
    await store.save(entry({ id: "mem_1", ...older }));
    // The move stopped after the new file was written and before the indexes were updated.
    await writeEntry(join(dir, "memories"), entry({ id: "mem_1", ...newer }));
    await expect(store.findById("project-a", "mem_1")).resolves.toMatchObject({ content: "Edited." });
    await expect(store.list("project-a")).resolves.toMatchObject([{ content: "Edited." }]);

    await store.save(entry({ id: "mem_1", ...newer, content: "Edited again." }));
    await expect(readdir(join(dir, "memories", older.type, older.scope))).resolves.not.toContain("mem_1.json");
    await expect(store.list("project-a")).resolves.toMatchObject([{ content: "Edited again." }]);
  });

  it.each([
    { scope: "backend", stamped: "the same time", updatedAt: older.updatedAt },
    { scope: "frontend", stamped: "the same time", updatedAt: older.updatedAt },
    { scope: "backend", stamped: "an earlier time, like a reverted shared memory", updatedAt: "2025-12-31T00:00:00.000Z" },
    { scope: "frontend", stamped: "an earlier time, like a reverted shared memory", updatedAt: "2025-12-31T00:00:00.000Z" },
  ] as const)("reads the version written last to $scope if it is stamped with $stamped", async ({ scope, updatedAt }) => {
    const dir = await tempDir();
    const store = new JsonMemoryStore(dir);
    for (const written of ["backend", "frontend"] as const) {
      await writeEntry(join(dir, "memories"), entry({ id: "mem_1", ...older, ...(written === scope ? { updatedAt } : {}), scope: written }));
      const time = written === scope ? 2_000 : 1_000;
      await utimes(join(dir, "memories", older.type, written, "mem_1.json"), time, time);
    }
    await expect(store.findById("project-a", "mem_1")).resolves.toMatchObject({ scope });
    await expect(store.list("project-a")).resolves.toMatchObject([{ scope }]);
  });

  it("removes every version of a candidate", async () => {
    const dir = await tempDir();
    const store = new JsonPendingCandidateStore(dir);
    await store.save(candidate({ id: "cand_1", ...older }));
    await writeEntry(join(dir, "pending"), candidate({ id: "cand_1", ...newer }));
    await store.remove("project-a", "cand_1");
    await expect(store.list("project-a")).resolves.toEqual([]);
  });
});
