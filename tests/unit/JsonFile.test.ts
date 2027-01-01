import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readJsonObject, writeJsonObject } from "../../packages/storage/src/jsonFile";

vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof fs>() }));

it("keeps the previous content when a write stops in the middle", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "openmembrane-json-file-"));
  try {
    const path = join(dir, "record.json");
    await writeJsonObject(path, { content: "Use signals." });
    const { writeFile } = await vi.importActual<typeof fs>("node:fs/promises");
    const spy = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file) => {
      await writeFile(file as string, '{ "content": "Use');
      throw new Error("Disk full.");
    });
    await expect(writeJsonObject(path, { content: "Use stores." })).rejects.toThrow("Disk full.");
    spy.mockRestore();
    await expect(readJsonObject(path)).resolves.toEqual({ content: "Use signals." });
    await expect(fs.readdir(dir)).resolves.toEqual(["record.json"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("keeps the permissions of a replaced file and creates a private one", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "openmembrane-json-file-"));
  const modeOf = async (path: string) => (await fs.stat(path)).mode & 0o777;
  try {
    const path = join(dir, "record.json");
    await writeJsonObject(path, { content: "Use signals." });
    expect(await modeOf(path)).toBe(0o600);
    await fs.chmod(path, 0o640);
    await writeJsonObject(path, { content: "Use stores." });
    expect(await modeOf(path)).toBe(0o640);

    const { mode, gid } = await fs.stat(path);
    vi.spyOn(fs, "stat").mockResolvedValueOnce({ mode, gid: gid + 1 } as Awaited<ReturnType<typeof fs.stat>>);
    const chown = vi.spyOn(fs, "chown").mockRejectedValueOnce(new Error("Not permitted"));
    await writeJsonObject(path, { content: "Use signals." });
    expect(chown).toHaveBeenCalledWith(expect.any(String), expect.any(Number), gid + 1);
    expect(await modeOf(path)).toBe(0o600);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
