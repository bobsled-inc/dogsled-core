# Mention extraction

<!-- last-reviewed: 2026-11-30 -->

Mention extraction finds entity mentions in document chunks, such as PDFs, transcripts,
threads, and knowledge-base pages, and links each mention to a resolved entity. It
writes the `__document_mentions` table: one row per mention found in a chunk, with a
resolved `entity_id` when extraction is confident enough. This page is for operators who
run and review extraction and for developers who call the extraction runtime.

Relationship extraction reads these rows, and an SDK executor can use them to answer a
`withDocuments()` request from the generated SDK.

## Before you begin

- Build entity profiles. Run `dogsled entity-graph resolve profile ENTITY` for each
  entity type. For more information, see [Entity graph](../../guides/entity-graph.md).
- Load document chunks into a `__chunks` table in the schema that you pass to
  `mentions extract` with `--schema`. Each row needs `chunk_id`, `chunk_text` (or
  `text`), `document_id`, and `document_version_id`.
- Configure the model role that the mention extraction spec names in
  `extraction_role`, which is `mention_disambiguation_v1` by default, and give it a
  per-call budget. For more information, see
  [Embeddings and AI providers](../../guides/embeddings-and-ai.md).

Without a model role, `mentions extract` uses the deterministic `compromise` fallback.
Pass `--fallback compromise` to force the fallback even when a role is configured, or
`--fallback none` to make a missing role an error.

## Two-stage pipeline

The following diagram shows how a chunk becomes mention rows:

```mermaid
flowchart TD
    C["__chunks"] --> L["Stage 1: candidate lookup<br/>Similarity search over the entity profile table:<br/>DuckDB jaro_winkler, PostgreSQL pg_trgm,<br/>Snowflake JAROWINKLER_SIMILARITY, BigQuery ML.NGRAMS"]
    L -->|"Top K candidates for each surface form"| R{"Stage 2: resolve"}
    R -->|"Similarity above 0.95"| E["exact_match: link without a model call"]
    R -->|"A model role is configured"| D["The model chooses among the candidates"]
    R -->|"No model role"| F["Deterministic compromise fallback"]
    E --> M["__document_mentions"]
    D --> M
    F --> M
    M --> V["mentions review export:<br/>rows that need attention"]
```

Stage 1 looks up the top candidates for each surface form in the entity profile table.
Stage 2 links the mention directly when the best candidate's similarity is greater than
0.95. Otherwise, a model chooses among the candidates, or the `compromise` fallback
runs when no model is available. Rows that shouldn't link automatically keep a
`notes.review_route` value for review.

The pipeline is fail-soft at every stage. A missing model role switches extraction to
the `compromise` fallback. An exhausted cost cap or a provider error marks the row
`unresolved`, and a malformed model response marks it `schema_violation`. None of these
stops the run.

For a single-type spec, the candidate lookup reads `SCHEMA.ENTITY__entity_profile`.
For a spec with several entity types, it reads `SCHEMA.__entity_profile`.

## Confidence bands

The following table shows how extraction classifies each mention:

| Score                  | `resolution_method`  | Result                                                                                                       |
| ---------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------ |
| > 0.95                 | `exact_match`        | Linked without a model call.                                                                                 |
| 0.85–0.95              | `llm_disambiguation` | Linked, with `notes.review_route: agent_applied`.                                                            |
| 0.55–0.85              | `llm_disambiguation` | Linked, with `notes.review_route: agent_review` for agent or evaluation follow-up.                           |
| < 0.55                 | `unresolved`         | Not linked. The row appears in the review export.                                                            |
| No model available     | `compromise_ner`     | Deterministic fallback. `resolved_entity_id` is `NULL` unless a candidate's similarity is greater than 0.95. |
| Malformed model output | `schema_violation`   | Not linked. `notes` keeps the prompt's injection markers for audit.                                          |

The first row compares candidate similarity. The next three rows compare the model's
confidence.

These are extraction thresholds. The review export labels rows with its own
thresholds: `auto_merge` at `confidence >= 0.92`, `agent_applied` at
`confidence >= 0.75`, `agent_review` at `confidence >= 0.55`, and `unresolved` for
lower values. Keep the two threshold sets distinct when you debug a row.

## The mention_id primary key

Extraction computes each row's key from the chunk, the entity, and the span:

```text
mention_id = sha256(JSON.stringify([chunk_id, entity_type, entity_name, span_start, span_end]))
```

Extraction computes the key in TypeScript, so the warehouse doesn't need a SHA
function. The key includes `span_end` so that overlapping mentions of the same surface
form that share a start offset don't collide. Because the key hashes a JSON array, a
`::` inside `chunk_id` or `entity_name` can't make two different rows collide.

## Programmatic runtime

`extractChunk` is the entry point for extracting one chunk from your own code, such as
a background task handler, a batch job, or a test fixture. The
`@bobsled-inc/entity-graph` workspace package exports it. That package is bundled inside
`@bobsled-inc/dogsled` and isn't published on its own, so tooling inside this repository
can import it. The following example extracts one chunk with DuckDB candidate lookup:

```ts
import { createCompromiseFallback, extractChunk } from '@bobsled-inc/entity-graph/runtime/mention';
import { DuckDbCandidateRetrieval } from '@bobsled-inc/entity-graph/runtime/candidate-retrieval';

const lookupOptions = {
  query: (sql, params) => duckdb.query(sql, params),
  profileTable: 'entity_graph.__entity_profile',
};
const strategy = new DuckDbCandidateRetrieval(lookupOptions);

const rows = await extractChunk(
  {
    chunk_id: 'chunk_01',
    chunk_text: 'Acme asked about renewal timing on Monday.',
    document_id: 'doc_01',
    document_version_id: 'doc_01_v1',
  },
  {
    strategy,
    fallback: createCompromiseFallback(),
    extractionRole: 'mention_disambiguation_v1',
    mode: 'primary', // 'primary' | 'fallback'
    llmCall: callMentionDisambiguationModel,
  }
);
```

Use `mode: 'fallback'`, or `--fallback compromise` on the command line, when your model
provider is unavailable, your cost cap is exhausted, or you want a deterministic local
run. Fallback rows keep their spans and go to review. `llmCall` is required in
`primary` mode and ignored in `fallback` mode.

The function returns an array of `MentionRow` objects that are ready to insert into
`__document_mentions`.

## Candidate lookup strategies

Candidate lookup uses a common `CandidateRetrievalStrategy` interface with a SQL
builder for each dialect:

| Dialect    | Similarity function                                                           |
| ---------- | ----------------------------------------------------------------------------- |
| DuckDB     | `jaro_winkler_similarity`. DuckDB is the reference for parity checks.         |
| PostgreSQL | The `pg_trgm` `%` operator, with `set_limit()` pushed into the CTE.           |
| Snowflake  | `JAROWINKLER_SIMILARITY`, normalized to 0–1.                                  |
| BigQuery   | A join on a shingled `ML.NGRAMS` table, because BigQuery has no Jaro-Winkler. |

`mentions extract` uses the project's dialect. It maps `pgvector` and `redshift` to the
PostgreSQL builder and stops with an error for other dialects.

The parity helper `topKEquivalent` compares the top candidates from different dialect
builders with a similarity tolerance of `1e-3`.

To call a built-in dialect from your own code, use
`createCandidateRetrieval({ dialect, profileTable, runner })`, which pairs the
dialect's SQL builder with your runner's `query(sql, params)` function. BigQuery also
needs `shinglesTable`. To use your own lookup, implement the
`CandidateRetrievalStrategy` interface: a `dialect` property, which names one of the
four dialects, and a `retrieve(input)` method that returns candidates.

## Prompt safety

Chunk text is untrusted input. The prompt builder handles it as follows:

- Trusted instructions appear both before and after the untrusted block.
- XML-style tags wrap the untrusted block.
- The builder neutralizes literal `</chunk>`, `<system>`, and `<instructions>`
  substrings in chunk text before substitution.
- The builder XML-attribute-escapes the candidate set. It doesn't insert `entity_id`
  and `canonical_name` into the prompt with `JSON.stringify`.
- A validator checks the model response: `resolved_entity_id` must be in the candidate
  set. Extraction rejects an out-of-set response and marks the row `unresolved`.
- Extraction detects Unicode homograph candidates (NFKC normalization plus
  `unicode-confusables`) and fails closed: the row gets
  `notes.injection_marker: 'unicode_homograph'` and isn't linked automatically.

Three marker types land in `__document_mentions.notes`:

| Marker                 | Trigger                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `instruction_override` | Chunk text contained instruction-override patterns. LLM still ran on neutralized input; mention only persists if the validator approves.    |
| `unicode_homograph`    | Surface form matches a planted profile through an NFKC and confusable-character check. Row is `unresolved` unless the operator resolves it. |
| `literal_tag_strip`    | Chunk text contained literal `</chunk>` / `<system>` / `<instructions>`. Stripped before substitution.                                      |

The unit tests in `packages/entity-graph/tests/unit/mention-extract.test.ts` cover each
marker path.

## Constrained generation

The model call is constrained, not free-form. The disambiguator can return only one of
the following:

- One `entity_id` value from the candidate set.
- The literal token sequence for "unresolved".

Extraction enforces this in two ways:

1. It uses the provider's structured-output or tool-use mode when available, through
   `generateStructured` in `@bobsled-inc/ai`.
1. A validator rejects any response whose `resolved_entity_id` isn't in the candidate
   set, whatever the provider returns.

Confidence must be a finite number in `[0, 1]`. Extraction rejects anything else as
`schema_violation`.

## Per-source rate limits

`PerSourceRateLimiter` is a token bucket keyed on the integration handle. Its capacity
is `perSourceRpm` requests per minute, and `mentions extract` uses 60. A request that
finds the bucket empty fails with an error, and a request count that isn't a positive
integer fails with a validation error instead of counting as zero.

The limiter sits in front of each model call. To keep producing rows without model
calls, run with `--fallback compromise`, or use `mode: 'fallback'` in `extractChunk`.

## Inspect chunks and mentions

Use `mentions inspect` when a count, a review export row, or a demo row needs a
source-level explanation:

```bash
dogsled entity-graph mentions inspect \
  --runner ./runner.js \
  --schema entity_graph \
  --chunk-id <chunk_id> \
  --include-chunk \
  --json
```

The command returns the source URI, document and chunk IDs, chunk index, excerpt or
full chunk text, mention spans, `resolution_method`, confidence, resolved profile IDs
and names, and same-chunk relationship evidence when `__entity_relationship_evidence`
exists. It also accepts `--mention-id`, `--entity-type`, `--resolution-method`,
`--limit`, `--json`, and `--yaml`.

## Export the review queue

To export the mentions that need review as CSV, run the following command:

```bash
dogsled entity-graph mentions review export \
  --runner ./runner.js \
  --schema entity_graph \
  --csv \
  > review/document_mentions.csv
```

The CSV starts with the review columns `review_id`, `decision`, and `confidence`, which
`dogsled entity-graph relationships review export` also writes first. The
mention-specific columns follow:

```csv
review_id,decision,confidence,mention_id,chunk_id,document_id,entity_type,entity_name,resolved_entity_id,resolution_method,notes
```

The command accepts the following flags:

| Flag                | Use                                                                            |
| ------------------- | ------------------------------------------------------------------------------ |
| `--csv`             | Default for spreadsheet review.                                                |
| `--json` / `--yaml` | Agent-consumable. Auto-selected in CI / non-TTY.                               |
| `--all`             | Include auto-merges (≥ 0.92) as well as review-only rows.                      |
| `--limit <n>`       | Cap row count.                                                                 |
| `--table <fqn>`     | Use a non-default mentions table (default `entity_graph.__document_mentions`). |
| `--schema <name>`   | Schema prefix when `--table` isn't supplied.                                   |

Without `--all`, the export uses the following filter:

```sql
WHERE superseded_at IS NULL
  AND (
       resolved_entity_id IS NULL
    OR COALESCE(resolution_confidence, confidence, 0) < 0.92
    OR resolution_method IN ('compromise_ner', 'schema_violation', 'unresolved')
  )
```

The filter returns the rows that need attention: unresolved, low-confidence, and
fallback rows.

## Chunker configuration changes

The chunker configuration is part of each chunk's identity (`chunkerConfigHash` and
`CHUNKER_VERSION`). When the configuration changes, the following happens:

1. New chunks get new `chunk_id` values.
1. Existing mentions become orphans, because their `chunk_id` no longer exists.
1. A worker or batch job marks the orphans with `superseded_at = now()`, through
   parameterized SQL with identifier validation.
1. You run `mentions extract` again to extract mentions from the new chunks.

The runtime exports `buildSupersedeOrphansSql` and `createChunkerConfigChangeHandler`
for step 3. The SQL marks every mention that isn't already superseded and whose
`chunk_id` isn't in the new chunks table.

## A worked example

The following trace follows one chunk through both stages:

```text
chunk text: "We followed up with Acme Corp this week. Their CFO, Ms. Lin,
            asked about renewal pricing for the Q3 contract."

Stage 1 retrieves:
  entity_id=company_001 canonical_name="Acme Corp" observed_aliases=["Acme Corp", "Acme Incorporated"]
  entity_id=person_042 canonical_name="Sarah Lin" observed_aliases=["Sarah Lin", "S. Lin"]

Stage 2:
  Acme Corp → exact_match @ 0.98 → resolved_entity_id=company_001
  Ms. Lin   → llm_disambiguation @ 0.87 → resolved_entity_id=person_042
              notes={review_route: agent_applied}

Outputs:
  __document_mentions rows for both surface forms
  __document_mentions__quality: one quality row per mention
```

The model can choose only an `entity_id` from the Stage 1 candidates, so both resolved
IDs come from that set.

## See also

- [Entity graph](../../guides/entity-graph.md): the full workflow.
- [SDK generation](sdk-codegen.md): read entities and their documents through the
  generated client.
- [MCP read_source](mcp-read-source.md): agent reads of the underlying chunks.
- [Embeddings and AI providers](../../guides/embeddings-and-ai.md): configure
  `mention_disambiguation_v1` and its budget.
- [Entity graph authoring guide](entity-graph-authoring-guide.md): the resolve,
  cluster, and profile loop.
