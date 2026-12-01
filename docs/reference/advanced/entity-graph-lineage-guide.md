# Entity graph column-level lineage

Column-level lineage records which source table feeds each attribute of an entity
profile. This page explains how to compile lineage, query it, and use it to judge the
effect of an upstream change. It's for operators and coding agents that maintain
resolution and survivorship specs.

For the stable entity ID model, see
[Entity graph stable entity IDs](entity-graph-stable-entity-ids.md). For the full
authoring loop, see the [Entity graph authoring guide](entity-graph-authoring-guide.md).
For model and column lineage across a whole project, see the
[Dogsled lineage guide](lineage-guide.md).

## Before you begin

- Add at least one survivorship spec to the entity graph spec directory. Lineage comes
  from survivorship attribute rules, so `lineage compile` fails without one. It skips,
  with a warning, any survivorship spec that has no matching resolution spec.
- To write lineage rows, use a SQL runner module that exports `run(sql)`. To query
  them, use one that exports `query(sql)`.

## How lineage rows are built

`dogsled entity-graph lineage compile` pairs each survivorship spec with its resolution
spec. For each attribute rule, it writes one row for every source alias in the rule's
`source_order` list:

- If the alias names one of the resolution spec's inputs, the row has
  `is_complete = true` and `source_table` is that input's fully qualified table.
- If the alias doesn't name an input, the row has `is_complete = false` and an empty
  `source_table`.
- If `source_order` is empty, the command writes one row with `is_complete = false`.

The `source_column` value is the attribute name, because the resolution pipeline
standardizes fields without renaming them. The `transform_ref` value lists the
standardize transforms for that field, separated by commas.

Each refresh runs the following statements:

1. Create the lineage table if it doesn't exist.
1. Delete the entity type's existing rows that have a `NULL` `entity_id`.
1. Insert the new rows.
1. Write a `lineage_refresh` event with category `mutation` to
   `entity_graph.audit_log`.

Because the command deletes before it inserts, you can run it again safely.

## The lineage table

`lineage compile` writes to the `lineage` table in the contract schema, which is
`entity_graph` unless you pass `--contract-schema`. Any BI tool or pipeline that can
read that schema can query the table. The table has the following columns:

| Column           | Type        | Description                                                                 |
| ---------------- | ----------- | --------------------------------------------------------------------------- |
| `entity_type`    | `VARCHAR`   | The entity name from the survivorship spec, such as `company`.              |
| `entity_id`      | `VARCHAR`   | Always `NULL`. The compile step writes schema-level rows only.              |
| `attribute`      | `VARCHAR`   | The survivorship attribute.                                                 |
| `profile_table`  | `VARCHAR`   | The profile table, `ENTITY__entity_profile`.                                |
| `profile_column` | `VARCHAR`   | The attribute's column in the profile, which is its profile alias if set.   |
| `source_system`  | `VARCHAR`   | The source alias from `source_order`, or `NULL` when the list is empty.     |
| `source_table`   | `VARCHAR`   | The fully qualified input table. Empty when `is_complete` is `false`.       |
| `source_column`  | `VARCHAR`   | The attribute name.                                                         |
| `field_path`     | `VARCHAR`   | Reserved for nested fields. Always `NULL`.                                  |
| `transform_ref`  | `VARCHAR`   | The standardize transforms for the field, such as `lowercase,trim`.         |
| `transform_step` | `VARCHAR`   | `standardize` when the field has transforms, otherwise `NULL`.              |
| `is_complete`    | `BOOLEAN`   | `false` when a source alias doesn't resolve to an input, or none is listed. |
| `loaded_at`      | `TIMESTAMP` | When the refresh ran.                                                       |

## Compile lineage

Before you compile entity lineage after a model change, check the model side with
`dogsled model lineage`:

```bash
dogsled model lineage --integration HANDLE --column MODEL.COLUMN --json
dogsled model lineage --integration HANDLE --column MODEL.COLUMN --yaml
```

Replace `HANDLE` with the name of a `type: integration` file and `MODEL.COLUMN`
with the model column to trace. You need `--integration` only when the project defines
more than one integration.

To preview and then write the entity graph lineage rows, run the following commands:

```bash
# Preview what would be written (no warehouse writes)
dogsled entity-graph lineage compile --dry-run --json

# Write to entity_graph.lineage (idempotent DELETE+INSERT per entity type)
dogsled entity-graph lineage compile --runner ./runner.js --json

# Read survivorship specs from a specific directory
dogsled entity-graph lineage compile --spec-dir ./entity-graph --runner ./runner.js --json
```

Without `--runner`, `lineage compile` also previews: the JSON output lists the SQL
statements for each entity type instead of running them. To write to another schema,
pass `--contract-schema NAME`.

## Query lineage

The `dogsled entity-graph lineage` command returns the lineage rows for one attribute.
It needs both `--entity` and `--attribute`:

```bash
# One attribute
dogsled entity-graph lineage --entity company --attribute name --runner ./runner.js --json

# As Markdown
dogsled entity-graph lineage --entity company --attribute name --runner ./runner.js --format markdown
```

The `--format` flag also accepts `table`. With `--entity-id`, the command returns the
rows for that entity plus the schema-level rows that `lineage compile` writes. Without
`--runner`, the command prints the SQL query instead of running it.

To query across entity types or attributes, use SQL:

```sql
-- Complete lineage for all company attributes
SELECT attribute, source_system, source_table, source_column, transform_ref
FROM entity_graph.lineage
WHERE entity_type = 'company'
  AND is_complete = true
ORDER BY attribute, source_table;

-- Attributes with incomplete lineage (need attention)
SELECT entity_type, attribute, COUNT(*) AS incomplete_rows
FROM entity_graph.lineage
WHERE is_complete = false
GROUP BY entity_type, attribute
ORDER BY entity_type, attribute;

-- Which entity attributes depend on a specific source column?
SELECT entity_type, attribute, source_table, transform_ref
FROM entity_graph.lineage
WHERE source_table = 'raw.salesforce.accounts'
  AND source_column = 'Name'
ORDER BY entity_type, attribute;
```

## Lineage in entity explanations

The `dogsled entity-graph explain` command returns rows grouped by a `section` field.
For an entity, one of the sections is `lineage_provenance`:

```bash
dogsled entity-graph explain --subject entity --id ENTITY_ID --runner ./runner.js --json
```

Replace `ENTITY_ID` with the entity's `entity_id`. Each `lineage_provenance` row names an
attribute in `subject_id` and its upstream source table in `payload`. The rows come
from `entity_graph.lineage` rows whose `entity_type` matches the entity's type in the
`entity_graph.entity_profiles` contract view.

## Assess an upstream change

Before you change a model column, a resolution input, or a survivorship rule, query
lineage to see which attributes depend on it. For example, the following query finds
the attributes that read the `Name` column of `raw.salesforce.accounts`:

```sql
SELECT entity_type, attribute, is_complete
FROM entity_graph.lineage
WHERE source_table = 'raw.salesforce.accounts'
  AND source_column = 'Name';
```

The following table lists common changes and how they show up in lineage:

| Change                                                     | Risk        | Signal                                                                   |
| ---------------------------------------------------------- | ----------- | ------------------------------------------------------------------------ |
| Rename or remove a source column                           | High        | Any `is_complete=true` row with that `source_column` loses data silently |
| Point a `source_order` alias at a name that isn't an input | Medium      | The attribute gains an `is_complete=false` row                           |
| Add a new source alias to `source_order`                   | Low         | New rows appear; no existing rows change                                 |
| Reorder `source_order`                                     | Medium      | A different `source_table` can win; compile with `--dry-run` and compare |
| Remove a source alias from `source_order`                  | Medium–High | The attribute can fall through to another source or become incomplete    |

To check an upstream schema change before you merge it, follow these steps:

1. Run `lineage compile --dry-run` and confirm the expected rows.
1. Check that no `is_complete=true` row references the removed or renamed column.
1. If new `is_complete=false` rows appear, decide whether you can accept the lost
   traceability.
1. After the change, run `lineage compile --runner ./runner.js` to refresh the rows.

## Lineage refresh history

Each refresh writes a `lineage_refresh` event to the audit log. Its payload holds the
entity type and the row counts. The following query lists the refreshes, newest first:

```sql
-- Lineage refreshes, newest first
SELECT a.payload->>'entity_type' AS entity_type,
       a.payload->>'complete_count' AS complete_rows,
       a.payload->>'incomplete_count' AS incomplete_rows,
       a.occurred_at
FROM entity_graph.audit_log a
WHERE a.payload->>'kind' = 'lineage_refresh'
ORDER BY a.occurred_at DESC;
```

The `->>` operator works in DuckDB and PostgreSQL. Use your warehouse's JSON functions
elsewhere.

## Related pages

- [Dogsled lineage guide](lineage-guide.md): model lineage and mastered-attribute
  provenance across a project.
- [Model Spec lineage quick start](../../../packages/model-spec/docs/lineage-quickstart.md):
  static model and column lineage from YAML specs.
- [Entity graph authoring guide](entity-graph-authoring-guide.md): the full resolve,
  review, and survivorship loop.
- [Entity graph stable entity IDs](entity-graph-stable-entity-ids.md): how
  `entity_id` stays stable across runs.
- The [lineage skill](../../../.agents/skills/lineage/SKILL.md) and the
  [entity graph authoring skill](../../../.agents/skills/entity-graph-authoring/SKILL.md)
  for coding agents.
