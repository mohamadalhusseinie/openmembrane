/**
 * Provider-neutral description of a proposed change: what a pull request (or any base..head
 * comparison) changes, normalized so evaluators never depend on a hosting provider's API shape.
 */
export const changedFileStatuses = ["added", "modified", "deleted", "renamed", "copied"] as const;
export type ChangedFileStatus = (typeof changedFileStatuses)[number];

export const diffLineKinds = ["added", "removed", "context"] as const;
export type DiffLineKind = (typeof diffLineKinds)[number];

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  /** Line number in the base file; present for removed and context lines. */
  oldLine?: number;
  /** Line number in the head file; present for added and context lines. */
  newLine?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface ChangedFile {
  /** Repository-relative head path using `/`; the base path for deleted files. */
  path: string;
  /** Base path for renamed or copied files. */
  previousPath?: string;
  status: ChangedFileStatus;
  /** Content is not available as text; hunks must be empty. */
  binary?: boolean;
  /** Generated output (for example lock files or build artifacts) marked by the caller. */
  generated?: boolean;
  /**
   * Asserts that the file's text did not change (a mode-only change, a pure rename or copy, or a new
   * empty file). Without it, a non-deleted text file with no hunks is treated as an omitted patch.
   */
  noTextChanges?: boolean;
  hunks: DiffHunk[];
}

export interface ChangeSet {
  /** Opaque base revision identifier (for example a commit SHA). */
  baseRevision: string;
  /** Opaque head revision identifier. */
  headRevision: string;
  files: ChangedFile[];
}

export interface ChangeSetIssue {
  path: string;
  message: string;
}

export type ChangeSetValidation =
  | { ok: true; changeSet: ChangeSet }
  | { ok: false; issues: ChangeSetIssue[] };

export const MAX_REVISION_LENGTH = 256;
const maxPathLength = 4096;

/**
 * Validates an untrusted change set. Inconsistent hunks or line numbers are rejected rather than
 * repaired, so evaluators never report coordinates that do not exist in the diff.
 */
export function validateChangeSet(value: unknown): ChangeSetValidation {
  const issues: ChangeSetIssue[] = [];
  if (!isRecord(value)) return { ok: false, issues: [{ path: "$", message: "The change set must be an object." }] };
  checkRevision(issues, value.baseRevision, "$.baseRevision");
  checkRevision(issues, value.headRevision, "$.headRevision");
  if (!Array.isArray(value.files)) {
    issues.push({ path: "$.files", message: "files must be an array." });
    return { ok: false, issues };
  }
  const seen = new Set<string>();
  value.files.forEach((file: unknown, index: number) => {
    const path = `$.files[${index}]`;
    validateFile(issues, file, path);
    if (isRecord(file) && typeof file.path === "string") {
      if (seen.has(file.path)) issues.push({ path: `${path}.path`, message: `Duplicate changed path ${file.path}.` });
      seen.add(file.path);
    }
  });
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, changeSet: value as unknown as ChangeSet };
}

function validateFile(issues: ChangeSetIssue[], raw: unknown, path: string): void {
  if (!isRecord(raw)) {
    issues.push({ path, message: "Each changed file must be an object." });
    return;
  }
  const pathProblem = repositoryPathProblem(raw.path);
  if (pathProblem) issues.push({ path: `${path}.path`, message: pathProblem });
  if (!includes(changedFileStatuses, raw.status)) {
    issues.push({ path: `${path}.status`, message: `status must be one of: ${changedFileStatuses.join(", ")}.` });
  }
  const needsPrevious = raw.status === "renamed" || raw.status === "copied";
  if (needsPrevious) {
    const previousProblem = repositoryPathProblem(raw.previousPath);
    if (previousProblem) issues.push({ path: `${path}.previousPath`, message: previousProblem });
  } else if (raw.previousPath !== undefined) {
    issues.push({ path: `${path}.previousPath`, message: "previousPath is only allowed for renamed or copied files." });
  }
  if (raw.binary !== undefined && typeof raw.binary !== "boolean") issues.push({ path: `${path}.binary`, message: "binary must be a boolean." });
  if (raw.generated !== undefined && typeof raw.generated !== "boolean") issues.push({ path: `${path}.generated`, message: "generated must be a boolean." });
  if (!Array.isArray(raw.hunks)) {
    issues.push({ path: `${path}.hunks`, message: "hunks must be an array." });
    return;
  }
  if (raw.binary === true && raw.hunks.length > 0) issues.push({ path: `${path}.hunks`, message: "Binary files must not carry text hunks." });
  if (raw.noTextChanges !== undefined) {
    if (typeof raw.noTextChanges !== "boolean") {
      issues.push({ path: `${path}.noTextChanges`, message: "noTextChanges must be a boolean." });
    } else if (raw.noTextChanges && (raw.hunks.length > 0 || raw.binary === true || raw.status === "deleted")) {
      issues.push({ path: `${path}.noTextChanges`, message: "noTextChanges is only allowed for non-deleted text files without hunks." });
    }
  }
  raw.hunks.forEach((hunk: unknown, index: number) => validateHunk(issues, hunk, `${path}.hunks[${index}]`, raw.status));
  validateHunkOrder(issues, raw.hunks, path);
}

/**
 * Hunks must be ordered, must not overlap on either side, and must leave equal unchanged gaps on
 * both sides (including the prefix before the first hunk), since unchanged lines exist on both
 * sides. A zero-length side starts after its `start` line, so its span begins at `start + 1`.
 */
function validateHunkOrder(issues: ChangeSetIssue[], hunks: unknown[], path: string): void {
  const spans = hunks.map((hunk) => {
    if (!isRecord(hunk)) return undefined;
    const { oldStart, oldLines, newStart, newLines } = hunk;
    if (!isNonNegativeInteger(oldStart) || !isNonNegativeInteger(oldLines) || !isNonNegativeInteger(newStart) || !isNonNegativeInteger(newLines)) return undefined;
    const span = (start: number, count: number) => {
      const begin = count === 0 ? start + 1 : start;
      return { begin, end: begin + count };
    };
    return { old: span(oldStart, oldLines), new: span(newStart, newLines) };
  });
  const origin = { old: { end: 1 }, new: { end: 1 } };
  for (let index = 0; index < spans.length; index += 1) {
    const previous = index === 0 ? origin : spans[index - 1];
    const current = spans[index];
    if (!previous || !current) continue;
    if (current.old.begin < previous.old.end || current.new.begin < previous.new.end) {
      issues.push({ path: `${path}.hunks[${index}]`, message: "Hunks must be ordered and must not overlap." });
    } else if (current.old.begin - previous.old.end !== current.new.begin - previous.new.end) {
      issues.push({ path: `${path}.hunks[${index}]`, message: "Unchanged lines before a hunk must be equal on both sides." });
    }
  }
}

function validateHunk(issues: ChangeSetIssue[], raw: unknown, path: string, status: unknown): void {
  if (!isRecord(raw)) {
    issues.push({ path, message: "Each hunk must be an object." });
    return;
  }
  const { oldStart, oldLines, newStart, newLines, lines } = raw;
  for (const [key, value] of Object.entries({ oldStart, oldLines, newStart, newLines })) {
    if (!isNonNegativeInteger(value)) issues.push({ path: `${path}.${key}`, message: `${key} must be a non-negative integer.` });
  }
  if (!Array.isArray(lines)) {
    issues.push({ path: `${path}.lines`, message: "lines must be an array." });
    return;
  }
  if (!isNonNegativeInteger(oldStart) || !isNonNegativeInteger(oldLines) || !isNonNegativeInteger(newStart) || !isNonNegativeInteger(newLines)) return;
  if (oldLines > 0 && oldStart < 1) issues.push({ path: `${path}.oldStart`, message: "oldStart must be at least 1 when the hunk has base lines." });
  if (newLines > 0 && newStart < 1) issues.push({ path: `${path}.newStart`, message: "newStart must be at least 1 when the hunk has head lines." });
  if (!Number.isSafeInteger(oldStart + oldLines) || !Number.isSafeInteger(newStart + newLines)) {
    issues.push({ path, message: "Hunk ranges must stay within safe integer line numbers." });
  }
  if (status === "added" && (oldLines !== 0 || oldStart !== 0)) issues.push({ path: `${path}.oldLines`, message: "Added files cannot have base lines; oldStart and oldLines must be 0." });
  if (status === "deleted" && (newLines !== 0 || newStart !== 0)) issues.push({ path: `${path}.newLines`, message: "Deleted files cannot have head lines; newStart and newLines must be 0." });

  let oldLine = oldStart;
  let newLine = newStart;
  let oldCount = 0;
  let newCount = 0;
  lines.forEach((line: unknown, index: number) => {
    const linePath = `${path}.lines[${index}]`;
    if (!isRecord(line) || !includes(diffLineKinds, line.kind) || typeof line.content !== "string") {
      issues.push({ path: linePath, message: "Each line needs a kind (added, removed, context) and string content." });
      return;
    }
    if (/[\r\n]/.test(line.content)) issues.push({ path: `${linePath}.content`, message: "Line content must not contain line breaks." });
    const touchesOld = line.kind !== "added";
    const touchesNew = line.kind !== "removed";
    checkLineNumber(issues, line.oldLine, touchesOld ? oldLine : undefined, `${linePath}.oldLine`);
    checkLineNumber(issues, line.newLine, touchesNew ? newLine : undefined, `${linePath}.newLine`);
    if (touchesOld) {
      oldLine += 1;
      oldCount += 1;
    }
    if (touchesNew) {
      newLine += 1;
      newCount += 1;
    }
  });
  if (oldCount !== oldLines || newCount !== newLines) {
    issues.push({ path, message: `Hunk header counts (-${oldLines} +${newLines}) do not match its lines (-${oldCount} +${newCount}).` });
  }
  if (!lines.some((line: unknown) => isRecord(line) && (line.kind === "added" || line.kind === "removed"))) {
    issues.push({ path, message: "Hunks must contain at least one added or removed line." });
  }
}

function checkLineNumber(issues: ChangeSetIssue[], actual: unknown, expected: number | undefined, path: string): void {
  if (expected === undefined) {
    if (actual !== undefined) issues.push({ path, message: "This line kind must not carry a line number for that side." });
  } else if (actual !== expected) {
    issues.push({ path, message: `Expected line number ${expected}.` });
  }
}

function checkRevision(issues: ChangeSetIssue[], value: unknown, path: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_REVISION_LENGTH || /\s/.test(value)) {
    issues.push({ path, message: `Revisions must be non-empty identifiers of at most ${MAX_REVISION_LENGTH} characters without whitespace.` });
  }
}

export function repositoryPathProblem(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > maxPathLength) return `Paths must be 1-${maxPathLength} character strings.`;
  if (value.includes("\\")) return "Paths must use forward slashes.";
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return "Paths must be repository-relative.";
  if (value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "Paths must not contain empty, \".\" or \"..\" segments.";
  }
  if (/[\u0000-\u001f]/.test(value)) return "Paths must not contain control characters.";
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}
