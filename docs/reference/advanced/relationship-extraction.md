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

- [Entity graph](../../guides/entity-graph.md): public contracts and the end-to-end
  flow.
- [Mention extraction](mention-extraction.md): the `__document_mentions` rows that
  relationship extraction reads.
- [SDK generation](sdk-codegen.md): typed relationship traversal through generated
  clients.
