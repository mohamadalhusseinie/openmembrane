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

const secretPatterns: Array<{ type: string; pattern: RegExp }> = [
  {
    type: "private_key",
    pattern:
      /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY(?: BLOCK)?-----/gi
  },
  {
    // A key cut off before its END line, for example at a chunk boundary.
    type: "private_key",
    pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY(?: BLOCK)?-----(?:(?:\s|\\[nr])+[A-Za-z0-9+/]{32,}={0,2})+/gi
  },
  { type: "aws_access_key", pattern: /\bA[KS]IA[0-9A-Z]{16}\b/g },
  { type: "github_token", pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
  { type: "github_token", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { type: "gitlab_token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { type: "npm_token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { type: "slack_token", pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { type: "google_api_key", pattern: /\bAIza[A-Za-z0-9_-]{35}/g },
  { type: "openai_api_key", pattern: /\b(?:sk|sk-proj)-[A-Za-z0-9_-]{16,}\b/g },
  {
    type: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
  },
  {
    type: "database_url",
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s"'`<>]+/gi
  },
  {
    type: "env_secret",
    pattern:
      // The name may follow a prefix, as in DB_PASSWORD or AWS_SECRET_ACCESS_KEY.
      /(?<![A-Za-z0-9])(?:api[_-]?key|secret|token|password|passwd|pwd|client[_-]?secret|access[_-]?token|(?:secret[_-]?)?access[_-]?key|(?:secret|private)[_-]?key)\b["']?\s*[:=]\s*["']?[^"'\s]{8,}/gi
  }
];

export class SecretDetector {
  scan(text: string): SecretFinding[] {
    const findings: SecretFinding[] = [];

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
    const lowered = text.toLowerCase();
    return (
      this.containsSecret(text) ||
      this.containsSecret(lowered) ||
      /\[redacted:[^\]]+\]/i.test(text) ||
      secretPatterns.some(({ pattern }) => {
        const flags = pattern.flags.replace("g", "");
        const insensitive = new RegExp(pattern.source, flags.includes("i") ? flags : `${flags}i`);
        return insensitive.test(text) || insensitive.test(lowered);
      })
    );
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
