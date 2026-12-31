/**
 * Lexical normalization shared by candidate admission (`searchEntries`) and
 * reranking (`scoreEntry`), so both stages agree on what counts as a match.
 */

export interface LexicalTerm {
  /** Folded whole token; compound parts are joined with `-`. */
  readonly canonical: string;
  /** Folded parts of a `-` / `_` compound; a single element for simple tokens. */
  readonly parts: readonly string[];
}

/** Scripts written without spaces between words. */
const unspacedRun =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]+/gu;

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
 * no word boundaries to split on.
 */
export function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}_-]/gu, " ")
    .replace(unspacedRun, (run) => ` ${characterPairs(run).join(" ")} `)
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token));
}

export function toLexicalTerm(token: string): LexicalTerm {
  const parts = splitCompound(token).map(foldInflection);
  return { canonical: parts.join("-"), parts };
}

/** Collect every matchable form of the given terms: whole tokens and compound parts. */
export function lexicalForms(terms: readonly LexicalTerm[]): Set<string> {
  return new Set(terms.flatMap((term) => [term.canonical, ...term.parts]));
}

/**
 * Match a query term against the forms of a text. A query compound matches as a
 * whole or when all of its parts occur; a single shared part is not enough,
 * otherwise `project-b-exclusive` would match every `project_fact`.
 */
export function matchesLexicalForms(forms: ReadonlySet<string>, term: LexicalTerm): boolean {
  return forms.has(term.canonical) || term.parts.every((part) => forms.has(part));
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
  return token.split(/[-_]+/).filter(Boolean);
}

function characterPairs(run: string): string[] {
  const characters = [...run];
  if (characters.length < 2) return characters;
  return characters.slice(1).map((character, index) => `${characters[index]}${character}`);
}

/**
 * Fold English plural, `-ing`, and `-ed` forms onto a shared key. The key is for
 * comparison only and is not always a word (`cache` and `caching` give `cach`).
 */
function foldInflection(word: string): string {
  if (!/^[a-z]{4,}$/.test(word)) return word;

  const singular = foldPlural(word);
  if (uninflectedWords.has(singular)) return singular;

  let stem = singular.replace(/ied?$/, "y");
  const base = /^(.+)(?:ing|ed)$/.exec(stem)?.[1];
  if (base !== undefined && base.length >= 3 && /[aeiouy]/.test(base) && !stem.endsWith("eed")) {
    // English doubles the final consonant of short words ("running"), so an
    // undoubled one ("coding") means a silent "e" was dropped.
    stem = /^[^aeiou][aeiouy][^aeiouwxy]$/.test(base) ? `${base}e` : base;
  }

  if (uninflectedWords.has(stem)) return stem;
  if (stem.length > 4) stem = stem.replace(/e$/, "");
  return stem.length > 3 ? stem.replace(/([b-df-hj-np-tv-z])\1$/, "$1") : stem;
}

function foldPlural(word: string): string {
  if (uninflectedWords.has(word) || /(?:ss|us|[sx]is)$/.test(word)) return word;
  if (/(?:ss|x|sh|ch)es$/.test(word)) return word.slice(0, -2);
  return word.replace(/s$/, "");
}
