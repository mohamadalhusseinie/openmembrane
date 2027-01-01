type Token =
  | { readonly kind: "literal"; readonly char: string }
  | { readonly kind: "one" }
  | { readonly kind: "star" }
  | { readonly kind: "globstar" }
  | { readonly kind: "directories" };

const maxPathLength = 256;
const cache = new Map<string, readonly Token[]>();

/**
 * Matches a repository-relative path against a snapshot glob. Patterns are anchored to the whole
 * path: `*` and `?` stay within one segment, `**` spans segments, and `**\/` may match no segment.
 * Matching simulates the pattern as a state set, so it runs in time linear in path length times
 * pattern length and cannot backtrack on PR-controlled paths.
 */
export function matchesPathPattern(path: string, pattern: string): boolean {
  let tokens = cache.get(pattern);
  if (!tokens) {
    tokens = tokenize(pattern);
    cache.set(pattern, tokens);
  }
  // A state is `index * 2 + inSegment`; `inSegment` is only used by `directories`, which is
  // inside a non-empty segment it has not yet closed with `/`.
  let states = closure(tokens, [0]);
  for (const char of path) {
    const next: number[] = [];
    for (const state of states) {
      const index = state >> 1;
      const token = tokens[index];
      if (!token) continue;
      const separator = char === "/";
      switch (token.kind) {
        case "literal":
          if (token.char === char) next.push((index + 1) * 2);
          break;
        case "one":
          if (!separator) next.push((index + 1) * 2);
          break;
        case "star":
          if (!separator) next.push(index * 2);
          break;
        case "globstar":
          next.push(index * 2);
          break;
        case "directories":
          if (separator) {
            if (state & 1) next.push(index * 2);
          } else {
            next.push(index * 2 + 1);
          }
          break;
      }
    }
    states = closure(tokens, next);
    if (states.size === 0) return false;
  }
  return states.has(tokens.length * 2);
}

export function matchesAnyPathPattern(path: string, patterns: readonly string[]): boolean {
  return patterns.length === 0 || patterns.some((pattern) => matchesPathPattern(path, pattern));
}

/** Explains why a string is not a valid repository-relative glob pattern. */
export function pathPatternProblem(path: string): string | undefined {
  if (path.length === 0 || path.length > maxPathLength) return `Path patterns must be 1-${maxPathLength} characters.`;
  if (path.includes("\\")) return "Path patterns must use forward slashes.";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "Path patterns must be repository-relative.";
  if (path.split("/").some((segment) => segment === ".." || segment === "." || segment === "")) {
    return "Path patterns must not contain empty, \".\" or \"..\" segments.";
  }
  return undefined;
}

/** Adds states reachable without consuming a character: `*`, `**`, and `**\/` may match nothing. */
function closure(tokens: readonly Token[], seeds: readonly number[]): Set<number> {
  const states = new Set<number>();
  const pending = [...seeds];
  while (pending.length > 0) {
    const state = pending.pop() as number;
    if (states.has(state)) continue;
    states.add(state);
    const token = tokens[state >> 1];
    if ((state & 1) === 0 && token && (token.kind === "star" || token.kind === "globstar" || token.kind === "directories")) {
      pending.push(((state >> 1) + 1) * 2);
    }
  }
  return states;
}

function tokenize(pattern: string): readonly Token[] {
  const chars = Array.from(pattern);
  const tokens: Token[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i] ?? "";
    if (char === "*" && chars[i + 1] === "*") {
      const atSegmentStart = i === 0 || chars[i - 1] === "/";
      if (atSegmentStart && chars[i + 2] === "/") {
        tokens.push({ kind: "directories" });
        i += 2;
      } else {
        tokens.push({ kind: "globstar" });
        i += 1;
      }
    } else if (char === "*") {
      tokens.push({ kind: "star" });
    } else if (char === "?") {
      tokens.push({ kind: "one" });
    } else {
      tokens.push({ kind: "literal", char });
    }
  }
  return tokens;
}
