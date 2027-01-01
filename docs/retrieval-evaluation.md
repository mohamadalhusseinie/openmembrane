# Retrieval evaluation v2

The v1 fixture was specified before the retrieval change in #144. Version 2 adds the lexical cases for #180, with ground truth fixed before that change. Its executable counterpart is `tests/retrievalEvaluation.test.ts`. It tests the local retrieval operations (`getRelevantContext` and `searchMemory`) against both JSON and SQLite stores, with no network or model calls. All saved positive examples are active, approved memories; pending examples remain in the candidate queue and the rejected example is removed from it, none ever entering the memory store.

## Corpus and ground truth

Project `project-a` contains 36 newer active workspace notes plus the older `rule_workspace_protocol` (37 eligible workspace matches, before other corpus entries). The notes mention *workspace* but not *pnpm* or *protocol*. The old rule says “Use pnpm workspace protocol for internal packages.” Its timestamp is older than every note. Additional independent entries exercise exact rules, backend observability metadata, conflicting package-manager rules, supersession and project isolation. `project-b` has a matching rule which must not leak into `project-a`.

Each query below has a **fixed** expected relevant ID set, independent of the retrieval implementation. Results outside that set are false positives. `get_relevant_context` supports a scope filter; `search_memory` additionally supports type and tag filters. Both request `limit: 10`.

| Case | Query / filter | Expected relevant IDs | Before-change threshold (Recall@10) | After-change threshold (Recall@10) |
| --- | --- | --- | ---: | ---: |
| exact | `vitest unit tests` | `rule_vitest` | 1 | 1 |
| old-workspace | `pnpm workspace protocol` | `rule_workspace_protocol` | 0 (diagnostic) | 1 |
| synonym | `credentials commits` | `rule_no_secrets` | 0 (diagnostic lexical miss) | 0 (lexical-only; see [vector search evaluation](design/vector-search-evaluation.md)) |
| scope | `trace correlation`, scope `backend` | `rule_backend_trace` | 1 | 1 |
| type | `trace correlation`, type `security_rule` (search only) | `rule_backend_trace` | 1 | 1 |
| tag | `trace correlation`, tag `observability` (search only) | `rule_backend_trace` | 1 | 1 |
| conflict | `dependency installs` | `rule_npm`, `rule_pnpm` | 1 | 1 |
| superseded-negative | `mocha runner` | none | empty | empty |
| project-negative | `project-b-exclusive` in `project-a` | none | empty | empty |

### Lexical cases (v2)

These cases require the returned IDs to **equal** the expected set, so admitting an unrelated memory fails as well. Before-change results are from the revision before #180 and are the same for both operations and backends.

| Case | Query | Expected IDs | Before #180 | After #180 |
| --- | --- | --- | --- | --- |
| morphology-plural | `secret` | `rule_no_secrets` | no results | exact set |
| morphology-inflection | `checking` | `rule_no_secrets` | no results | exact set |
| morphology-package | `package` | `rule_workspace_protocol` | no results | exact set |
| compound-content | `e2e` | `rule_e2e` (“e2e-tests”) | no results | exact set |
| compound-type | `deployment` | `rule_release` (type `deployment_rule`) | no results | exact set |
| compound-query | `feature-flags` | `rule_flags` (“feature flag”) | no results | exact set |
| non-ascii-latin | `Größe` | `rule_upload_size` | also returned “Grüße”, via the leftover tokens `gr` and `e` | exact set |
| non-ascii-cyrillic | `миграции` | `rule_migrations_ru` | unfiltered: 10 results, because the query had no tokens | exact set |
| stop-words | `how do we handle the secrets` | `rule_no_secrets` | also returned two memories containing “the” | exact set |

The synonym target contains “Never check secrets into git” and no query tokens; its metadata likewise has no overlapping tokens. This is a deliberate semantic failure, **not** a requirement to enable embeddings. Pending candidates and a rejected candidate use the exact-rule query; none may appear. A superseded memory and another-project memory must never appear even when their text matches. The conflict pair must retain mutual `alternative` annotations in context and the pending count must remain 2; search returns entries without annotations.

Recall@10 = relevant IDs returned in the first ten / relevant IDs in ground truth. Top-10 precision = relevant IDs returned in the first ten / **10** (fixed denominator, even with fewer than ten returned). Macro averages include only positive cases: in v1, seven for search and five context-compatible ones (exact, old-workspace, synonym, scope, conflict); v2 adds the nine lexical cases to both, giving 16 and 14; negative cases are tested separately. Target after-change recall is 1 for every lexical-positive case, including old-workspace; exact and filtered cases must not regress. The synonym miss remains explicitly measured rather than silently changing the local-only scope. For the dense query, target precision is at least 0.1. No hard latency threshold: compare observed latency to baseline under the same machine, runtime and corpus, since wall-clock timing is environment dependent.

## Recorded runs

Run `npm test -- tests/retrievalEvaluation.test.ts` on the current revision to print one `RETRIEVAL_EVAL_V2` JSON record per backend and operation. The setup writes test data under the current worktree and removes it afterward. Latency is measured with `performance.now()` around each operation after seeding, five sequential invocations per query; records report median milliseconds per query and overall median (not seeding time). Keep the exact runtime and machine when comparing timings; numbers are descriptive, not a CI performance gate.

### Ranking before limiting (#144, fixture v1)

| Backend / operation | Baseline revision | Baseline macro Recall@10 | Baseline macro precision@10 | Baseline median query latency (ms) | After revision | After Recall@10 | After precision@10 | After median latency (ms) |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| JSON / context | `676e0c1` (old retrieval) | 0.600 | 0.080 | 25.816 | working tree (#144) | 0.800 | 0.100 | 25.830 |
| JSON / search | `676e0c1` (old retrieval) | 0.714 | 0.086 | 31.766 | working tree (#144) | 0.857 | 0.100 | 25.017 |
| SQLite / context | `676e0c1` (old retrieval) | 0.600 | 0.080 | 0.754 | working tree (#144) | 0.800 | 0.100 | 0.507 |
| SQLite / search | `676e0c1` (old retrieval) | 0.714 | 0.086 | 0.535 | working tree (#144) | 0.857 | 0.100 | 0.304 |

Baseline and after-change runs were measured on Windows x64, Node v22.18.0. Both backends gave old-workspace Recall@10 = 0 before and 1 after; synonym Recall@10 remains 0 for both operations, identifying the lexical miss evaluated in [Vector Search Evaluation](design/vector-search-evaluation.md) (#97), which keeps retrieval lexical for now. Exact, filtered and conflict cases each scored 1 in both runs. Latencies are observations from these runs, not portable guarantees.

### Lexical normalization (#180, fixture v2)

Both runs use the v2 fixture, so they are not comparable with the v1 table above.

| Backend / operation | Baseline revision | Baseline macro Recall@10 | Baseline macro precision@10 | Baseline median query latency (ms) | After revision | After Recall@10 | After precision@10 | After median latency (ms) |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| JSON / context | `1192220` | 0.500 | 0.057 | 43.489 | working tree (#180) | 0.929 | 0.100 | 52.256 |
| JSON / search | `1192220` | 0.563 | 0.062 | 40.172 | working tree (#180) | 0.938 | 0.100 | 45.165 |
| SQLite / context | `1192220` | 0.500 | 0.057 | 0.786 | working tree (#180) | 0.929 | 0.100 | 1.878 |
| SQLite / search | `1192220` | 0.563 | 0.062 | 0.532 | working tree (#180) | 0.938 | 0.100 | 1.579 |

Measured on Windows x64, Node v22.18.0. The only remaining positive miss is `synonym`. Exact, old-workspace, filtered and conflict cases keep Recall@10 = 1, and both negative cases stay empty. The `exact` query now also returns `rule_e2e` in second place, because `tests` matches the `e2e-tests` compound.

Normalization adds per-token work, visible in the SQLite medians. A one-off synthetic run with 2,000 memories that all matched took about 48 ms for candidate filtering and 67 ms for ranking, excluding storage reads.
