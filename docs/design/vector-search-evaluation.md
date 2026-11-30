# Vector Search Evaluation

Status: decision record for
[#97](https://github.com/mohamadalhusseinie/openmembrane/issues/97). This is a
design evaluation; nothing described under "Options" or "Phased plan" is
implemented unless the section says so.

## Decision

**Do not add vector search yet.** The largest measurable retrieval failures in
OpenMembrane today are lexical-normalization gaps in the candidate filter, not
missing semantics. Fix those first, keep retrieval deterministic and
dependency-free, and revisit optional local embeddings only when the gate in
[Phase 3](#phase-3-optional-local-embeddings-conditional) is met. If embeddings
are added later, they must be opt-in, local-only by default, used as a hybrid
candidate source in front of the existing reranker, and never replace exact
filters.

## Current Retrieval Flow

All tool-facing retrieval runs in the per-user daemon. MCP, CLI, review UI, and
adapters reach it through `@openmembrane/client`; none of them retrieve
directly from storage.

```mermaid
flowchart LR
  A[MCP / CLI / adapters / review UI] --> B[OpenMembraneClient]
  B --> C[daemon routes]
  C --> D[ProjectService operations]
  D --> E[GitHub Team refresh]
  E --> F["MemoryStore.search() — eligibility + any-token filter"]
  F --> G["rankMemories() — multi-signal rerank"]
  G --> H[limit, then annotateConflicts for context]
```

### Integration points

| Caller | Location | Query use | Store limit | Ranking |
| --- | --- | --- | --- | --- |
| `get_project_rules` | `getProjectRules` in `packages/service/src/operations.ts` | empty query, rule types | `limit` (default 50) | none (recency order) |
| `get_relevant_context`, OpenCode and VS Code adapters | `getRelevantContext` in `packages/service/src/operations.ts` | query + optional scope | `null` (all eligible) | `context` strategy, then `annotateConflicts` |
| `search_memory` | `searchMemory` in `packages/service/src/operations.ts` | query + scopes/types/tags | `null` (all eligible) | `search` strategy |
| Review UI / CLI list | `listMemories` in `packages/service/src/OpenMembraneService.ts` | optional query | `null`, then active-only slice | none (recency order) |
| CLI `context` | `getCliContext` in `packages/service/src/OpenMembraneService.ts` | optional query + type/scope | default 20 before ranking (#179) | `context` strategy |

### Stage 1: candidate retrieval

`MemoryStore.search()` (`packages/core/src/types/Storage.ts`) is implemented
by both backends from `packages/storage/src/factory.ts`:

- JSON: `JsonMemoryStore.search` (`packages/storage/src/MemoryStore.ts`) loads
  the project's memories from disk.
- SQLite: `SqliteMemoryStore.search`
  (`packages/storage/src/sqlite/SqliteMemoryStore.ts`) loads the project's
  rows. The schema in `packages/storage/src/sqlite/db.ts` has no FTS or vector
  structures, so no filtering happens in SQL.

Both then call the shared `searchEntries()`
(`packages/storage/src/searchEntries.ts`), which:

1. applies exact scope, type, and tag eligibility;
2. admits every memory when the query has no tokens;
3. otherwise admits a memory when **any** query token equals **any** token of
   `content + type + scope + tags`.

Results are sorted by `updatedAt` descending and sliced by `limit`; `null`
returns all eligible matches so the service can rank before limiting (#144).
Superseded memories are excluded by `list()`. Because both backends share
`searchEntries()`, they return identical candidate sets, which
`tests/retrievalEvaluation.test.ts` relies on.

### Stage 2: reranking

`rankMemories()` (`packages/core/src/ranking/RelevanceScorer.ts`) scores each
candidate with query overlap (exact unigram, partial substring at half weight
for tokens of three or more characters, and bigram proximity), type bias,
confidence, recency (90-day half-life), tag match, and scope match. `context`
weights favor rules and gotchas; `search` weights favor text overlap. Ties
break by `updatedAt`, then ID, so ranking is deterministic for a fixed
reference time.

### Shared tokenizer

`tokenize()` lowercases, replaces everything except `a-z`, `0-9`, `_`, `-`,
and spaces with spaces, and splits on whitespace. It has no stemming, no
stop-word removal, and no Unicode letter support, and it keeps `_` and `-`
inside tokens.

## Where Current Retrieval Misses

The reranker's partial matching never runs on memories that stage 1 already
discarded. Stage 1 uses exact token equality, so the following misses happen
before ranking. Probing `searchEntries()` with three memories ("Never check
secrets into git", "Run unit tests with vitest", "Use pnpm workspace protocol
for internal packages") returned:

| Query | Intended memory | Result | Failure class |
| --- | --- | --- | --- |
| `secret` | secrets rule | no candidates | morphology (plural) |
| `testing` | vitest rule | no candidates | morphology (inflection) |
| `package` | pnpm rule | no candidates | morphology (plural) |
| `secrets` | secrets rule | found | exact token |
| `credentials commits` | secrets rule | no candidates | synonym/paraphrase |

Other likely misses, derived from the tokenizer and filter rules:

- **Compound tokens:** `commit` does not match `pre-commit`; `deployment` does
  not match the type token `deployment_rule`; `e2e` does not match
  `e2e-tests`.
- **Abbreviations:** `db migrations` does not match "database migration";
  `auth` does not match "authentication" in stage 1, although the reranker
  would give it partial credit.
- **Non-ASCII text:** letters outside `a-z` are removed, so German, French, or
  other non-English memories (for example "Größe" becomes `gr` and `e`) match
  poorly or spuriously.
- **Paraphrase and synonyms:** `how do we ship to prod` against "Deploy via
  the release workflow"; `credentials commits` against "Never check secrets
  into git" (the `synonym` case in
  [Retrieval evaluation](../retrieval-evaluation.md)).

Stop words cause the opposite problem: `how do we run the tests` admits every
memory containing `the`, `we`, `do`, or `how`. The reranker usually orders
these correctly, but they inflate the candidate set and dilute query overlap.

Only the last class is genuinely semantic. Morphology, compound tokens, and
non-ASCII handling are lexical defects that vectors would mask rather than
fix.

## Where Lexical and Filter-First Retrieval Must Stay Primary

These query classes depend on exact matching, and embeddings tend to hurt
them:

- **Identifiers:** package names (`pnpm`, `vitest`), file paths, CLI flags,
  environment variables, error codes, and version numbers. Embedding models
  map rare identifiers to nearby but wrong neighbors (`npm` and `pnpm`).
- **Negation and forbidden patterns:** "Use mocha" and "Never use mocha" embed
  almost identically; type bias and exact text must decide.
- **Conflicting rules:** the `rule_npm` / `rule_pnpm` conflict pair is
  semantically near-identical; conflict detection and annotation depend on
  exact content, not similarity.
- **Structured eligibility:** project, active status, scope, type, and tags
  are hard filters. A similarity score must never admit an ineligible memory
  (superseded, pending, another project, or a filtered-out scope).
- **No-query retrieval:** `get_project_rules` and empty-query listing have no
  text to embed.

## Options Compared

| Criterion | A. Keep current lexical + rerank | B. Improved lexical / hybrid without vectors | C. Optional local embeddings (hybrid) |
| --- | --- | --- | --- |
| Fixes morphology, compounds | no | yes | partly, unreliably |
| Fixes synonyms/paraphrase | no | only via caller-side query expansion | yes, probabilistically |
| Exact identifiers, negation | good | good | worse unless lexical stays primary |
| Privacy | no new data | no new data | derived vectors of memory content; must be local and treated as memory data |
| Local-first | yes | yes | yes only with a local model; remote APIs violate the default |
| Dependency footprint | none | none (shared TypeScript code; SQLite FTS5 is already in the bundled `better-sqlite3`) | model runtime (ONNX or similar), model weights tens of MB or more, optional SQLite extension |
| Performance | in-process scan; sufficient for current corpora | same or faster | embedding cost per save and per query; index rebuild on model change |
| Test determinism | deterministic | deterministic | needs a fake provider in tests; real-model results vary across model versions and platforms |
| Backend parity | shared `searchEntries()` | keep shared code; FTS5 would need a JSON equivalent | needs a separate vector index for both backends |
| Operational complexity | none | low | model download/versioning, index lifecycle, failure modes |

### Option A: keep current retrieval

Simple and deterministic, but it leaves the measured morphology misses in
place. Not sufficient on its own.

### Option B: improve lexical retrieval without vectors

Normalize tokens identically in `searchEntries()` and `scoreEntry()`:
light stemming or suffix folding, splitting compound tokens on `-` and `_`
while also keeping the whole token, Unicode-aware letters, and a small
stop-word list for candidate admission. Keep the existing shared
implementation so JSON and SQLite remain identical.

SQLite FTS5 with the `porter` tokenizer is available in the bundled
`better-sqlite3` build (SQLite 3.53.0 locally). A local probe confirmed that
`secret`, `checking`, `package`, and `testing` match the three sample memories
while `credentials commits` still does not. FTS5 is a possible later
performance optimization for large SQLite projects, but it would make SQLite
results diverge from JSON unless the JSON path implements the same tokenizer.
Prefer the shared TypeScript normalization first.

The caller is itself an LLM. Tool descriptions for `get_relevant_context` and
`search_memory` can ask clients to include synonyms and alternative terms in
the query (any-token admission already supports this), and the `remember`
path can encourage descriptive tags. This addresses much of the synonym class
with no runtime dependency.

### Option C: optional local embeddings

Embeddings would generate a vector per active memory and per query, then use
cosine similarity to propose candidates the lexical filter missed. It helps
the paraphrase class, but it adds the costs in the table and weakens exact
matching unless it is strictly additive. Corpora are small (hundreds to low
thousands of memories per project), so approximate nearest-neighbor indexes
are unnecessary; brute-force cosine over a local index would suffice.

## Privacy and Local-First Impact

- Embeddings are derived from memory content and can partially reveal it. They
  must inherit the memory's project isolation and deletion lifecycle and be
  removed or rebuilt when a memory is edited, superseded, or erased.
- Remote embedding APIs would send stored memory to an external provider. That
  conflicts with "stored memory should not be sent to external model providers
  unless explicitly configured" in
  [Security and Privacy](../security-and-privacy.md); any remote provider would
  need the same explicit opt-in as external extraction.
- In [GitHub Team mode](../deployment-modes.md#github-team), only approved
  memory content syncs. Vector indexes would be local, derived caches,
  rebuilt per machine and never committed to the team repository.
- Secret-sensitivity candidates are never stored, so they never get embedded.

## Architectural Fit

- **`MemoryStore.search()` stays lexical.** Its contract (eligibility filters,
  `limit: null` for ranking) is shared by both backends and by callers that
  need exact matching. Do not overload it with similarity semantics.
- **Hybrid candidates belong in the service layer.** `getRelevantContext` and
  `searchMemory` would union lexical candidates with vector candidates that
  pass the same eligibility filters, then hand the union to `rankMemories()`.
  The reranker would gain a `semantic` signal with a bounded weight so exact
  overlap, type bias, and scope still dominate.
- **Provider boundary in core.** Mirror `MemoryExtractor`: an
  `EmbeddingProvider` interface in `@openmembrane/core`, no hardwired model,
  and a deterministic fake for tests.
- **Index in storage, outside the memory record.** A separate derived store
  keyed by memory ID, content hash, and model ID. For SQLite this is a side
  table (or a vector extension); for JSON a sidecar index file under the
  project's storage directory. Neither changes the stored memory format.
- **Tool paths.** Only query-driven ranked paths (`get_relevant_context`,
  `search_memory`, CLI `context`) would use it. `get_project_rules` and
  review-UI listing remain lexical.

## Phased Plan

### Phase 1: lexical normalization (recommended next)

Tracked in #180.

- Shared normalization in `searchEntries()` and `RelevanceScorer` covering
  morphology, compound tokens, Unicode letters, and candidate stop words.
- Add morphology, compound-token, and non-ASCII cases to
  `tests/retrievalEvaluation.test.ts` with fixed ground truth; exact, filtered,
  conflict, and negative cases must not regress on either backend.
- Out of scope: FTS5, embeddings, synonym dictionaries.

### Phase 2: caller-side query expansion

- Update `get_relevant_context` and `search_memory` tool descriptions to ask
  clients for keyword-rich queries with synonyms, and document the behavior.
- Measure the `synonym` evaluation case with an expanded query.

### Phase 3: optional local embeddings (conditional)

Start only if, after Phases 1 and 2, evaluation on representative real
project corpora still shows material semantic misses that callers cannot fix
by reformulating queries. Scope boundaries:

- Off by default; enabled per daemon configuration.
- Local model by default; remote providers only with explicit opt-in under the
  external-provider policy.
- Hybrid only: lexical candidates and exact filters remain primary; vectors
  only add candidates and a bounded ranking signal.
- Derived, rebuildable index for both backends; never synced or exported.
- Deterministic fake provider in CI; real-model quality measured in the
  retrieval evaluation, not asserted in unit tests.

## Related

- [Retrieval evaluation](../retrieval-evaluation.md) — fixture, metrics, and
  the measured `synonym` miss.
- [Architecture](../architecture.md#mcp-tool-surface) — retrieval contract.
- [Roadmap](../roadmap.md#phase-5-retrieval-quality) — retrieval quality phase.
- Prior work: #6, #48, #49, #50, #144.
