/**
 * Lexical normalization shared by candidate admission (`searchEntries`) and
 * reranking (`scoreEntry`), so both stages agree on what counts as a match.
 */

export interface LexicalTerm {
  /** Keys of the whole token; compound parts are joined with `-`. */
  readonly wholes: readonly string[];
  /** Keys of each `-` / `_` compound part; a single element for simple tokens. */
  readonly parts: readonly (readonly string[])[];
}

/** Scripts written without spaces between words. */
const unspaced =
  "[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}]";
const unspacedRun = new RegExp(`${unspaced}+`, "gu");
/** A complete run that `-` or `_` does not join to a neighbouring word. */
const standaloneUnspacedRun = new RegExp(
  `(?<!${unspaced})(?<![\\p{L}\\p{M}\\p{N}][-_]+)${unspaced}+(?!${unspaced})(?![-_]+[\\p{L}\\p{N}])`,
  "gu",
);

/**
 * Function words that carry no topic. "don", "s", and similar are what remains
 * of contractions after punctuation is removed.
 */
const stopWords: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "could", "did", "do", "does",
  "for", "from", "had", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its", "me",
  "my", "not", "of", "on", "or", "our", "should", "so", "that", "the", "their", "them", "then",
  "there", "these", "they", "this", "those", "to", "us", "was", "we", "were", "what", "when",
  "where", "which", "who", "why", "will", "with", "would", "you", "your",
  "don", "doesn", "isn", "ll", "re", "s", "t", "ve",
]);

/** Words whose ending only looks like an inflection. */
const uninflectedWords: ReadonlySet<string> = new Set(["alias", "canvas", "embed", "redis"]);

/**
 * Tokenize a string into lowercase Unicode letter/number tokens.
 * `-` and `_` stay inside tokens; `toLexicalTerm` exposes the compound parts.
 * Runs in unspaced scripts become overlapping character pairs, since they have
 * no word boundaries to split on. A run inside a compound (`ci-テスト`) stays in
 * its token, so the compound still has to match in full.
 */
export function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}_-]/gu, " ")
    .replace(standaloneUnspacedRun, spacedPairs)
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token));
}

export function toLexicalTerm(token: string): LexicalTerm {
  const parts = splitCompound(token).map(inflectionKeys);
  const wholes = [parts.map((keys) => keys[0]), parts.map((keys) => keys.at(-1))].map((keys) => keys.join("-"));
  return { wholes: [...new Set(wholes)], parts };
}

/** Collect every matchable form of the given terms: whole tokens and compound parts. */
export function lexicalForms(terms: readonly LexicalTerm[]): Set<string> {
  return new Set(terms.flatMap((term) => [...term.wholes, ...term.parts.flat()]));
}

/**
 * Match a query term against the forms of a text. A query compound matches as a
 * whole or when all of its parts occur; a single shared part is not enough,
 * otherwise `project-b-exclusive` would match every `project_fact`.
 */
export function matchesLexicalForms(forms: ReadonlySet<string>, term: LexicalTerm): boolean {
  return matchesWhole(forms, term) || term.parts.every((keys) => keys.some((key) => forms.has(key)));
}

/** Match a query term as a whole, without combining separate compound parts. */
export function matchesWhole(forms: ReadonlySet<string>, term: LexicalTerm): boolean {
  return term.wholes.some((whole) => forms.has(whole));
}

/**
 * Query terms used to admit candidates. Stop words are ignored unless the query
 * contains nothing else.
 */
export function admissionTerms(query: string): LexicalTerm[] {
  const tokens = tokenize(query);
  const topical = tokens.filter((token) => !splitCompound(token).every((part) => stopWords.has(part)));
  return (topical.length > 0 ? topical : tokens).map(toLexicalTerm);
}

function splitCompound(token: string): string[] {
  return token.replace(unspacedRun, spacedPairs).split(/[-_\s]+/).filter(Boolean);
}

function spacedPairs(run: string): string {
  return ` ${characterPairs(run).join(" ")} `;
}

function characterPairs(run: string): string[] {
  const characters = [...run];
  if (characters.length < 2) return characters;
  return characters.slice(1).map((character, index) => `${characters[index]}${character}`);
}

/**
 * Possible base forms of an English word. Plural, `-ing`, and `-ed` endings do
 * not reveal whether the base had a silent `e` or a doubled consonant, so an
 * inflected word may give several keys (`caching`: `cach`, `cache`). A word
 * without such an ending keeps its spelling, so `stripe` never equals `strip`.
 */
function inflectionKeys(word: string): readonly string[] {
  if (!/^[a-z]{4,}$/.test(word) || uninflectedWords.has(word)) return [word];

  const sibilantBase = /^(.{2,}(?:[sxz]|ch|sh))es$/.exec(word)?.[1];
  if (sibilantBase !== undefined) return [sibilantBase, `${sibilantBase}e`];

  const singular = /(?:ss|us|[sx]is)$/.test(word) ? word : word.replace(/s$/, "");
  if (uninflectedWords.has(singular)) return [singular];
  if (/ied?$/.test(singular)) return [singular.replace(/ied?$/, "y")];

  const base = /^(.{3,})(?:ing|ed)$/.exec(singular)?.[1];
  if (base === undefined || !/[aeiouy]/.test(base) || singular.endsWith("eed")) return [singular];
  if (base.length > 3 && /([b-df-hj-np-tv-z])\1$/.test(base)) return [base, base.slice(0, -1)];
  // One-syllable words double their final consonant ("stripped"), so an
  // undoubled one ("striped", "coding") means a silent "e" was dropped.
  if (/^[^aeiou]*[aeiouy][^aeiouwxy]$/.test(base)) return [`${base}e`];
  return [base, `${base}e`];
}
