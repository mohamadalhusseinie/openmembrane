const cache = new Map<string, RegExp>();

/**
 * Matches a repository-relative path against a snapshot glob. Patterns are anchored to the whole
 * path: `*` and `?` stay within one segment, `**` spans segments, and `**\/` may match no segment.
 */
export function matchesPathPattern(path: string, pattern: string): boolean {
  let regex = cache.get(pattern);
  if (!regex) {
    regex = new RegExp(`^${globSource(pattern)}$`, "u");
    cache.set(pattern, regex);
  }
  return regex.test(path);
}

export function matchesAnyPathPattern(path: string, patterns: readonly string[]): boolean {
  return patterns.length === 0 || patterns.some((pattern) => matchesPathPattern(path, pattern));
}

function globSource(pattern: string): string {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i] ?? "";
    if (char === "*" && pattern[i + 1] === "*") {
      const atSegmentStart = i === 0 || pattern[i - 1] === "/";
      if (atSegmentStart && pattern[i + 2] === "/") {
        source += "(?:[^/]+/)*";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return source;
}
