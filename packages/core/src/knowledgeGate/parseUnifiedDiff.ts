import { type ChangedFile, type ChangeSetValidation, type DiffHunk, type DiffLine, validateChangeSet } from "./ChangeSet";

export interface ParseUnifiedDiffOptions {
  baseRevision: string;
  headRevision: string;
}

const hunkHeaderPattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface FileHeader {
  oldPath?: string | undefined;
  newPath?: string | undefined;
  headerPaths?: [string, string] | undefined;
  /** The `diff --git` line after its prefix, checked against the resolved paths. */
  gitLine: string;
  status: ChangedFile["status"];
  binary: boolean;
  /** Head blob ID from the `index` line, when present. */
  newBlob?: string | undefined;
  modeChanged: { old: boolean; new: boolean };
  /** Set by `similarity index 100%`. */
  identical: boolean;
  /** Set by both `rename from`/`rename to` or `copy from`/`copy to` lines. */
  movePaths: { from: boolean; to: boolean };
  hunks: DiffHunk[];
}

const emptyBlobIds = [
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"
];

/**
 * Parses `git diff` output with the default `a/` and `b/` prefixes into a {@link ChangeSet}.
 * Anything the parser cannot interpret exactly is reported as an issue instead of being guessed.
 */
export function parseUnifiedDiff(text: string, options: ParseUnifiedDiffOptions): ChangeSetValidation {
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  const files: ChangedFile[] = [];
  const issues: { path: string; message: string }[] = [];
  let index = lines.findIndex((line) => line.startsWith("diff --git "));
  if (index === -1) {
    if (lines.some((line) => line.trim().length > 0)) {
      issues.push({ path: "$", message: "Only git-style unified diffs (starting with \"diff --git\") are supported." });
    }
    return issues.length > 0 ? { ok: false, issues } : validateChangeSet({ ...options, files });
  }
  const leading = lines.slice(0, index).findIndex((line) => line.trim().length > 0);
  if (leading !== -1) {
    return { ok: false, issues: [{ path: `$.diff[line ${leading + 1}]`, message: "Unsupported content before the first \"diff --git\" header." }] };
  }

  while (index < lines.length) {
    const start = index;
    const header: FileHeader = {
      status: "modified", binary: false, hunks: [], headerPaths: parseHeaderPaths(lines[index] ?? ""),
      gitLine: (lines[index] ?? "").slice("diff --git ".length),
      modeChanged: { old: false, new: false }, identical: false, movePaths: { from: false, to: false }
    };
    index += 1;
    let problem: string | undefined;
    while (index < lines.length && !(lines[index] ?? "").startsWith("diff --git ")) {
      const line = lines[index] ?? "";
      if (line.startsWith("@@")) {
        const parsed = parseHunk(lines, index);
        if ("problem" in parsed) {
          problem = parsed.problem;
          break;
        }
        header.hunks.push(parsed.hunk);
        index = parsed.next;
        continue;
      }
      problem = applyHeaderLine(header, line);
      if (problem) break;
      index += 1;
    }
    if (problem) {
      issues.push({ path: `$.diff[line ${start + 1}]`, message: problem });
      break;
    }
    const file = toChangedFile(header);
    if (typeof file === "string") {
      issues.push({ path: `$.diff[line ${start + 1}]`, message: file });
      break;
    }
    files.push(file);
  }
  if (issues.length > 0) return { ok: false, issues };
  return validateChangeSet({ ...options, files });
}

function applyHeaderLine(header: FileHeader, line: string): string | undefined {
  if (line.startsWith("new file mode ")) header.status = "added";
  else if (line.startsWith("deleted file mode ")) header.status = "deleted";
  else if (line.startsWith("rename from ")) {
    header.status = "renamed";
    header.movePaths.from = true;
    return assignPath(header, "oldPath", unquote(line.slice(12)));
  } else if (line.startsWith("rename to ")) {
    header.movePaths.to = true;
    return assignPath(header, "newPath", unquote(line.slice(10)));
  } else if (line.startsWith("copy from ")) {
    header.status = "copied";
    header.movePaths.from = true;
    return assignPath(header, "oldPath", unquote(line.slice(10)));
  } else if (line.startsWith("copy to ")) {
    header.movePaths.to = true;
    return assignPath(header, "newPath", unquote(line.slice(8)));
  } else if (line.startsWith("--- ")) {
    const path = prefixedPath(line.slice(4), "a/");
    if (path === null) return "Unsupported \"---\" path; use git diff with the default a/ and b/ prefixes.";
    if (path !== undefined) return assignPath(header, "oldPath", path);
  } else if (line.startsWith("+++ ")) {
    const path = prefixedPath(line.slice(4), "b/");
    if (path === null) return "Unsupported \"+++\" path; use git diff with the default a/ and b/ prefixes.";
    if (path !== undefined) return assignPath(header, "newPath", path);
  } else if (line.startsWith("Binary files ") || line === "GIT binary patch") header.binary = true;
  else if (header.binary && (line.startsWith("literal ") || line.startsWith("delta ") || /^[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]*$/.test(line) || line === "")) {
    // Base85 payload of a binary patch carries no evaluable text.
  } else if (line.startsWith("index ")) {
    const match = /^index [0-9a-f]+\.\.([0-9a-f]+)(?: [0-7]+)?$/.exec(line);
    if (!match) return "Malformed index line.";
    header.newBlob = match[1];
  } else if (line.startsWith("old mode ")) header.modeChanged.old = true;
  else if (line.startsWith("new mode ")) header.modeChanged.new = true;
  else if (line === "similarity index 100%") header.identical = true;
  else if (!/^(similarity index |dissimilarity index )/.test(line)) {
    // The line may be source text from a malformed diff, so it is never quoted.
    return "Unsupported diff header line.";
  }
  return undefined;
}

/** Records a path from header metadata, rejecting any disagreement with the `diff --git` line or earlier metadata. */
function assignPath(header: FileHeader, key: "oldPath" | "newPath", path: string): string | undefined {
  const fromGitLine = header.headerPaths?.[key === "oldPath" ? 0 : 1];
  if ((header[key] !== undefined && header[key] !== path) || (fromGitLine !== undefined && fromGitLine !== path)) {
    return "Conflicting file paths in diff headers.";
  }
  header[key] = path;
  return undefined;
}

function toChangedFile(header: FileHeader): ChangedFile | string {
  const headerOld = header.headerPaths?.[0];
  const headerNew = header.headerPaths?.[1];
  const oldPath = header.oldPath ?? headerOld;
  const newPath = header.newPath ?? headerNew;
  const expectedOld = oldPath ?? newPath;
  const expectedNew = newPath ?? oldPath;
  if (expectedOld !== undefined && expectedNew !== undefined && !gitLineNames(header.gitLine, expectedOld, expectedNew)) {
    return "Conflicting file paths in diff headers.";
  }
  const base = { binary: header.binary, hunks: header.hunks, ...(provesNoTextChanges(header) ? { noTextChanges: true } : {}) };
  switch (header.status) {
    case "added":
      return newPath ? { path: newPath, status: "added", ...base } : "Could not determine the added file path.";
    case "deleted":
      return oldPath ? { path: oldPath, status: "deleted", ...base } : "Could not determine the deleted file path.";
    case "renamed":
    case "copied":
      return oldPath && newPath ? { path: newPath, previousPath: oldPath, status: header.status, ...base } : `Could not determine the ${header.status} file paths.`;
    default:
      if (!newPath || (oldPath !== undefined && oldPath !== newPath)) return "Could not determine the modified file path.";
      return { path: newPath, status: "modified", ...base };
  }
}

/**
 * Asserts unchanged content only from complete git metadata: a mode-only change (`old mode` and
 * `new mode`, no `index`), a 100% similar rename or copy (both path lines, no `index`), or a new file
 * pointing at the empty blob. Anything else without hunks, such as a truncated header, stays
 * unasserted and is reported as unavailable.
 */
function provesNoTextChanges(header: FileHeader): boolean {
  if (header.binary || header.hunks.length > 0) return false;
  switch (header.status) {
    case "added": {
      const blob = header.newBlob;
      return blob !== undefined && blob.length >= 7 && emptyBlobIds.some((id) => id.startsWith(blob));
    }
    case "modified":
      return header.newBlob === undefined && header.modeChanged.old && header.modeChanged.new;
    case "renamed":
    case "copied":
      return header.newBlob === undefined && header.identical && header.movePaths.from && header.movePaths.to;
    default:
      return false;
  }
}

function parseHunk(lines: readonly string[], index: number): { hunk: DiffHunk; next: number } | { problem: string } {
  const match = hunkHeaderPattern.exec(lines[index] ?? "");
  if (!match) return { problem: "Malformed hunk header." };
  const oldStart = Number(match[1]);
  const oldLines = match[2] === undefined ? 1 : Number(match[2]);
  const newStart = Number(match[3]);
  const newLines = match[4] === undefined ? 1 : Number(match[4]);
  const hunkLines: DiffLine[] = [];
  let oldLine = oldStart;
  let newLine = newStart;
  let oldRemaining = oldLines;
  let newRemaining = newLines;
  let next = index + 1;
  while (oldRemaining > 0 || newRemaining > 0) {
    const line = lines[next];
    if (line === undefined) return { problem: "Hunk ended before its declared line counts." };
    const marker = line[0] ?? " ";
    const content = line.slice(1);
    if (marker === "\\") {
      next += 1;
      continue;
    }
    if (marker === "+" && newRemaining > 0) {
      hunkLines.push({ kind: "added", content, newLine: newLine++ });
      newRemaining -= 1;
    } else if (marker === "-" && oldRemaining > 0) {
      hunkLines.push({ kind: "removed", content, oldLine: oldLine++ });
      oldRemaining -= 1;
    } else if (marker === " " && oldRemaining > 0 && newRemaining > 0) {
      hunkLines.push({ kind: "context", content, oldLine: oldLine++, newLine: newLine++ });
      oldRemaining -= 1;
      newRemaining -= 1;
    } else {
      return { problem: "Hunk lines do not match the declared line counts." };
    }
    next += 1;
  }
  while ((lines[next] ?? "").startsWith("\\")) next += 1;
  return { hunk: { oldStart, oldLines, newStart, newLines, lines: hunkLines }, next };
}

/** Returns the path without its prefix, undefined for /dev/null, or null when unsupported. */
function prefixedPath(raw: string, prefix: "a/" | "b/"): string | undefined | null {
  const value = unquote(raw.includes("\t") ? raw.slice(0, raw.indexOf("\t")) : raw);
  if (value === "/dev/null") return undefined;
  return value.startsWith(prefix) ? value.slice(2) : null;
}

function parseHeaderPaths(line: string): [string, string] | undefined {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith("\"")) {
    const first = readQuoted(rest);
    if (!first) return undefined;
    const second = rest.slice(first.length + 1);
    const newPath = second.startsWith("\"") ? unquote(second) : second;
    const oldPath = unquote(first);
    return oldPath.startsWith("a/") && newPath.startsWith("b/") ? [oldPath.slice(2), newPath.slice(2)] : undefined;
  }
  if ((rest.length - 5) % 2 !== 0) return undefined;
  const path = rest.slice(2, 2 + (rest.length - 5) / 2);
  return rest === `a/${path} b/${path}` ? [path, path] : undefined;
}

/**
 * Checks that the `diff --git` line names exactly `a/<oldPath>` and `b/<newPath>`, each either
 * verbatim or as a git-quoted string, so metadata cannot redirect a change to another path.
 */
function gitLineNames(rest: string, oldPath: string, newPath: string): boolean {
  const names = (text: string, expected: string) =>
    text === expected || (text.startsWith("\"") && readQuoted(text) === text && unquote(text) === expected);
  for (let i = rest.indexOf(" "); i !== -1; i = rest.indexOf(" ", i + 1)) {
    if (names(rest.slice(0, i), `a/${oldPath}`) && names(rest.slice(i + 1), `b/${newPath}`)) return true;
  }
  return false;
}

function readQuoted(value: string): string | undefined {
  for (let i = 1; i < value.length; i += 1) {
    if (value[i] === "\\") i += 1;
    else if (value[i] === "\"") return value.slice(0, i + 1);
  }
  return undefined;
}

const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "\"": 34, "\\": 92 };

/** Decodes git's C-style quoted path syntax, including octal UTF-8 byte escapes. */
function unquote(value: string): string {
  if (!(value.length >= 2 && value.startsWith("\"") && value.endsWith("\""))) return value;
  const bytes: number[] = [];
  const body = value.slice(1, -1);
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i] ?? "";
    if (char !== "\\") {
      const codePoint = String.fromCodePoint(body.codePointAt(i) ?? 0);
      bytes.push(...new TextEncoder().encode(codePoint));
      i += codePoint.length - 1;
      continue;
    }
    const next = body[i + 1] ?? "";
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
