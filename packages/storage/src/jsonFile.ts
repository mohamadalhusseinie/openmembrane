import { randomUUID } from "node:crypto";
import { chmod, chown, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OpenMembraneError } from "@openmembrane/core";

export async function readJsonArray<T>(filePath: string): Promise<T[]> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      throw invalidJsonError(filePath);
    }
    return parsed as T[];
  } catch (error) {
    if (isNotFoundError(error)) {
      return [];
    }
    if (error instanceof SyntaxError) {
      throw invalidJsonError(filePath, error);
    }
    throw error;
  }
}

export async function writeJsonArray<T>(filePath: string, rows: T[]): Promise<void> {
  await writeAtomically(filePath, rows);
}

export async function readJsonObject<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw invalidJsonError(filePath, undefined, "object");
    }
    return parsed as T;
  } catch (error) {
    if (isNotFoundError(error)) {
      return undefined;
    }
    if (error instanceof SyntaxError) {
      throw invalidJsonError(filePath, error, "object");
    }
    throw error;
  }
}

export async function writeJsonObject<T>(filePath: string, data: T): Promise<void> {
  await writeAtomically(filePath, data);
}

/** An interrupted write leaves the previous file intact. A replaced file keeps its permissions, and a new one is private. */
async function writeAtomically(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await copyPermissions(filePath, temporary);
    await replace(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function copyPermissions(source: string, target: string): Promise<void> {
  if (process.platform === "win32") return;
  let original;
  try {
    original = await stat(source);
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }
  const mode = original.mode & 0o777;
  if (mode === 0o600) return;
  const created = await stat(target);
  if (created.gid !== original.gid) {
    try {
      await chown(target, created.uid, original.gid);
    } catch {
      // Without its original group, the file would become readable for a different one.
      await chmod(target, mode & 0o700);
      return;
    }
  }
  await chmod(target, mode);
}

/** On Windows a file cannot be replaced while another reader or a virus scanner has it open. */
async function replace(source: string, destination: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (process.platform !== "win32" || attempt === 10 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      await delay(attempt * 10);
    }
  }
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function invalidJsonError(filePath: string, cause?: unknown, kind: "array" | "object" = "array"): OpenMembraneError {
  return new OpenMembraneError({
    code: "STORAGE_INVALID_JSON",
    message: `Expected JSON ${kind} in ${filePath}.`,
    safeMessage: "OpenMembrane could not read one of its local JSON store files.",
    details: { filePath },
    cause
  });
}
