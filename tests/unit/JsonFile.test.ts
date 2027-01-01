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
