import type { ChangedFile } from "./ChangeSet";

/** Shorter diff lines (braces, keywords) are too generic to identify quoted source. */
const minQuotedLineLength = 8;

/** Detects text that repeats a whole diff line, so reported text can stay source-free. */
export function diffLineQuoteDetector(files: readonly ChangedFile[]): (text: string) => boolean {
  return lineQuoteDetector(files.flatMap((file) => file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.content))));
}

export function lineQuoteDetector(contents: readonly string[]): (text: string) => boolean {
  const lines = [...new Set(contents.map((content) => content.trim()))]
    .filter((content) => content.length >= minQuotedLineLength);
  return (text) => lines.some((content) => text.includes(content));
}
