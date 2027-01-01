import type { ChangedFile } from "./ChangeSet";

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Shorter diff lines (braces, keywords) are too generic to identify quoted source. */
const minQuotedLineLength = 8;

/** Detects text that repeats a whole diff line, so reported text can stay source-free. */
export function diffLineQuoteDetector(files: readonly ChangedFile[]): (text: string) => boolean {
  return lineQuoteDetector(files.flatMap((file) => file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.content))));
}

export function lineQuoteDetector(contents: readonly string[]): (text: string) => boolean {
  const lines = [...new Set(contents.map(normalize))]
    .filter((content) => content.length >= minQuotedLineLength);
  return (text) => {
    const normalized = normalize(text);
    return lines.some((content) => normalized.includes(content));
  };
}
