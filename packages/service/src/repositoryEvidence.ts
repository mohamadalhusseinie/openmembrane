import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { SecretDetector } from "@openmembrane/core";
import type { EvidenceFreshness, MemorySource } from "@openmembrane/core";
import { eligible } from "./RepositoryScanner";

type RepositoryEvidence = NonNullable<MemorySource["repository"]>;
const maxFreshnessFileBytes = 1024 * 1024;
// Windows lacks these flags; links and special files are rejected there by lstat instead.
const nonBlockingNoFollow = (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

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

/**
 * Compares recorded evidence fingerprints against the current project working tree.
 * Reads are confined to regular files under the project root; links, junctions,
 * traversal, ineligible, binary, oversized, or unstable files report `unavailable`.
 */
export class EvidenceFreshnessChecker {
  private readonly reads = new Map<string, Promise<ProjectRead>>();
  private readonly detector = new SecretDetector();

  constructor(private readonly projectRoot: string) {}

  async check(evidence: RepositoryEvidence): Promise<EvidenceFreshness> {
    if (!evidence.evidenceHash) return "unavailable";
    let read = this.reads.get(evidence.filePath);
    if (!read) {
      read = this.read(evidence.filePath).catch((): ProjectRead => ({ state: "unavailable" }));
      this.reads.set(evidence.filePath, read);
    }
    const file = await read;
    if (file.state !== "read") return file.state;
    return evidenceFingerprint(file.redacted, evidence.startLine, evidence.endLine) === evidence.evidenceHash
      ? "unchanged" : "changed";
  }

  async annotate<T extends { source: MemorySource }>(item: T): Promise<T & { evidenceFreshness?: EvidenceFreshness }> {
    const evidence = item.source.repository;
    return evidence ? { ...item, evidenceFreshness: await this.check(evidence) } : item;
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
    const handle = await open(fullPath, constants.O_RDONLY | nonBlockingNoFollow);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > maxFreshnessFileBytes ||
        (entry.ino !== 0 && before.ino !== entry.ino) || before.dev !== entry.dev) return { state: "unavailable" };
      // Read at most cap + 1 bytes so a file growing after stat cannot force an unbounded read.
      const limit = Buffer.alloc(maxFreshnessFileBytes + 1);
      let length = 0;
      while (length < limit.length) {
        const { bytesRead } = await handle.read(limit, length, limit.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const buffer = limit.subarray(0, length);
      const after = await handle.stat();
      if (length > maxFreshnessFileBytes || buffer.length !== after.size || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || buffer.includes(0) || !within(await realpath(fullPath))) {
        return { state: "unavailable" };
      }
      return { state: "read", redacted: redactRepositoryText(buffer.toString("utf8"), this.detector) };
    } finally {
      await handle.close();
    }
  }
}
