import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { SecretDetector } from "@openmembrane/core";
import type { EvidenceFreshness, MemorySource } from "@openmembrane/core";
import { readBoundedFile } from "./boundedFileRead";
import { eligible } from "./RepositoryScanner";

type RepositoryEvidence = NonNullable<MemorySource["repository"]>;
const maxFreshnessFileBytes = 1024 * 1024;

/** Normalizes line endings and replaces detected secrets without shifting line numbers. */
export function redactRepositoryText(raw: string, detector = new SecretDetector()): string {
  let text = raw.replace(/\r\n/g, "\n");
  const spans: Array<{ start: number; end: number }> = [];
  for (const finding of detector.scan(text)) {
    const previous = spans[spans.length - 1];
    if (previous && finding.start <= previous.end) previous.end = Math.max(previous.end, finding.end);
    else spans.push({ start: finding.start, end: finding.end });
  }
  // Merged original spans keep coordinates stable for overlapping and multiline secrets.
  for (const span of spans.reverse()) {
    const newlines = text.slice(span.start, span.end).match(/\n/g)?.length ?? 0;
    text = text.slice(0, span.start) + "[REDACTED:secret]" + "\n".repeat(newlines) + text.slice(span.end);
  }
  return text;
}

/** Fingerprints redacted evidence lines so changes are detectable without retaining source text. */
export function evidenceFingerprint(redacted: string, startLine: number, endLine: number): string | undefined {
  const lines = redacted.split("\n");
  if (startLine < 1 || endLine < startLine || endLine > lines.length) return undefined;
  return createHash("sha256").update(lines.slice(startLine - 1, endLine).join("\n")).digest("hex");
}

type ProjectRead = { state: "missing" | "unavailable" } | { state: "read"; redacted: string };
type RangeCheck = { startLine: number; endLine: number; evidenceHash: string; resolve: (freshness: EvidenceFreshness) => void };
const maxConcurrentFreshnessReads = 4;

/**
 * Compares recorded evidence fingerprints against the current project working tree.
 * Reads are confined to regular files under the project root; links, junctions,
 * traversal, ineligible, binary, oversized, or unstable files report `unavailable`.
 * Checks for the same file are grouped into one read, at most four files are read at
 * once, and file text is discarded as soon as the queued ranges are fingerprinted.
 */
export class EvidenceFreshnessChecker {
  private readonly queued = new Map<string, RangeCheck[]>();
  private readonly waiting: string[] = [];
  private active = 0;
  private readonly detector = new SecretDetector();

  constructor(private readonly projectRoot: string) {}

  check(evidence: RepositoryEvidence): Promise<EvidenceFreshness> {
    const evidenceHash = evidence.evidenceHash;
    if (!evidenceHash) return Promise.resolve("unavailable");
    return new Promise(resolve => {
      const range = { startLine: evidence.startLine, endLine: evidence.endLine, evidenceHash, resolve };
      const group = this.queued.get(evidence.filePath);
      if (group) return void group.push(range);
      this.queued.set(evidence.filePath, [range]);
      this.waiting.push(evidence.filePath);
      // Defer dispatch so checks issued in the same tick (e.g. Promise.all) join this file's group.
      queueMicrotask(() => this.drain());
    });
  }

  async annotate<T extends { source: MemorySource }>(item: T): Promise<T & { evidenceFreshness?: EvidenceFreshness }> {
    const evidence = item.source.repository;
    return evidence ? { ...item, evidenceFreshness: await this.check(evidence) } : item;
  }

  private drain(): void {
    while (this.active < maxConcurrentFreshnessReads && this.waiting.length > 0) {
      const path = this.waiting.shift()!;
      this.active++;
      void this.process(path).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async process(path: string): Promise<void> {
    // Ranges queued while waiting for a slot share this read; later ones start a new group.
    const ranges = this.queued.get(path) ?? [];
    this.queued.delete(path);
    const file = await this.read(path).catch((): ProjectRead => ({ state: "unavailable" }));
    for (const range of ranges) {
      range.resolve(file.state !== "read" ? file.state
        : evidenceFingerprint(file.redacted, range.startLine, range.endLine) === range.evidenceHash ? "unchanged" : "changed");
    }
  }

  private async read(path: string): Promise<ProjectRead> {
    const parts = path.split("/");
    if (!eligible(path) || path.includes("\0") || path.includes("\\") || isAbsolute(path) ||
      parts.some(part => part === "" || part === "." || part === "..")) return { state: "unavailable" };
    const root = await realpath(resolve(this.projectRoot));
    const within = (candidate: string): boolean => {
      const rel = relative(root, candidate);
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    const fullPath = resolve(root, ...parts);
    if (!within(fullPath)) return { state: "unavailable" };
    let current = root;
    let entry: Stats | undefined;
    for (const part of parts) {
      current = resolve(current, part);
      try {
        entry = await lstat(current);
        // Node reports Windows junctions and other name-surrogate reparse points as symbolic links.
        if (entry.isSymbolicLink()) return { state: "unavailable" };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" ? { state: "missing" } : { state: "unavailable" };
      }
    }
    // Reject FIFOs, devices and sockets before opening so a read can never block.
    if (!entry?.isFile() || entry.size > maxFreshnessFileBytes) return { state: "unavailable" };
    if (!within(await realpath(fullPath))) return { state: "unavailable" };
    const buffer = await readBoundedFile(fullPath, maxFreshnessFileBytes, entry);
    if (!buffer || buffer.includes(0) || !within(await realpath(fullPath))) return { state: "unavailable" };
    return { state: "read", redacted: redactRepositoryText(buffer.toString("utf8"), this.detector) };
  }
}
