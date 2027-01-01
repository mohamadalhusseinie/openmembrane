export interface SecretFinding {
  type: string;
  match: string;
  start: number;
  end: number;
}

export interface RedactionResult {
  redactedText: string;
  findings: SecretFinding[];
}

const secretNames =
  "api[_-]?key|secret|token|password|passwd|pwd|client[_-]?secret|access[_-]?token|(?:secret[_-]?)?access[_-]?key|(?:secret|private)[_-]?key";
/**
 * A value that only names where the secret comes from, such as `${DB_PASSWORD}`. Anything next to it makes it a literal.
 * An empty default (`${NAME:-}`) or an error message (`${NAME:?message}`) is not a value either.
 * Without braces only the usual upper-case spelling counts, because a password may itself start with "$".
 */
const reference =
  "(?:\\$\\{[A-Za-z_][A-Za-z0-9_]*(?::?-|:?\\?[^}\\r\\n]{0,200})?\\}|\\$\\{\\{\\s*[A-Za-z_][A-Za-z0-9_.]*\\s*\\}\\}|process\\.env\\.[A-Za-z_][A-Za-z0-9_]*|\\$(?:[A-Z]+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+))";
const variableReference = new RegExp(`(?:(["'\`])${reference}\\1|${reference}["'\`]?)[.,;:)\\]}]*(?=\\s|$)`, "y");
/** Quoted values run to the closing quote, even on a later line, or to the end of the line when it is missing. */
const quotedValue = (quote: string): string =>
  `${quote}(?:\\\\.|[^${quote}\\s\\\\]){8,}(?:(?:\\\\[\\s\\S]|[^${quote}\\\\])*(?=${quote})|(?:\\\\.|[^${quote}\\\\\\r\\n])*)`;
// The name may follow a prefix, as in DB_PASSWORD or AWS_SECRET_ACCESS_KEY.
const secretAssignment = new RegExp(
  `(?<![A-Za-z0-9])(?:${secretNames})\\b["']?\\s*[:=]\\s*(${quotedValue('"')}|${quotedValue("'")}|["']?[^"'\\s]{8,})`,
  "gi"
);

const secretPatterns: Array<{ type: string; pattern: RegExp }> = [
  { type: "aws_access_key", pattern: /\bA[KS]IA[0-9A-Z]{16}\b/g },
  { type: "github_token", pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
  { type: "github_token", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { type: "gitlab_token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { type: "npm_token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { type: "slack_token", pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { type: "google_api_key", pattern: /\bAIza[A-Za-z0-9_-]{35}/g },
  { type: "openai_api_key", pattern: /\b(?:sk|sk-proj)-[A-Za-z0-9_-]{16,}\b/g },
  {
    type: "database_url",
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s"'`<>]+/gi
  }
];

function scanAssignments(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const assignment = new RegExp(secretAssignment);
  for (let match = assignment.exec(text); match; match = assignment.exec(text)) {
    const end = match.index + match[0].length;
    const valueStart = end - (match[1]?.length ?? 0);
    variableReference.lastIndex = valueStart;
    const accepted = variableReference.exec(text)?.[0];
    if (accepted !== undefined) {
      // The error message in ${NAME:?message} can still contain an assignment of its own.
      const message = accepted.indexOf("?") + 1;
      assignment.lastIndex = valueStart + (message || accepted.length);
      continue;
    }
    findings.push({ type: "env_secret", match: match[0], start: match.index, end });
  }
  return findings;
}

/** Checks each run of token characters once; one combined pattern would rescan the run from every "eyJ" in it. */
function scanJwts(text: string, anyCase = false): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const header = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{13,}(?=(\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}))/g;
  for (const run of text.matchAll(header)) {
    const offset = run[0].search(anyCase ? /\beyJ[A-Za-z0-9_-]{10,}/i : /\beyJ[A-Za-z0-9_-]{10,}/);
    if (offset < 0) continue;
    const start = run.index + offset;
    const end = run.index + run[0].length + (run[1]?.length ?? 0);
    findings.push({ type: "jwt", match: text.slice(start, end), start, end });
  }
  return findings;
}

const privateKeyDelimiter = /-----(BEGIN|END) (?:[A-Z]+ )?PRIVATE KEY(?: BLOCK)?-----/gi;

/** Finds private keys in one pass, including keys that were cut off before their END line. */
function scanPrivateKeys(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const add = (start: number, end: number): void => {
    findings.push({ type: "private_key", match: text.slice(start, end), start, end });
  };
  let open: RegExpExecArray[] = [];
  for (const delimiter of text.matchAll(privateKeyDelimiter)) {
    if (delimiter[1]?.toUpperCase() === "BEGIN") {
      open.push(delimiter);
    } else if (open[0]) {
      add(open[0].index, delimiter.index + delimiter[0].length);
      open = [];
    }
  }
  for (const [index, begin] of open.entries()) {
    const bodyStart = begin.index + begin[0].length;
    // Each body stops at the next header, so no part of the text is read twice.
    const length = keyBodyLength(text.slice(bodyStart, open[index + 1]?.index));
    if (length > 0) add(begin.index, bodyStart + length);
  }
  return findings;
}

/** Returns the length of the armored body, or 0 when prose follows the BEGIN line. */
function keyBodyLength(text: string): number {
  const separator = /(?:\s|\\[nr])+/y;
  const metadata = /[A-Za-z][A-Za-z-]*: [^\r\n\\]*/y;
  const encoded = /=?[A-Za-z0-9+/]+={0,2}/y;
  const lineEnd = /[ \t]*(?:[\r\n"'`]|\\[nr]|$)/y;
  const matchAt = (pattern: RegExp, position: number): string | undefined => {
    pattern.lastIndex = position;
    return pattern.exec(text)?.[0];
  };

  let end = 0;
  let position = 0;
  let sawFullLine = false;
  for (;;) {
    const gap = matchAt(separator, position);
    if (gap === undefined) return end;
    position += gap.length;
    const startsLine = /[\r\n\\]/.test(gap);
    const header = startsLine ? matchAt(metadata, position) : undefined;
    if (header !== undefined) {
      position += header.length;
      continue;
    }
    const data = matchAt(encoded, position);
    if (data === undefined) return end;
    position += data.length;
    const fullLine = data.length >= 32;
    const aloneOnLine = startsLine && matchAt(lineEnd, position) !== undefined;
    // Keys whose line breaks became spaces end in a short piece that must not be confused with prose.
    const encodedTail = sawFullLine && /[0-9+/=]|[a-z][A-Z]|[A-Z]{2}/.test(data);
    if (!fullLine && !aloneOnLine && !encodedTail) return end;
    sawFullLine ||= fullLine;
    end = position;
  }
}

export class SecretDetector {
  scan(text: string): SecretFinding[] {
    const findings = [...scanPrivateKeys(text), ...scanJwts(text), ...scanAssignments(text)];

    for (const { type, pattern } of secretPatterns) {
      const regex = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
      for (const match of text.matchAll(regex)) {
        if (match.index === undefined || !match[0]) {
          continue;
        }
        findings.push({
          type,
          match: match[0],
          start: match.index,
          end: match.index + match[0].length
        });
      }
    }

    return findings.sort((a, b) => a.start - b.start);
  }

  containsSecret(text: string): boolean {
    return this.scan(text).length > 0 || /\[REDACTED:[^\]]+\]/.test(text);
  }

  /** For values that may have been case-folded, which hides case-sensitive patterns such as AWS keys. */
  containsSecretInAnyCase(text: string): boolean {
    return (
      this.containsSecret(text) ||
      /\[redacted:[^\]]+\]/i.test(text) ||
      scanJwts(text, true).length > 0 ||
      secretPatterns.some(({ pattern }) => {
        const flags = pattern.flags.replace("g", "");
        const insensitive = new RegExp(pattern.source, flags.includes("i") ? flags : `${flags}i`);
        return insensitive.test(text);
      })
    );
  }

  /** For free text written to the audit log. What cannot be redacted precisely is left out. */
  redactForAudit(text: string): string {
    const { redactedText, findings } = this.redact(text);
    // Only what is outside the redacted spans is checked. Markers that were already in the text are not trusted.
    const kept: string[] = [];
    let cursor = 0;
    for (const { start, end } of findings) {
      if (start > cursor) kept.push(text.slice(cursor, start));
      cursor = Math.max(cursor, end);
    }
    kept.push(text.slice(cursor));
    return this.containsSecretInAnyCase(kept.join("\n")) ? "[REDACTED]" : redactedText;
  }

  redact(text: string): RedactionResult {
    const findings = this.scan(text);
    if (findings.length === 0) {
      return { redactedText: text, findings };
    }

    const parts: string[] = [];
    let cursor = 0;

    for (const finding of findings) {
      if (finding.start < cursor) {
        // Overlapping findings are redacted as one span, or the rest of the longer one would remain.
        cursor = Math.max(cursor, finding.end);
        continue;
      }
      parts.push(text.slice(cursor, finding.start));
      parts.push(`[REDACTED:${finding.type}]`);
      cursor = finding.end;
    }

    parts.push(text.slice(cursor));
    return {
      redactedText: parts.join(""),
      findings
    };
  }
}
