import { admissionTerms, lexicalForms, matchesLexicalForms, tokenize, toLexicalTerm } from "@openmembrane/core";
import type { MemoryEntry, MemorySearchOptions } from "@openmembrane/core";

export function searchEntries(
  entries: readonly MemoryEntry[],
  query: string,
  options: MemorySearchOptions,
): MemoryEntry[] {
  const queryTerms = admissionTerms(query);
  return entries.filter((memory) => {
    if (options.scopes !== undefined && !options.scopes.includes(memory.scope)) return false;
    if (options.types !== undefined && !options.types.includes(memory.type)) return false;
    if (options.tags !== undefined && !options.tags.some((tag) => memory.tags.includes(tag))) return false;
    if (queryTerms.length === 0) return true;
    const text = [memory.content, memory.type, memory.scope, ...memory.tags].join(" ");
    const forms = lexicalForms(tokenize(text).map(toLexicalTerm));
    return queryTerms.some((term) => matchesLexicalForms(forms, term));
  });
}
