import { formatResult } from "./formatters";
import type { OutputFormat } from "./parseArgs";

const unsafe = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g;

/**
 * Paths, refs, and recorded reasons are free text, so line breaks, terminal or bidi controls, and the "##[" that
 * starts a GitHub Actions command must not reach a log.
 */
export function printable(line: string): string {
  return line.replace(unsafe, " ").replaceAll("##[", "## [");
}

export function formatSafely(value: unknown, format: OutputFormat): string {
  const text = formatResult(value, format);
  if (format === "text") return text.split("\n").map(printable).join("\n");
  // Inside JSON, all of them can be escaped without changing the value.
  return text.replaceAll("##[", "##\\u005b")
    .replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
