import { OpenMembraneError } from "../errors/OpenMembraneError";

const DEFAULT_MAX_CHUNK_CHARACTERS = 50_000;

export function chunkTranscript(text: string, maxChunkCharacters?: number, preserveFormatting = false): string[] {
  const maxSize = maxChunkCharacters ?? DEFAULT_MAX_CHUNK_CHARACTERS;
  if (preserveFormatting && (!Number.isSafeInteger(maxSize) || maxSize < 1)) {
    throw new OpenMembraneError({ code: "EXTRACTION_CONFIG_ERROR", message: "Repository chunk size must be a positive safe integer." });
  }

  if (!text.trim()) {
    return [];
  }

  if (text.length <= maxSize) {
    return [text];
  }

  if (preserveFormatting) {
    const chunks: string[] = [];
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(offset + maxSize, text.length);
      if (end < text.length) {
        const newline = text.lastIndexOf("\n", end - 1);
        if (newline >= offset) end = newline + 1;
      }
      chunks.push(text.slice(offset, end));
      offset = end;
    }
    return chunks;
  }

  // Split on paragraph boundaries (double newline)
  const paragraphs = text.split(/\n\n+/);
  const chunks: string[] = [];
  let current = "";

  for (const paragraph of paragraphs) {
    // If a single paragraph exceeds maxSize, split it by single newlines
    if (paragraph.length > maxSize) {
      if (current.trim()) {
        chunks.push(current.trim());
        current = "";
      }
      // Split the large paragraph by lines
      const lines = paragraph.split(/\n/);
      for (const line of lines) {
        // Hard-split oversized single lines that exceed maxSize
        if (line.length > maxSize) {
          if (current.trim()) {
            chunks.push(current.trim());
            current = "";
          }
          for (let offset = 0; offset < line.length; offset += maxSize) {
            chunks.push(line.slice(offset, offset + maxSize));
          }
          continue;
        }
        if (current.length + line.length + 1 > maxSize && current.trim()) {
          chunks.push(current.trim());
          current = "";
        }
        current += (current ? "\n" : "") + line;
      }
      continue;
    }

    const separator = current ? "\n\n" : "";
    if (current.length + separator.length + paragraph.length > maxSize) {
      if (current.trim()) {
        chunks.push(current.trim());
      }
      current = paragraph;
    } else {
      current += separator + paragraph;
    }
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }

  return chunks;
}
