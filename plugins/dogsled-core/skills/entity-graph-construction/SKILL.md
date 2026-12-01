---
name: entity-graph-construction
description: Build a managed entity graph from unstructured documents — author
  the relationship_ontology, mention_extraction, and relationship_extraction
  specs that link document chunks to resolved entities and extract typed,
  evidence-cited relationships under an ontology. Use when the user wants to
  extract entities or relationships from documents/text, build a knowledge graph
  from unstructured data, link documents to resolved entities, define a
  relationship ontology, do mention extraction, or produce cited graph edges —
  AFTER entity resolution has produced golden records.
---

# Entity Graph Construction (documents → mentions → typed relationships)

Use this skill when the user wants to turn **unstructured documents** into a
typed entity graph — "extract entities/relationships from these PDFs", "build a
knowledge graph", "link documents to my resolved customers", "define a
relationship ontology", "get cited edges between entities". It covers the three
construction spec kinds: **`relationship_ontology`**, **`mention_extraction`**,
and **`relationship_extraction`**.

> **Hard prerequisites — construction runs LAST, in strict order.** Each phase
> consumes the prior phase's materialized output:
>
> 1. **Documents chunked** — a `__chunks` table exists in the schema that you pass with
>    `--schema`, with `chunk_id`, `chunk_text` (or `text`), `document_id`, and
>    `document_version_id` columns. File ingest with **`add-file-storage-source`**
>    (parse + token-chunk) writes `<resource>__chunks`; create `__chunks` as a view over
>    it. Mention candidate retrieval uses string similarity, so it needs no embeddings.
> 2. **Entities resolved** — `__entity_profile` materialized. Author + run this
>    with **`entity-resolution`** (`resolve → cluster → profile`). Mentions
>    resolve a surface form to an `entity_id` against this table.
> 3. **Mentions extracted** — `__document_mentions` (this skill). REQUIRES
>    `__entity_profile`.
> 4. **Relationships extracted** — `__entity_relationship_evidence` → review →
>    compact → public `__entity_relationship` (this skill). REQUIRES resolved
>    `__document_mentions` (pairs are built only from resolved same-chunk
>    mentions).
>
> Authoring or running a phase before its input exists produces zero rows.

Managed destinations use `type: dogsled_managed` and `dogsled_connection_ref` to
name a connection supplied by an orchestrator. Core validates these hooks but
cannot load into a managed destination. For local execution, configure a concrete
destination and run the work with `dogsled entity-graph build`.
See [Dogsled Cloud and Core](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/guides/dogsled-cloud.md).

## Shape

All construction specs are **flat** under `entity-graph/` (never nested),
alongside the resolution specs. Discriminant is the `type:` field.

```text
entity-graph/
  <entity>_resolution.yml          # from entity-resolution (prerequisite)
  relationship_ontology.yml        # type: relationship_ontology
  <Entity>_mention_extraction.yml  # type: mention_extraction
  <Entity>_relationship_extraction.yml  # type: relationship_extraction
dogsled.yml                          # platform.models roles + entity-graph pipeline
```

Use the inline examples below, which mirror the canonical
`examples/entity-resolution-sdk/entity_graph/` project. Core's strict schemas
reject unknown fields, so keep specs to the fields shown.

## Steps

1. Confirm prerequisites 1–2 above are done (`__chunks` + `__entity_profile`).
2. Author **`relationship_ontology.yml`** — the allowed vocabulary of typed
   edges (Step A).
3. Author one **`<Entity>_mention_extraction.yml`** per entity type to detect
   in text (Step B).
4. Author one **`<Entity>_relationship_extraction.yml`** (Step C).
5. Declare the **`platform.models`** roles the runtime calls (Step D).
6. Validate the specs, then run the construction phases (Step E).

### Step A — `relationship_ontology.yml`

One spec naming every relation the extractor may emit. `relations[]` fields:
`relation_type` (lower_snake_case, unique), `description`, `left_entity` /
`right_entity` (must be existing entity-graph entity types), `direction`
(`directed` | `symmetric`), `cardinality` (`one_to_one` | `one_to_many` |
`many_to_one` | `many_to_many`), `temporal` (`stateful` | `event` | `static`),
`review_thresholds` (`auto_confirm` / `review` / `auto_reject`), optional
`aliases` / `exclusive_with` (must be symmetric), and optional
`relationship_semantics` (`definition`, `positive_examples`,
`negative_examples`, `signal_phrases`) that calibrates the extractor.

```yaml
spec_version: '0.2'
type: relationship_ontology
name: default_relationships
relations:
  - relation_type: customer_has_deal
    description: A customer owns or is commercially associated with a deal.
    left_entity: Customer
    right_entity: Deal
    direction: directed
    cardinality: one_to_many
    aliases: []
    exclusive_with: []
    temporal: stateful
    review_thresholds:
      auto_confirm: 0.92
      review: 0.55
      auto_reject: 0.3
    relationship_semantics:
      definition: A customer owns, sponsors, or is commercially associated with a deal.
      positive_examples:
        - 'Acme owns the Project Atlas renewal.'
      negative_examples:
        - "Project Atlas uses Acme's API."
      signal_phrases: [owns, associated with, renewed, signed]
```

### Step B — `<Entity>_mention_extraction.yml`

Detects mentions of `entity_types` in chunks and resolves each to an
`entity_id`. `candidate_retrieval.strategy` is `profile_exact` | `profile_fts`
| `profile_vector` | `hybrid` (default), with `k` (top-K candidates) and
`min_similarity`. Optional `surface_filters` (`stopwords`, `exclude_regex`,
`min_chars`, `max_words`) cut noise. `extraction_role` names the
`platform.models` role for disambiguation. `ontology_ref` ties it to the
ontology.

```yaml
spec_version: '0.2'
type: mention_extraction
name: Customer_mentions
entity_types: [Customer]
ontology_ref: default_relationships
candidate_retrieval:
  strategy: hybrid
  k: 10
  min_similarity: 0.55
extraction_role: mention_disambiguation_v1
```

### Step C — `<Entity>_relationship_extraction.yml`

Builds candidate pairs from resolved same-chunk mentions and asks the model for
ontology-valid edges. `chunk_filter.has_resolved_mentions_min` gates which
chunks are processed (default 2). `candidate_pair_rules` caps pairs
(`max_pairs_per_chunk`, `same_chunk_only`, `max_pair_span_distance_chars`).
`extraction` sets the `role`, `prompt_version`, `constrained_decoding` (keep
`true` — the model may not invent IDs/predicates), and `require_span_evidence`
(keep `true` — every edge must cite an exact chunk span).
`review.use_ontology_thresholds: true` applies the ontology's per-relation
`review_thresholds`.

```yaml
spec_version: '0.2'
type: relationship_extraction
name: Customer_relationships
ontology_ref: default_relationships
chunk_filter:
  has_resolved_mentions_min: 2
candidate_pair_rules:
  max_pairs_per_chunk: 8
  same_chunk_only: true
extraction:
  role: relationship_extraction_v1
  prompt_version: v1
  constrained_decoding: true
  require_span_evidence: true
review:
  use_ontology_thresholds: true
```

### Step D — `platform.models` roles (`dogsled.yml`)

The two roles named by `extraction_role` / `extraction.role` must exist under
`platform.models`. Keep a `platform.budget` cap so a runaway run can't burn the
account.

```yaml
platform:
  models:
    mention_disambiguation_v1:
      provider: openrouter
      model: moonshotai/kimi-k2
      api_key: $OPENROUTER_API_KEY
    relationship_extraction_v1:
      provider: openrouter
      model: moonshotai/kimi-k2
      api_key: $OPENROUTER_API_KEY
  budget:
    ai_cost_daily_usd: 5
    per_source_rpm: 60
```

Dogsled accepts `per_source_rpm` but doesn't apply it: mention extraction allows 60
requests per minute for each source.

Roles are swappable (`provider: anthropic` / `openai` / `bedrock`) with no spec
changes — `moonshotai/kimi-k2` via OpenRouter is the documented default for
extraction. Secrets are env-var indirection (`$OPENROUTER_API_KEY`), never raw.

On Dogsled-managed connections the chunk/embedding feed and warehouse are
supplied by the platform; author the specs as above and the platform wires the
runner — no local credentials needed.

### Step E — Validate → run the construction phases

`validate` resolves refs + runs the strict schema. After commit + deploy, run
the phases in order (CLI shown; on the managed agent these map to the
entity-graph run surface — mentions before relationships):

```bash
dogsled entity-graph mentions extract Customer --schema entity_graph        # → __document_mentions
dogsled entity-graph relationships extract Customer --schema entity_graph   # → __entity_relationship_evidence (append-only)
dogsled entity-graph relationships review export --schema entity_graph --yaml
dogsled entity-graph relationships review apply ./review/decisions.yml      # confirm/reject/supersede
dogsled entity-graph relationships compact --schema entity_graph            # rebuild public __entity_relationship
```

`mentions extract` writes `__document_mentions` (one row per detected mention,
with `resolved_entity_id` + `resolution_method`/confidence). `relationships
extract` appends evidence to `__entity_relationship_evidence`; review decisions
land in `__entity_relationship_decisions`; `compact` rebuilds the public
current-state `__entity_relationship` table (log-odds aggregation over accepted
evidence). Read public edges from `__entity_relationship`, never the internal
`__entity_relationship_edge` staging surface.

## Deep runtime detail (transcluded)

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
  entity type. For more information, see [Entity graph](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/guides/entity-graph.md).
- Load document chunks into a `__chunks` table in the schema that you pass to
  `mentions extract` with `--schema`. Each row needs `chunk_id`, `chunk_text` (or
  `text`), `document_id`, and `document_version_id`.
- Configure the model role that the mention extraction spec names in
  `extraction_role`, which is `mention_disambiguation_v1` by default, and give it a
  per-call budget. For more information, see
  [Embeddings and AI providers](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/guides/embeddings-and-ai.md).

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

- [Entity graph](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/guides/entity-graph.md): the full workflow.
- [SDK generation](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/reference/advanced/sdk-codegen.md): read entities and their documents through the
  generated client.
- [MCP read_source](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/reference/advanced/mcp-read-source.md): agent reads of the underlying chunks.
- [Embeddings and AI providers](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/guides/embeddings-and-ai.md): configure
  `mention_disambiguation_v1` and its budget.
- [Entity graph authoring guide](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/reference/advanced/entity-graph-authoring-guide.md): the resolve,
  cluster, and profile loop.

# Relationship extraction

<!-- last-reviewed: 2026-11-30 -->

Relationship extraction turns resolved document mentions into relationship evidence
that an ontology validates, and then into public edges between entities. Use it for
document-derived predicates, such as `competes_with`, `partners_with`, `works_with`, or
`mentioned_in_contract`, between entities that you've already resolved.

The workflow only appends to its tables until the last step. Extraction writes
evidence, review writes decisions, and compaction rebuilds the public
`__entity_relationship` table, which holds the current state.

## Workflow

The following diagram shows the steps from mentions to public edges:

```text
__document_mentions
  → candidate pairs from mentions in the same chunk
  → ontology-constrained LLM extraction
  → append-only __entity_relationship_evidence
  → relationships review export/apply
  → append-only __entity_relationship_decisions
  → relationships compact
  → public __entity_relationship
```

`__entity_relationship_edge` is an internal staging table that relationship and profile
compilation use. Application code, BI tools, generated SDK executors, and Model Context
Protocol (MCP) readers should read the public `__entity_relationship` table instead.

## Specs

Define the allowed vocabulary in a `type: relationship_ontology` spec, and then opt
chunks into extraction with a `type: relationship_extraction` spec.

The following ontology declares two relations that exclude each other:

```yaml
spec_version: '0.2'
type: relationship_ontology
name: default
relations:
  - relation_type: competes_with
    description: Two customers sell into the same market.
    left_entity: customer
    right_entity: customer
    direction: symmetric
    cardinality: many_to_many
    exclusive_with: [partners_with]
    temporal: stateful
    review_thresholds:
      auto_confirm: 0.92
      review: 0.55
      auto_reject: 0.30
  - relation_type: partners_with
    description: Two customers work together on joint deals.
    left_entity: customer
    right_entity: customer
    direction: symmetric
    cardinality: many_to_many
    exclusive_with: [competes_with]
    temporal: stateful
    review_thresholds:
      auto_confirm: 0.92
      review: 0.55
      auto_reject: 0.30
```

The following extraction spec uses that ontology:

```yaml
spec_version: '0.2'
type: relationship_extraction
name: business_relations
ontology_ref: default
extraction:
  role: relationship_extraction_v1
  prompt_version: v1
```

The specs follow these rules:

- `relation_type` values are lower_snake_case predicates.
- Each `exclusive_with` entry must name another relation in the same ontology, and the
  exclusion must be symmetric. If `competes_with` excludes `partners_with`,
  `partners_with` must also exclude `competes_with`.
- `review_thresholds` must satisfy `auto_confirm > review >= auto_reject`, and
  `review` must be 0.75 or lower.
- Ontology endpoint types must exist as entity graph entity types before extraction
  runs.
- `relationship_extraction.ontology_ref` must name a known ontology spec.

Dogsled derives the ontology version from the ontology name and spec version, such as
`default@0.2`, and records it on each evidence row.

The extraction spec also accepts the following optional fields:

| Field                                               | Default | Effect                                                        |
| --------------------------------------------------- | ------- | ------------------------------------------------------------- |
| `chunk_filter.has_resolved_mentions_min`            | `2`     | Minimum resolved mentions a chunk needs before extraction.    |
| `chunk_filter.document_format_in`                   | None    | Limit extraction to these document formats.                   |
| `candidate_pair_rules.max_pairs_per_chunk`          | `8`     | Maximum candidate pairs to send for one chunk.                |
| `candidate_pair_rules.same_chunk_only`              | `true`  | Pair only mentions from the same chunk.                       |
| `candidate_pair_rules.max_pair_span_distance_chars` | `500`   | Maximum distance, in characters, between two paired mentions. |
| `extraction.require_span_evidence`                  | `true`  | Require each extraction to cite a span of the chunk.          |

## Candidate pairs

Extraction works pair by pair. Dogsled asks the model only about candidate pairs built
from resolved mentions in a chunk:

- It skips unresolved mentions.
- It rejects pairs that relate an entity to itself.
- It takes the allowed relation types from the ontology.
- It lists the candidate entity IDs in the prompt.
- The model can't invent IDs, endpoints, or predicates.

Relationship extraction uses the same defenses against untrusted chunk text as mention
extraction. It neutralizes chunk text before inserting it into the prompt, escapes
candidate IDs, and validates the response before it inserts any evidence row.

To extract relationship evidence for an entity, run the following command:

```bash
dogsled entity-graph relationships extract customer \
  --runner ./runner.js \
  --schema entity_graph \
  --json
```

The command also accepts `--fallback compromise` or `--fallback none`, which choose what
happens when no model is available, and `--dry-run`, which validates the specs and
prints the extraction plan.

## Evidence and review tables

The following table lists the tables that relationship extraction uses:

| Table                             | Contract    | Purpose                                                                                                     |
| --------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------- |
| `__entity_relationship_evidence`  | Append-only | Raw accepted evidence from LLM extraction, profile joins, mention links, truthsets, or review-derived rows. |
| `__entity_relationship_decisions` | Append-only | Human or agent decisions: `confirm`, `reject`, `supersede`, `conflicted`.                                   |
| `__entity_relationship`           | Rebuilt     | Public current-state relationship table after compaction.                                                   |
| `__entity_relationship_edge`      | Internal    | Compiler staging surface; don't treat it as a public contract.                                              |

Evidence rows carry `relation_type`, the endpoint IDs, `evidence_kind`, the source
document and chunk IDs, span offsets, the exact evidence excerpt, confidence, the
ontology version, model metadata, a review flag, and timestamps.

## Validation and rejection reasons

The runtime rejects model output before it persists anything when any of the following
checks fails:

| Reason                      | What failed                                                                 |
| --------------------------- | --------------------------------------------------------------------------- |
| `missing_extractions_array` | Response didn't contain `extractions: []`.                                  |
| `schema_violation`          | A row is missing required fields or wrong types.                            |
| `invalid_confidence`        | Confidence isn't finite or is outside `[0, 1]`.                             |
| `self_relationship`         | Left and right entity IDs are identical.                                    |
| `candidate_pair_mismatch`   | Endpoint pair or `relation_type` wasn't in the allowed candidate set.       |
| `invalid_span`              | Span offsets are non-integer, inverted, or outside the chunk.               |
| `evidence_excerpt_mismatch` | The excerpt doesn't exactly match `chunk_text.slice(span_start, span_end)`. |

Rejected rows are audit material. Don't patch them into the evidence table by hand.

## Review and compaction

At extraction, each evidence row gets a `review_flag` from its relation's
`review_thresholds`:

| Flag            | Condition                    |
| --------------- | ---------------------------- |
| `auto_merge`    | `confidence >= auto_confirm` |
| `agent_applied` | `confidence >= 0.75`         |
| `agent_review`  | `confidence >= review`       |
| `eval_sample`   | `confidence >= auto_reject`  |
| `unresolved`    | Lower than `auto_reject`     |

To export the rows for review, run the following command:

```bash
dogsled entity-graph relationships review export \
  --runner ./runner.js \
  --schema entity_graph \
  --yaml
```

The export labels each row with its stored `review_flag`, and shows `human_review` as
`agent_review`. For rows without a stored flag, such as older or manually loaded rows,
it falls back to fixed thresholds:

| Label           | Default threshold    |
| --------------- | -------------------- |
| `auto_merge`    | `confidence >= 0.92` |
| `agent_applied` | `confidence >= 0.75` |
| `agent_review`  | `confidence >= 0.55` |
| `unresolved`    | Lower than 0.55      |

Without `--all`, the export returns only `agent_review`, `eval_sample`, and
`unresolved` rows.

To apply reviewed decisions, run the following command:

```bash
dogsled entity-graph relationships review apply ./review/relationship_decisions.yml \
  --runner ./runner.js \
  --json
```

The runner module must export `query(sql, params)`. A decision file is a YAML or JSON
array of rows, or an object with a `rows` array:

```yaml
rows:
  - relationship_id: customer_42:competes_with:customer_77
    evidence_id: ev_001
    decision: confirm
    decided_by: human:ops
    rationale: Same market and explicit wording in contract addendum.
```

To rebuild the public table, run the following command:

```bash
dogsled entity-graph relationships compact \
  --runner ./runner.js \
  --schema entity_graph \
  --json
```

To inspect the generated SQL before you change warehouse state, add `--dry-run`:

```bash
dogsled entity-graph relationships compact \
  --schema entity_graph \
  --dry-run \
  --json
```

Compaction aggregates the log-odds of accepted evidence, applies review decisions, caps
per-source diversity, keeps conflicts with `rank='conflicted'`, and writes the public
`__entity_relationship` table.

## See also

- [Entity graph](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/guides/entity-graph.md): public contracts and the end-to-end
  flow.
- [Mention extraction](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/reference/advanced/mention-extraction.md): the `__document_mentions` rows that
  relationship extraction reads.
- [SDK generation](https://github.com/bobsled-inc/dogsled-core/blob/main/docs/reference/advanced/sdk-codegen.md): typed relationship traversal through generated
  clients.

## Quality checklist

- Prerequisites met: `SCHEMA.__chunks` exists (for example, a view over
  `<resource>__chunks`) and
  `__entity_profile` is materialized **before** running construction.
- Every spec is `spec_version: '0.2'`, flat under `entity-graph/`, with the
  right `type:` discriminant.
- `relationship_ontology`: each `relation_type` is unique lower_snake_case;
  `left_entity`/`right_entity` are real entity-graph entity types;
  `exclusive_with` is symmetric.
- `mention_extraction`: `ontology_ref` matches the ontology `name`;
  `extraction_role` matches a `platform.models` role.
- `relationship_extraction`: `ontology_ref` matches; `extraction.role` matches a
  `platform.models` role; `constrained_decoding` and `require_span_evidence`
  stay `true`.
- `platform.models` declares both roles; `platform.budget` caps cost/RPM.
- Run order is mentions → relationships → review → compact; consumers read
  public `__entity_relationship` / `__document_mentions`.

## Related skills

- **`add-file-storage-source`** — upstream: parse, token-chunk, and embed
  documents into `<resource>__chunks`, which feeds the `__chunks` table that mention
  extraction reads.
- **`entity-resolution`** — upstream: resolve entities into `__entity_profile`,
  the table mentions resolve against. Construction runs only after this.
- **`dogsled-model-spec`** — the broader data-model reference for the tables involved.
