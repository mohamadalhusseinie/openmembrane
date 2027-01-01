import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { MemoryScope, MemoryType } from "@openmembrane/core";
import { readJsonObject, writeJsonObject } from "./jsonFile";
import type { MasterIndex, TypeIndex, TypeIndexEntry } from "./indexTypes";
import { emptyMasterIndex, emptyTypeIndex } from "./indexTypes";
import { pathSegment } from "./pathSegment";

export interface HasTypeAndScope {
  id: string;
  type: MemoryType;
  scope: MemoryScope;
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function entryPath(baseDir: string, type: string, scope: string, id: string): string {
  return join(baseDir, pathSegment(type), pathSegment(scope), `${pathSegment(id)}.json`);
}

export async function writeEntry<T extends HasTypeAndScope>(baseDir: string, data: T): Promise<void> {
  await writeJsonObject(entryPath(baseDir, data.type, data.scope, data.id), data);
}

export async function readEntry<T extends HasTypeAndScope>(
  baseDir: string,
  type: MemoryType,
  scope: MemoryScope,
  id: string
): Promise<T | undefined> {
  return readJsonObject<T>(entryPath(baseDir, type, scope, id));
}

export async function removeEntry(
  baseDir: string,
  type: MemoryType,
  scope: MemoryScope,
  id: string
): Promise<void> {
  try {
    await rm(entryPath(baseDir, type, scope, id));
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw error;
    }
  }
}

async function safeReaddir(dirPath: string): Promise<string[]> {
  try {
    return await readdir(dirPath);
  } catch (error) {
    if (isNotFoundError(error) || isNotDirectoryError(error)) {
      return [];
    }
    throw error;
  }
}

function isNotDirectoryError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOTDIR";
}

/** A move to another type or scope that was interrupted leaves the old file behind. Only the newest version counts. */
export async function listEntries<T extends IndexableEntry>(baseDir: string): Promise<T[]> {
  const newest = new Map<string, T>();
  for (const data of await listFiles<T>(baseDir)) {
    const key = JSON.stringify([data.projectId, data.id]);
    const known = newest.get(key);
    if (known === undefined || await compareVersions(baseDir, data, known) > 0) newest.set(key, data);
  }
  return [...newest.values()];
}

export async function findEntry<T extends IndexableEntry>(baseDir: string, projectId: string, id: string): Promise<T | undefined> {
  let newest: T | undefined;
  for (const { data } of await findVersions<T>(baseDir, projectId, id)) {
    if (newest === undefined || await compareVersions(baseDir, data, newest) > 0) newest = data;
  }
  return newest;
}

/** Positive if the left version was written later. A shared memory can be older than the local copy it replaces, so its own timestamp only decides between equal write times. */
async function compareVersions<T extends IndexableEntry>(baseDir: string, left: T, right: T): Promise<number> {
  const [leftFile, rightFile] = await Promise.all([left, right].map(({ type, scope, id }) => stat(entryPath(baseDir, type, scope, id))));
  return leftFile!.mtimeMs - rightFile!.mtimeMs || Number(left.updatedAt > right.updatedAt) - Number(left.updatedAt < right.updatedAt);
}

/** Saves an entry and then removes versions of it that are stored under another type or scope. */
export async function saveEntry<T extends IndexableEntry>(baseDir: string, data: T): Promise<void> {
  const versions = await findVersions<T>(baseDir, data.projectId, data.id);
  await writeEntry(baseDir, data);
  await updateIndexesForEntry(baseDir, data);
  for (const { type, scope } of versions) {
    if (type === data.type && scope === data.scope) continue;
    await removeEntry(baseDir, type, scope, data.id);
    // Each type has one index, which already has the new version if only the scope changed.
    if (type !== data.type) await removeFromIndexes(baseDir, type, data.id);
  }
}

export async function deleteEntry(baseDir: string, projectId: string, id: string): Promise<void> {
  const versions = await findVersions(baseDir, projectId, id);
  // The newest last, so that an interruption cannot bring an older version back.
  const newest = await findEntry(baseDir, projectId, id);
  const isNewest = ({ type, scope }: HasTypeAndScope): boolean => type === newest?.type && scope === newest.scope;
  versions.sort((left, right) => Number(isNewest(left.data)) - Number(isNewest(right.data)));
  for (const { type, scope } of versions) {
    await removeEntry(baseDir, type, scope, id);
    await removeFromIndexes(baseDir, type, id);
  }
}

async function findVersions<T extends IndexableEntry>(
  baseDir: string,
  projectId: string,
  id: string,
): Promise<Array<{ type: MemoryType; scope: MemoryScope; data: T }>> {
  const versions: Array<{ type: MemoryType; scope: MemoryScope; data: T }> = [];
  for (const type of await safeReaddir(baseDir)) {
    if (type.endsWith(".json") || type.startsWith("_")) continue;
    for (const scope of await safeReaddir(join(baseDir, type))) {
      if (scope.endsWith(".json") || scope.startsWith("_")) continue;
      if (!(await safeReaddir(join(baseDir, type, scope))).includes(`${id}.json`)) continue;
      const data = await readEntry<T>(baseDir, type as MemoryType, scope as MemoryScope, id);
      if (data?.projectId === projectId) versions.push({ type: type as MemoryType, scope: scope as MemoryScope, data });
    }
  }
  return versions;
}

async function listFiles<T>(baseDir: string): Promise<T[]> {
  const results: T[] = [];
  const typeDirs = await safeReaddir(baseDir);
  for (const typeDir of typeDirs) {
    if (typeDir.endsWith(".json") || typeDir.startsWith("_")) continue;
    const scopeDirs = await safeReaddir(join(baseDir, typeDir));
    for (const scopeDir of scopeDirs) {
      if (scopeDir.endsWith(".json") || scopeDir.startsWith("_")) continue;
      const files = await safeReaddir(join(baseDir, typeDir, scopeDir));
      for (const file of files) {
        if (!file.endsWith(".json") || file.startsWith("_") || file === "index.json") continue;
        const data = await readJsonObject<T>(join(baseDir, typeDir, scopeDir, file));
        if (data !== undefined) {
          results.push(data);
        }
      }
    }
  }
  return results;
}

export interface IndexableEntry extends HasTypeAndScope {
  projectId: string;
  content: string;
  confidence: TypeIndexEntry["confidence"];
  tags: string[];
  updatedAt: string;
}

function toTypeIndexEntry(data: IndexableEntry): TypeIndexEntry {
  return {
    id: data.id,
    projectId: data.projectId,
    scope: data.scope,
    content: data.content,
    confidence: data.confidence,
    tags: data.tags,
    updatedAt: data.updatedAt,
  };
}

export async function rebuildTypeIndex(baseDir: string, type: MemoryType): Promise<TypeIndex> {
  const typeIndex = emptyTypeIndex(type);
  const typeDir = join(baseDir, type);
  const scopeDirs = await safeReaddir(typeDir);
  for (const scopeDir of scopeDirs) {
    const files = await safeReaddir(join(typeDir, scopeDir));
    for (const file of files) {
      if (!file.endsWith(".json") || file.startsWith("_") || file === "index.json") continue;
      const data = await readJsonObject<IndexableEntry>(join(typeDir, scopeDir, file));
      if (data !== undefined) {
        typeIndex.entries.push(toTypeIndexEntry(data));
      }
    }
  }
  typeIndex.count = typeIndex.entries.length;
  typeIndex.lastUpdated = new Date().toISOString();
  await writeJsonObject(join(typeDir, "_index.json"), typeIndex);
  return typeIndex;
}

export async function rebuildAllIndexes(baseDir: string): Promise<MasterIndex> {
  const master = emptyMasterIndex();
  const typeDirs = await safeReaddir(baseDir);
  for (const typeDir of typeDirs) {
    // Skip files (like index.json) at the base level
    const scopeDirs = await safeReaddir(join(baseDir, typeDir));
    if (scopeDirs.length === 0) {
      // Check if it's actually a directory with content
      continue;
    }
    const typeIndex = await rebuildTypeIndex(baseDir, typeDir as MemoryType);
    if (typeIndex.count === 0) continue;
    master.totalCount += typeIndex.count;
    const scopes = [...new Set(typeIndex.entries.map((e) => e.scope))];
    master.byType[typeDir] = { count: typeIndex.count, scopes };
    for (const scope of scopes) {
      const scopeEntries = typeIndex.entries.filter((e) => e.scope === scope);
      const existing = master.byScope[scope];
      if (existing !== undefined) {
        existing.count += scopeEntries.length;
        if (!existing.types.includes(typeDir)) {
          existing.types.push(typeDir);
        }
      } else {
        master.byScope[scope] = { count: scopeEntries.length, types: [typeDir] };
      }
    }
  }
  master.lastUpdated = new Date().toISOString();
  await writeJsonObject(join(baseDir, "index.json"), master);
  return master;
}

export async function updateIndexesForEntry<T extends IndexableEntry>(
  baseDir: string,
  data: T
): Promise<void> {
  const typeDir = join(baseDir, data.type);
  const indexPath = join(typeDir, "_index.json");
  const existing = await readJsonObject<TypeIndex>(indexPath);
  const typeIndex = existing ?? emptyTypeIndex(data.type);
  const idx = typeIndex.entries.findIndex((e) => e.id === data.id);
  const newEntry = toTypeIndexEntry(data);
  if (idx >= 0) {
    typeIndex.entries[idx] = newEntry;
  } else {
    typeIndex.entries.push(newEntry);
  }
  typeIndex.count = typeIndex.entries.length;
  typeIndex.lastUpdated = new Date().toISOString();
  await writeJsonObject(indexPath, typeIndex);
  await rebuildMasterFromTypeIndexes(baseDir);
}

export async function removeFromIndexes(
  baseDir: string,
  type: MemoryType,
  id: string
): Promise<void> {
  const typeDir = join(baseDir, type);
  const indexPath = join(typeDir, "_index.json");
  const existing = await readJsonObject<TypeIndex>(indexPath);
  if (existing === undefined) return;
  existing.entries = existing.entries.filter((e) => e.id !== id);
  existing.count = existing.entries.length;
  existing.lastUpdated = new Date().toISOString();
  await writeJsonObject(indexPath, existing);
  await rebuildMasterFromTypeIndexes(baseDir);
}

async function rebuildMasterFromTypeIndexes(baseDir: string): Promise<MasterIndex> {
  const master = emptyMasterIndex();
  const typeDirs = await safeReaddir(baseDir);
  for (const typeDir of typeDirs) {
    if (typeDir.endsWith(".json") || typeDir.startsWith("_")) continue;
    const indexPath = join(baseDir, typeDir, "_index.json");
    const typeIndex = await readJsonObject<TypeIndex>(indexPath);
    if (typeIndex === undefined || typeIndex.count === 0) continue;
    master.totalCount += typeIndex.count;
    const scopes = [...new Set(typeIndex.entries.map((e) => e.scope))];
    master.byType[typeDir] = { count: typeIndex.count, scopes };
    for (const scope of scopes) {
      const scopeEntries = typeIndex.entries.filter((e) => e.scope === scope);
      const existing = master.byScope[scope];
      if (existing !== undefined) {
        existing.count += scopeEntries.length;
        if (!existing.types.includes(typeDir)) {
          existing.types.push(typeDir);
        }
      } else {
        master.byScope[scope] = { count: scopeEntries.length, types: [typeDir] };
      }
    }
  }
  master.lastUpdated = new Date().toISOString();
  await writeJsonObject(join(baseDir, "index.json"), master);
  return master;
}
