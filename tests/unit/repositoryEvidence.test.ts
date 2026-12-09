import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemorySource } from "@openmembrane/core";
import { readBoundedFile } from "../../packages/service/src/boundedFileRead";
import {
  EvidenceFreshnessChecker, evidenceFingerprint, redactRepositoryText,
} from "../../packages/service/src/repositoryEvidence";

type Evidence = NonNullable<MemorySource["repository"]>;
const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true });
});

const line = "export const retryLimit = 3;";
const hash = evidenceFingerprint(`${line}\n`, 1, 1)!;
const evidence = (filePath: string, overrides: Partial<Evidence> = {}): Evidence => ({
  filePath, startLine: 1, endLine: 1, evidenceHash: hash,
  snapshotCommit: "a".repeat(40), observedAt: "2026-11-28T00:00:00.000Z", attribution: "line_history",
  historyStatus: "available", commits: [], pullRequestStatus: "not_requested", pullRequests: [],
  ...overrides,
});

async function project(): Promise<{ root: string; outside: string }> {
  const base = await mkdtemp(join(tmpdir(), "om-freshness-"));
  cleanup.push(base);
  const root = join(base, "project");
  const outside = join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(root, "rules.ts"), `${line}\r\n`);
  await writeFile(join(outside, "rules.ts"), `${line}\n`);
  return { root, outside };
}

describe("repository evidence freshness", () => {
  it("fingerprints redacted text so secrets never become a comparison oracle", () => {
    const secret = "const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';";
    const redacted = redactRepositoryText(`${secret}\n${line}\n`);
    expect(redacted).not.toContain("sk-proj-");
    expect(evidenceFingerprint(redacted, 2, 2)).toBe(hash);
    expect(evidenceFingerprint(redacted, 1, 4)).toBeUndefined();
  });

  it("reports unchanged, changed, and missing evidence within the project", async () => {
    const { root } = await project();
    const checker = new EvidenceFreshnessChecker(root);
    expect(await checker.check(evidence("rules.ts"))).toBe("unchanged");
    expect(await checker.check(evidence("rules.ts", { startLine: 1, endLine: 3 }))).toBe("changed");
    expect(await checker.check(evidence("rules.ts", { evidenceHash: "0".repeat(64) }))).toBe("changed");
    expect(await checker.check(evidence("gone.ts"))).toBe("missing");
    expect(await checker.check(evidence("gone/rules.ts"))).toBe("missing");
  });

  it.each([
    ["without a recorded fingerprint", (e: Evidence) => { const { evidenceHash: _h, ...rest } = e; return rest; }, "rules.ts"],
    ["for parent traversal", (e: Evidence) => e, "../outside/rules.ts"],
    ["for dot segments", (e: Evidence) => e, "./rules.ts"],
    ["for absolute paths", (e: Evidence) => e, "/etc/rules.ts"],
    ["for backslash paths", (e: Evidence) => e, "sub\\rules.ts"],
    ["for ineligible files", (e: Evidence) => e, ".env"],
  ])("reports unavailable %s", async (_name, mutate, filePath) => {
    const { root } = await project();
    await writeFile(join(root, ".env"), `${line}\n`);
    expect(await new EvidenceFreshnessChecker(root).check(mutate(evidence(filePath)))).toBe("unavailable");
  });

  it("reports unavailable for files over the 1 MiB read cap", async () => {
    const { root } = await project();
    await writeFile(join(root, "big.ts"), `${line}\n${"x".repeat(1024 * 1024)}\n`);
    expect(await new EvidenceFreshnessChecker(root).check(evidence("big.ts"))).toBe("unavailable");
  });

  it("reads each file once with bounded concurrency when annotating a large queue", async () => {
    const { root } = await project();
    const paths = Array.from({ length: 20 }, (_, i) => `file${i}.ts`);
    for (const path of paths) await writeFile(join(root, path), `${line}\n`);
    const prototype = EvidenceFreshnessChecker.prototype as unknown as { read(path: string): Promise<unknown> };
    const original = prototype.read;
    let active = 0;
    let peak = 0;
    const read = vi.spyOn(prototype, "read").mockImplementation(async function (this: unknown, path: string) {
      peak = Math.max(peak, ++active);
      try {
        await new Promise(resolve => setTimeout(resolve, 5));
        return await original.call(this, path);
      } finally { active--; }
    });
    const checker = new EvidenceFreshnessChecker(root);
    const results = await Promise.all(paths.flatMap(path => [
      checker.check(evidence(path)), checker.check(evidence(path, { evidenceHash: "0".repeat(64) })),
    ]));
    expect(results).toEqual(paths.flatMap(() => ["unchanged", "changed"]));
    expect(read).toHaveBeenCalledTimes(paths.length);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("bounds the read when a file grows after it was checked", async () => {
    const { root } = await project();
    const path = join(root, "rules.ts");
    const checked = await lstat(path);
    await writeFile(path, "x".repeat(4096));
    const alloc = vi.spyOn(Buffer, "alloc");
    await expect(readBoundedFile(path, 64, checked)).resolves.toBeUndefined();
    expect(alloc.mock.calls.every(([size]) => size <= 65)).toBe(true);
    alloc.mockRestore();
  });

  it("reports unavailable instead of following links or junctions out of the project", async () => {
    const { root, outside } = await project();
    await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    expect(await new EvidenceFreshnessChecker(root).check(evidence("linked/rules.ts"))).toBe("unavailable");
  });

  it.skipIf(process.platform === "win32")("reports unavailable for a FIFO without blocking on open", async () => {
    const { root } = await project();
    execFileSync("mkfifo", [join(root, "pipe.ts")]);
    expect(await new EvidenceFreshnessChecker(root).check(evidence("pipe.ts"))).toBe("unavailable");
  }, 5000);
});
