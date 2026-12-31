import type { DiffHunk } from "./ChangeSet";

/** An import whose module specifier is on an added line. */
export interface ImportReference {
  /** Undefined when the module name is computed or written with escapes. */
  specifier?: string;
  /** Head line of the specifier. */
  line: number;
  /** False when the diff does not show whether this text is really an import. */
  certain: boolean;
}

/** Meaning of a `/`; `unsure` when the visible tokens do not decide it. */
type Slash = "regex" | "division" | "unsure";

interface Token {
  kind: "word" | "string" | "template" | "regex" | "punctuation";
  text: string;
  /** Offset in the scanned text. */
  at: number;
  line: number;
  /** The literal has escapes or substitutions, so `text` is not its value. */
  computed?: boolean;
  /** What a `/` directly after this token means. */
  slash: Slash;
}

type Start = "code" | "comment" | "template";

interface Lexed {
  tokens: Token[];
  /** A comment end without a visible start. */
  strayCommentEnd: boolean;
  /** A template that spans lines or never ends, so its backticks may be paired the other way round. */
  openEndedTemplate: boolean;
  /** A `/` that could start a regex or divide, so the text after it has two readings. */
  unsureSlash: boolean;
}

interface Found {
  at: number;
  line: number;
  specifier?: string;
  certain: boolean;
}

const wordPattern = /(?:[\w$]|[^\x00-\x7f\s])+/y;
const spacePattern = /\s+/y;
const openers = new Set(["(", "[", "{", "${"]);
/** Words whose parenthesized head is followed by a statement rather than an operator. */
const controlKeywords = new Set(["if", "while", "for", "with"]);
const closers = new Set([")", "]", "}"]);
/** Words an expression can follow, so a `/` starts a regex and a call is not a declaration or prose. */
const expressionKeywords = new Set([
  "await", "case", "default", "delete", "do", "else", "extends", "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield"
]);

/**
 * Finds imports on the added lines of one JavaScript or TypeScript hunk by lexing its head side.
 * Nothing is executed or resolved. A hunk may start inside a comment or template literal; when its
 * text suggests that, it is also read that way, as is a `/` that may start a regex or divide.
 * Imports not found in every reading are uncertain.
 */
export function scanHunkImports(hunk: DiffHunk): ImportReference[] {
  const lines = hunk.lines.filter((line) => line.kind !== "removed");
  if (!lines.some((line) => line.kind === "added")) return [];
  const text = lines.map((line) => line.content).join("\n");
  const atFileStart = hunk.newStart === 1;

  const readings: Found[][] = [];
  const read = (start: Start, completeStart: boolean): Lexed[] => {
    const lexed = [lex(text, start, "division")];
    if (lexed[0]?.unsureSlash) lexed.push(lex(text, start, "regex"));
    readings.push(...lexed.map(({ tokens }) => findImports(tokens, completeStart)));
    return lexed;
  };
  const code = read("code", atFileStart);
  if (!atFileStart) {
    const openEndedTemplate = code.some((lexed) => lexed.openEndedTemplate);
    if (code.some((lexed) => lexed.strayCommentEnd) || (openEndedTemplate && endsCommentFirst(text))) read("comment", true);
    if (openEndedTemplate) read("template", true);
  }

  const merged = new Map<number, { found: Found; count: number; certain: boolean }>();
  for (const found of readings.flat()) {
    const entry = merged.get(found.at) ?? { found, count: 0, certain: true };
    entry.count += 1;
    entry.certain &&= found.certain;
    merged.set(found.at, entry);
  }
  const references: ImportReference[] = [];
  for (const { found, count, certain } of merged.values()) {
    const line = lines[found.line];
    if (line?.kind !== "added" || line.newLine === undefined) continue;
    references.push({
      ...(found.specifier === undefined ? {} : { specifier: found.specifier }),
      line: line.newLine,
      certain: certain && count === readings.length
    });
  }
  return references;
}

function endsCommentFirst(text: string): boolean {
  const end = text.indexOf("*/");
  const start = text.indexOf("/*");
  return end !== -1 && (start === -1 || end < start);
}

function lex(text: string, start: Start, unsureSlashAs: "regex" | "division"): Lexed {
  const result: Lexed = { tokens: [], strayCommentEnd: false, openEndedTemplate: false, unsureSlash: false };
  const { tokens } = result;
  const braces: string[] = [];
  /** What a `/` means after the parenthesis closing each open one. */
  const parentheses: Slash[] = [];
  /** Offset up to which an opening delimiter is known to be unterminated; keeps rescanning linear. */
  const unterminated = new Map<string, number>();
  let at = 0;
  let line = 0;

  const advance = (end: number) => {
    for (; at < end; at += 1) if (text[at] === "\n") line += 1;
  };
  const push = (kind: Token["kind"], value: string, end: number, computed = false) => {
    const token: Token = { kind, text: value, at, line, slash: "division", ...(computed ? { computed } : {}) };
    if (kind === "punctuation" && value === "(") parentheses.push(opensControlHead(tokens) ? "regex" : "division");
    token.slash = kind === "punctuation" && value === ")" ? parentheses.pop() ?? "unsure" : slashAfter(token, tokens);
    tokens.push(token);
    advance(end);
  };
  /** Resolves a `/`, noting when both readings are possible. */
  const startsRegex = (): boolean => {
    const slash = tokens[tokens.length - 1]?.slash ?? "unsure";
    if (slash !== "unsure") return slash === "regex";
    if (!result.unsureSlash && at >= (unterminated.get("/") ?? 0)) result.unsureSlash = literalEnd(text, at).closed;
    return unsureSlashAs === "regex";
  };
  /** Consumes template text from `from` up to its closing backtick or next substitution. */
  const template = (from: number, opening: boolean) => {
    let end = from;
    let escaped = false;
    while (end < text.length && text[end] !== "`" && !(text[end] === "$" && text[end + 1] === "{")) {
      if (text[end] === "\\") {
        escaped = true;
        end += 1;
      }
      end += 1;
    }
    end = Math.min(end, text.length);
    const closed = text[end] === "`";
    const value = text.slice(from, end);
    if (!closed && end >= text.length) result.openEndedTemplate = true;
    if (value.includes("\n")) result.openEndedTemplate = true;
    if (opening) push("template", value, closed ? end + 1 : end, escaped || !closed);
    else advance(closed ? end + 1 : end);
    if (!closed && end < text.length) {
      braces.push("${");
      push("punctuation", "${", end + 2);
    }
  };

  if (start === "comment") {
    const end = text.indexOf("*/");
    advance(end === -1 ? text.length : end + 2);
  } else if (start === "template") {
    template(0, false);
  } else if (text.startsWith("#!")) {
    advance(lineEnd(text, 0));
  }

  while (at < text.length) {
    const char = text[at] ?? "";
    const space = matchAt(spacePattern, text, at);
    if (space) {
      advance(at + space.length);
      continue;
    }
    const word = matchAt(wordPattern, text, at);
    if (word) {
      push("word", word, at + word.length);
      continue;
    }
    if (text.startsWith("//", at)) {
      advance(lineEnd(text, at));
      continue;
    }
    if (text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2);
      advance(end === -1 ? text.length : end + 2);
      continue;
    }
    if (text.startsWith("*/", at)) {
      result.strayCommentEnd = true;
      push("punctuation", "*/", at + 2);
      continue;
    }
    if (char === "`") {
      template(at + 1, true);
      continue;
    }
    const literal = char === "\"" || char === "'" || (char === "/" && startsRegex());
    if (literal && at >= (unterminated.get(char) ?? 0)) {
      const { end, closed } = literalEnd(text, at);
      if (closed) {
        const value = text.slice(at + 1, end - 1);
        push(char === "/" ? "regex" : "string", value, end, value.includes("\\"));
        continue;
      }
      unterminated.set(char, end);
    }
    if (char === "{") braces.push(char);
    if (char === "}" && braces.pop() === "${") {
      push("punctuation", char, at + 1);
      const end = tokens[tokens.length - 1];
      if (end) end.slash = "division";
      template(at, false);
      continue;
    }
    const long = ["...", "?.", "=>"].find((item) => text.startsWith(item, at));
    push("punctuation", long ?? char, at + (long ?? char).length);
  }
  return result;
}

/** End of a quoted string or regex literal, which stops at the end of its line unless continued with `\`. */
function literalEnd(text: string, at: number): { end: number; closed: boolean } {
  const delimiter = text[at];
  let inClass = false;
  let index = at + 1;
  for (; index < text.length && text[index] !== "\n"; index += 1) {
    const char = text[index];
    if (char === "\\") index += 1;
    else if (delimiter === "/" && char === "[") inClass = true;
    else if (delimiter === "/" && char === "]") inClass = false;
    else if (char === delimiter && !inClass) return { end: index + 1, closed: true };
  }
  return { end: Math.min(index, text.length), closed: false };
}

/** What a `/` means after `token`, which follows `tokens`. Closing parentheses are resolved by the lexer. */
function slashAfter(token: Token, tokens: readonly Token[]): Slash {
  const previous = tokens[tokens.length - 1];
  if (token.kind === "word") return expressionKeywords.has(token.text) && !isPunctuation(previous, ".", "?.", "#") ? "regex" : "division";
  if (token.kind !== "punctuation") return "division";
  const adjacent = previous !== undefined && previous.at + previous.text.length === token.at;
  switch (token.text) {
    case "]":
    case "<": // JSX closing tag
      return "division";
    case "}":
      return "unsure"; // end of a block or of an object
    case "+":
    case "-":
      return adjacent && isPunctuation(previous, token.text) ? "division" : "regex";
    case "!": // TypeScript non-null assertion or negation
      return previous !== undefined && previous.line === token.line ? previous.slash : "regex";
    default:
      return "regex";
  }
}

/** Whether a parenthesis after `tokens` opens the head of `if`, `while`, `for` or `with`. */
function opensControlHead(tokens: readonly Token[]): boolean {
  const last = tokens.length - 1;
  const index = isWord(tokens[last], "await") && isWord(tokens[last - 1], "for") ? last - 1 : last;
  const word = tokens[index];
  return word?.kind === "word" && controlKeywords.has(word.text) && !isPunctuation(tokens[index - 1], ".", "?.", "#");
}

function lineEnd(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end === -1 ? text.length : end;
}

function matchAt(pattern: RegExp, text: string, at: number): string | undefined {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}

/**
 * Lines outside a hunk are unchanged, so an import whose specifier lies beyond the hunk is not new
 * and is ignored; one whose beginning lies before the hunk is recognized from its visible tail.
 */
function findImports(tokens: readonly Token[], completeStart: boolean): Found[] {
  const found: Found[] = [];
  const claimed = new Set<number>();
  const { depths, partners } = matchBrackets(tokens);
  const report = (index: number, certain: boolean, resolved = true) => {
    const token = tokens[index];
    if (!token) return;
    claimed.add(index);
    found.push({ at: token.at, line: token.line, certain, ...(resolved && !token.computed ? { specifier: token.text } : {}) });
  };

  tokens.forEach((token, index) => {
    if (token.kind !== "word") return;
    const previous = tokens[index - 1];
    if (isPunctuation(previous, ".", "?.", "#")) return;
    const next = tokens[index + 1];
    const sameLine = previous !== undefined && previous.line === token.line;

    const open = token.text === "require" && isPunctuation(next, "?.") ? index + 2 : index + 1;
    if ((token.text === "import" || token.text === "require") && isPunctuation(tokens[open], "(")) {
      const argument = tokens[open + 1];
      if (!argument || isPunctuation(argument, ")")) return;
      const after = tokens[open + 2];
      const certain = !isPunctuation(previous, ">")
        && !(sameLine && previous.kind === "word" && !expressionKeywords.has(previous.text));
      if ((argument.kind === "string" || argument.kind === "template") && (!after || isPunctuation(after, ")", ","))) {
        report(open + 1, certain && after !== undefined);
      } else if (!isDeclaration(tokens, open, partners)) {
        report(open + 1, false, false);
      }
      return;
    }

    if (token.text === "import" || token.text === "export") {
      const specifier = token.text === "import" ? importSpecifier(tokens, index) : exportSpecifier(tokens, index);
      if (specifier === undefined) return;
      const startsStatement = !isPunctuation(previous, ">") && (!sameLine || isPunctuation(previous, ";", "}"));
      report(specifier, startsStatement && depths[index] === 0);
      return;
    }

    if (token.text === "from" && next?.kind === "string" && !claimed.has(index + 1)) {
      report(index + 1, !completeStart && isPunctuation(previous, "}") && partners[index - 1] === undefined);
    }
  });

  // `import x from` or `require(` may precede the hunk, leaving only the module name visible.
  const first = tokens[0];
  if (!completeStart && first?.kind === "string") {
    const second = tokens[1];
    if (!second || second.line > first.line || isPunctuation(second, ";", ")")) report(0, false);
  }
  return found;
}

/** `import(path: string)` and `require(id) {` declare a function of that name instead of calling it. */
function isDeclaration(tokens: readonly Token[], open: number, partners: readonly (number | undefined)[]): boolean {
  if (tokens[open + 1]?.kind === "word") {
    const after = tokens[open + 2];
    if (isPunctuation(after, ":") || (isPunctuation(after, "?") && isPunctuation(tokens[open + 3], ":"))) return true;
  }
  const close = partners[open];
  if (close === undefined) return false;
  const body = tokens[close + 1];
  return isPunctuation(body, "{") && body?.line === tokens[close]?.line;
}

/** Index of the specifier of a static `import` statement, or undefined when it is something else. */
function importSpecifier(tokens: readonly Token[], index: number): number | undefined {
  if (tokens[index + 1]?.kind === "string") return index + 1;
  let inBraces = false;
  for (let i = index + 1; i < tokens.length; i += 1) {
    const token = tokens[i] as Token;
    if (inBraces) {
      if (isPunctuation(token, "}")) inBraces = false;
      else if (token.kind !== "word" && token.kind !== "string" && !isPunctuation(token, ",")) return undefined;
    } else if (isPunctuation(token, "{")) {
      inBraces = true;
    } else if (token.kind === "word") {
      if (token.text === "import" || token.text === "export") return undefined;
      if (token.text === "from" && tokens[i + 1]?.kind === "string") return i + 1;
    } else if (!isPunctuation(token, ",", "*") || (i === index + 1 && isPunctuation(token, ","))) {
      return undefined;
    }
  }
  return undefined;
}

/** Index of the specifier of `export * from` or `export { … } from`, or undefined for a local export. */
function exportSpecifier(tokens: readonly Token[], index: number): number | undefined {
  let i = index + 1;
  if (isWord(tokens[i], "type")) i += 1;
  if (isPunctuation(tokens[i], "*")) {
    i += isWord(tokens[i + 1], "as") ? 3 : 1;
  } else if (isPunctuation(tokens[i], "{")) {
    i += 1;
    while (i < tokens.length && !isPunctuation(tokens[i], "}")) {
      if (isPunctuation(tokens[i], "{")) return undefined;
      i += 1;
    }
    i += 1;
  } else {
    return undefined;
  }
  return isWord(tokens[i], "from") && tokens[i + 1]?.kind === "string" ? i + 1 : undefined;
}

function matchBrackets(tokens: readonly Token[]): { depths: number[]; partners: (number | undefined)[] } {
  const depths: number[] = [];
  const partners: (number | undefined)[] = new Array<number | undefined>(tokens.length).fill(undefined);
  const open: number[] = [];
  tokens.forEach((token, index) => {
    if (token.kind === "punctuation" && closers.has(token.text)) {
      const partner = open.pop();
      if (partner !== undefined) {
        partners[partner] = index;
        partners[index] = partner;
      }
    }
    depths.push(open.length);
    if (token.kind === "punctuation" && openers.has(token.text)) open.push(index);
  });
  return { depths, partners };
}

function isPunctuation(token: Token | undefined, ...texts: string[]): boolean {
  return token?.kind === "punctuation" && texts.includes(token.text);
}

function isWord(token: Token | undefined, text: string): boolean {
  return token?.kind === "word" && token.text === text;
}
