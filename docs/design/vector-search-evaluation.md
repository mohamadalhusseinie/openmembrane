# Vector Search Evaluation

Status: decision record for
[#97](https://github.com/mohamadalhusseinie/openmembrane/issues/97). This is a
design evaluation; nothing described under "Options" or "Phased plan" is
implemented unless the section says so. Phase 1 (lexical normalization) has since
been implemented in #180. The retrieval flow, misses, and comparison below
describe the state **before** #180; see
[Architecture](../architecture.md#mcp-tool-surface) for current behavior.

## Decision

**Do not add vector search yet.** Current retrieval has both lexical
(normalization) misses and semantic (synonym/paraphrase) misses; both are
demonstrated below. Which class dominates in real projects has **not** been
measured. Lexical normalization comes first because it fixes demonstrated
misses deterministically, with no new dependency, model, or index, and because
embeddings would mask rather than fix those defects. Revisit optional local
embeddings only when the measurable gate in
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
| CLI `context` | `getCliContext` in `packages/service/src/OpenMembraneService.ts` | optional query + type/scope | `null` (all eligible), then 20 after ranking (#179) | `context` strategy |

### Stage 1: candidate retrieval

`MemoryStore.search()` (`packages/core/src/types/Storage.ts`) is implemented
by both backends from `packages/storage/src/factory.ts`:

- JSON: `JsonMemoryStore.search` (`packages/storage/src/MemoryStore.ts`) calls
  `list()`, which reads all memory files and keeps the project's active
  entries in JavaScript.
- SQLite: `SqliteMemoryStore.search`
  (`packages/storage/src/sqlite/SqliteMemoryStore.ts`) calls `list()`, which
  filters by `projectId` and `status = 'active'` in SQL. The schema in
  `packages/storage/src/sqlite/db.ts` has no FTS or vector structures, so
  scope, type, tag, and text matching do not run in SQL.

Both then pass the project's active entries to the shared `searchEntries()`
(`packages/storage/src/searchEntries.ts`), which runs in JavaScript and:

1. applies exact scope, type, and tag eligibility;
2. admits every memory when the query has no tokens;
3. otherwise admits a memory when **any** query token equals **any** token of
   `content + type + scope + tags`.

Results are sorted by `updatedAt` descending and sliced by `limit`; `null`
returns all eligible matches so the service can rank before limiting (#144).
Because both backends share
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
memory containing `the`, `we`, `do`, or `how`. This inflates the candidate set
and dilutes query overlap; how often it displaces a relevant memory from the
top results has not been measured.

Only the last class is genuinely semantic. Morphology, compound tokens, and
non-ASCII handling are lexical defects that vectors would mask rather than
fix. The probes show each class exists; they do not establish relative
frequency, which needs real query logs or a representative evaluation set
(see [Phase 3](#phase-3-optional-local-embeddings-conditional)).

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

Entries for options B and C are design expectations, not measurements, unless
noted. Option A latency comes from the recorded
[retrieval evaluation](../retrieval-evaluation.md#recorded-runs) runs on its
small fixture corpus (Windows x64, Node 22). It describes that run, not a
portable guarantee.

| Criterion | A. Keep current lexical + rerank | B. Improved lexical / hybrid without vectors | C. Optional local embeddings (hybrid) |
| --- | --- | --- | --- |
| Fixes morphology, compounds | no (demonstrated by probe) | expected yes; deterministic rules | partly, unreliably |
| Fixes synonyms/paraphrase | no (measured by fixture) | only via caller-side query expansion | yes, probabilistically |
| Exact identifiers, negation | good | expected good | worse unless lexical stays primary |
| Privacy | no new data | no new data | derived vectors of memory content; must be local and treated as memory data |
| Local-first | yes | yes | yes only with a local model; remote APIs violate the default |
| Dependency footprint | none | none (shared TypeScript code; SQLite FTS5 is already in the bundled `better-sqlite3`) | model runtime (ONNX or similar), model weights tens of MB or more, optional SQLite extension |
| Performance | in-process scan; median ~0.3–0.5 ms (SQLite) and ~25 ms (JSON) per query on the fixture | unknown; adds per-token normalization work, not yet benchmarked | unknown; adds embedding cost per save and per query and index rebuild on model change |
| Test determinism | deterministic | deterministic | needs a fake provider in tests; real-model results vary across model versions and platforms |
| Backend parity | shared `searchEntries()` | keep shared code; FTS5 would need a JSON equivalent | needs a separate vector index for both backends |
| Operational complexity | none | low | model download/versioning, index lifecycle, failure modes |

### Option A: keep current retrieval

Simple and deterministic, but it leaves the demonstrated morphology misses in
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
  `searchMemory` would union lexical candidates with vector candidates, then
  hand the union to `rankMemories()`. The reranker would gain a `semantic`
  signal with a bounded weight so exact overlap, type bias, and scope still
  dominate.
- **The live memory store is authoritative for eligibility.** The vector index
  is a derived cache and can be stale after an edit, supersession, deletion,
  or scope/tag change. Therefore:
  1. Vector selection applies the project filter and the request's hard
     filters (active status, scope, type, tags) **before** its candidate cap,
     so ineligible vectors cannot consume shortlist slots.
  2. The service rehydrates each vector hit by memory ID from the current
     eligible records (the same `MemoryStore` read that lexical retrieval
     uses) and checks that the indexed content hash and model ID match the
     current record.
  3. Hits whose memory is missing, ineligible, or hash-mismatched are dropped
     (and queued for re-indexing) before the union and ranking. Only current
     records reach `rankMemories()`, so a stale vector can neither admit an
     ineligible memory nor influence ranking with outdated content.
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

### Phase 1: lexical normalization (implemented)

Implemented in #180; results are in the
[retrieval evaluation](../retrieval-evaluation.md#lexical-normalization-180).

- Shared normalization in `searchEntries()` and `RelevanceScorer` covering
  morphology, compound tokens, Unicode letters, and candidate stop words.
- Add morphology, compound-token, and non-ASCII cases to
  `tests/retrievalEvaluation.test.ts` with fixed ground truth; exact, filtered,
  conflict, and negative cases must not regress on either backend.
- Out of scope: FTS5, embeddings, synonym dictionaries.

### Phase 2: caller-side query expansion

- Update `get_relevant_context` and `search_memory` tool descriptions to ask
  clients for keyword-rich queries with synonyms, and document the behavior.
- Rewriting the one known `synonym` query using knowledge of its answer cannot
  validate query expansion. Expansion is measured only by the held-out
  evaluation in Phase 3.

### Phase 3: optional local embeddings (conditional)

Embeddings are evaluated, and adopted only if a measurable gate passes. The
gate is defined before any embedding experiment so results cannot move it.

**Evaluation set.**

- A held-out set of at least 30 paraphrase/synonym queries, written by someone
  who has not seen the expected memories' wording, against a representative
  corpus (sanitized real project memories or a larger fixture). Each query has
  a fixed, implementation-independent relevant ID set recorded before any
  run, as in the existing [retrieval evaluation](../retrieval-evaluation.md).
- Query expansions are produced by a fixed, documented procedure (for example
  a recorded client prompt) without access to the relevant IDs, and frozen
  before measurement.
- The existing exact, old-workspace, filtered (scope, type, tag), conflict,
  and negative (superseded, other-project, pending/rejected) cases are
  no-regression checks on both backends.

**Measurements**, for both backends and both `get_relevant_context` and
`search_memory`:

1. Raw-query lexical retrieval (after Phase 1).
2. Expanded-query lexical retrieval (Phase 2).
3. Hybrid lexical + embeddings with raw queries.

Report macro Recall@10 and precision@10 (fixed denominator of 10) for each,
plus median and p95 query latency, per-save embedding time, index build time,
on-disk index size, installed dependency size, and resident memory.

**Adoption gate** (all must hold):

- Hybrid raises held-out macro Recall@10 by at least 0.15 absolute over the
  better of runs 1 and 2, and macro precision@10 does not drop by more than
  0.02.
- Every no-regression case keeps its current result: exact and filtered
  Recall@10 = 1, conflict pairs and annotations unchanged, and negative cases
  empty.
- On the same machine and corpus, hybrid median query latency is at most
  50 ms and p95 at most 150 ms on SQLite, with at most 2x the lexical median
  on JSON. Per-save embedding time is at most 200 ms.
- Added install footprint (runtime plus model) is at most 150 MB, and the
  index is at most 10 KB per memory.

If expansion alone meets the recall target, embeddings are not adopted.
Thresholds may be revised only in a documented decision made before a new
measurement round, not after seeing results.

Scope boundaries if the gate passes:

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
