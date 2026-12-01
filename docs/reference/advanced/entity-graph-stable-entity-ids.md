# Entity graph stable entity IDs

The entity graph keeps the ID that downstream systems use separate from the shape of
the current connected component. This page explains the three IDs that clustering
produces, how they change when records merge and split, and how to inspect them. In
short:

- Use `entity_id` as the durable serving identifier.
- Treat `cluster_id` as a backward-compatible alias for `entity_id` in serving tables.
- Use `component_id` only when you need to debug the current graph shape.

Connected components can change when new records arrive, when existing entities merge,
or when a reviewed split removes an edge. Stable entity IDs keep the identity that BI,
CRM, marketing, and activation systems already know.

## Configuration

Stable IDs are the default policy. You can leave `entity_id_policy` out of a resolution
spec, or include it to make the behavior clear to readers:

```yaml
entity_id_policy:
  strategy: stable
  new_id: component_id
  merge: oldest_entity_id
  split: preserve_anchor
```

Each field accepts only the value shown. The following table explains the values:

| Field                     | Meaning                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------- |
| `strategy: stable`        | Assign IDs through the append-only entity ID event log.                                       |
| `new_id: component_id`    | A brand-new connected component receives its current `component_id` as its first `entity_id`. |
| `merge: oldest_entity_id` | When multiple prior entities merge, the oldest existing entity ID wins.                       |
| `split: preserve_anchor`  | When a prior entity splits, the old ID stays with the component containing the anchor record. |

## ID semantics

Clustering produces three related IDs:

| ID             | Stability                                                                 | Use it for                                                                                 |
| -------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `entity_id`    | Stable across reruns, lower-sorting arrivals, merges, and reviewed splits | External joins, clean views, profiles, survivorship, activation, and downstream references |
| `cluster_id`   | Compatibility alias for `entity_id`                                       | Existing consumers that still expect `cluster_id`                                          |
| `component_id` | Topology ID, recomputed from the current connected component              | Debugging split and merge topology, and understanding why a run changed                    |

Don't use `component_id` as a durable foreign key, because it changes when the graph
shape changes. Use `entity_id` in new queries and dashboards.

## How clustering assigns IDs

`dogsled entity-graph resolve cluster` runs the connected-components stage and then
assigns stable entity IDs before it rebuilds the serving tables:

1. Build the current components from auto-merge pairs and applied `merge` review
   decisions.
1. If the stable ID tables are empty, backfill entity ID events from the existing
   `__clusters` table. Existing projects need no manual migration.
1. Append assignment events for new records, moves, merges, splits, and reactivations.
1. Rebuild the snapshot tables from the event log.
1. Rebuild `__clusters` and `__crosswalks` with `entity_id`, `cluster_id`, and
   `component_id`.

The event log is append-only. Because clustering rebuilds the snapshot tables from it,
you can run clustering again and get the same result.

## Merge, split, and reactivation rules

The following sections describe how IDs change in each case.

### New lower-sorting record

If a record with a lower lexical ID joins an existing entity, the connected
component's `component_id` can change. The public `entity_id` doesn't change.

### Merge

When two existing entities become one component, the oldest existing `entity_id` wins.
Clustering writes the losing IDs to `__entity_id_aliases` as active aliases.

For example:

| Before                            | After merge                                                    |
| --------------------------------- | -------------------------------------------------------------- |
| `a` and `z` are separate entities | `a` stays the `entity_id`; `z` becomes an active alias for `a` |

### Split

When a reviewed split separates records again, clustering keeps the prior ID on the
component that contains the anchor record. If a component that splits off had an alias
ID before, clustering can reactivate that ID and supersede the alias row.

For example:

| Step                           | Result                                                           |
| ------------------------------ | ---------------------------------------------------------------- |
| `z` merged into `a`            | active alias: `entity_id = a`, `alias_entity_id = z`             |
| `z` later splits away from `a` | `z` reclaims `entity_id = z`; the alias row gets `superseded_at` |

### Missing records

A record that's absent from the current source data is also absent from
`__entity_id_current` and the current serving tables. The event log and the record map
keep its historical assignment, so that clustering handles the record consistently if
it comes back.

## Output tables

Stable ID assignment adds or enriches the following tables:

| Table suffix                                              | Purpose                                                                                                        |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `__components`                                            | Current connected components. `component_id` reflects current graph topology.                                  |
| `__entity_id_events`                                      | Append-only assignment log. Contains `assign`, `move`, `alias`, `split`, `reactivate`, and backfill events.    |
| `__entity_id_record_map`                                  | Latest known assignment per record from the event log, including historical records that might not be current. |
| `__entity_id_current`                                     | Current live records joined to their stable `entity_id`.                                                       |
| `__entity_id_aliases`                                     | Active and superseded aliases created by merges and cleared by reactivation.                                   |
| `__clusters`                                              | Current serving membership with `entity_id`, `cluster_id`, `component_id`, record metadata, and confidence.    |
| `__crosswalks`                                            | Source-record-to-entity lookup with `entity_id`, `cluster_id`, `component_id`, source keys, and confidence.    |
| `__entity_profile`, `__entity_quality`, `__golden_record` | Downstream profile, quality, and survivorship outputs keyed by stable `entity_id`.                             |

To build a clean view of each source table with entity graph columns, set the following
in the resolution spec:

```yaml
profile:
  views:
    enabled: true
    name_pattern: '{source_table}_clean'
    include_entity_graph_metadata: true
```

When `include_entity_graph_metadata` is `true`, which is the default, clean views
include the following columns:

| Column                          | Meaning                                           |
| ------------------------------- | ------------------------------------------------- |
| `ENTITY_GRAPH_ENTITY_ID`        | Stable entity ID for the source row.              |
| `ENTITY_GRAPH_CLUSTER_ID`       | Compatibility alias for `ENTITY_GRAPH_ENTITY_ID`. |
| `ENTITY_GRAPH_COMPONENT_ID`     | Current connected component ID.                   |
| `ENTITY_GRAPH_CONFIDENCE_SCORE` | Row-level entity assignment confidence.           |

If a source table already has a column with one of these names, clean view generation
stops with an error, so that the view doesn't expose duplicate or ambiguous columns.

## Inspect IDs

To get an entity ID summary after a cluster run, pass `--json` to `resolve cluster`:

```bash
dogsled entity-graph resolve cluster company --runner ./runner.js --json
```

Each `entities[]` entry in the JSON response can include the following summary:

```json
{
  "entity_id_summary": {
    "new_ids": 3,
    "reused_ids": 120,
    "merged_ids": 2,
    "split_ids": 1,
    "reactivated_ids": 1,
    "alias_count": 2
  }
}
```

To inspect the current entity and its evidence, run `resolve inspect cluster`:

```bash
dogsled entity-graph resolve inspect cluster \
  --entity company \
  --entity-id <entity_id> \
  --runner ./runner.js \
  --json
```

The command also accepts `--cluster-id` as an alias for `--entity-id`, for
compatibility:

```bash
dogsled entity-graph resolve inspect cluster \
  --entity company \
  --cluster-id <entity_id> \
  --runner ./runner.js \
  --json
```

If you pass both flags, their values must match. Different values cause a validation
error.

The JSON response includes the following fields:

| Field                    | Meaning                                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `entity_id`              | Canonical stable ID from current cluster evidence.                                                                |
| `cluster_id`             | Compatibility alias from current cluster evidence.                                                                |
| `executed`               | `false` when no runner is provided and the command only emits SQL.                                                |
| `found`                  | `true` only when current members, crosswalks, or golden-record rows exist. Audit-only hits return `found: false`. |
| `members`                | Current rows from `__clusters`.                                                                                   |
| `crosswalks`             | Current rows from `__crosswalks`.                                                                                 |
| `golden_record`          | Current survivorship rows for the entity.                                                                         |
| `contributing_decisions` | Latest review decisions that contributed to the current component.                                                |
| `audit`                  | Matching audit events, when present.                                                                              |

## Useful queries

The following query finds the current records for an entity:

```sql
SELECT record_id, source_ref, source_system, source_entity_id, component_id
FROM entity_graph.company__clusters
WHERE entity_id = '<entity_id>'
ORDER BY source_ref, record_id;
```

The following query finds active aliases:

```sql
SELECT entity_id, alias_entity_id, alias_reason, created_at
FROM entity_graph.company__entity_id_aliases
WHERE superseded_at IS NULL
ORDER BY created_at DESC;
```

The following query finds reactivated IDs:

```sql
SELECT record_id, entity_id, previous_entity_id, component_id, created_at
FROM entity_graph.company__entity_id_events
WHERE event_type = 'reactivate'
ORDER BY created_at DESC;
```

The following query joins downstream data through the crosswalk:

```sql
SELECT cw.entity_id, cw.source_system, cw.source_entity_id, p.display_name
FROM entity_graph.company__crosswalks cw
JOIN entity_graph.company__entity_profile p
  ON cw.entity_id = p.entity_id;
```

## Guidance for downstream consumers

Follow these practices when you read entity graph IDs:

- Use `entity_id` or `ENTITY_GRAPH_ENTITY_ID` for new work.
- Read `cluster_id` only for backward compatibility.
- Don't store `component_id` outside debugging workflows.
- After a merge, expect old entity IDs to appear in `__entity_id_aliases`.
- After a split and reactivation, expect an alias row to have `superseded_at` and the
  reactivated ID to appear in current tables again.
