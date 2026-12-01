# Lineage

This page shows how to trace where model columns and entity attributes come from, so
that you can check the effect of a change before you make it. It's for engineers and
coding agents that change sources, models, or entity graph specs.

For a short introduction to model lineage, see
[Build models](../../guides/build-models.md). Dogsled has two kinds of lineage:

- **Model lineage:** static model and column lineage, from model files. Use it before
  you change model expressions, source schemas, joins, or filters.
- **Entity graph lineage:** saved attribute provenance for resolved entity profiles.
  Use it before you change survivorship rules, resolution inputs, or upstream columns
  that feed golden records.

Each kind answers different questions, as the following table shows:

| Question                                             | Command                        |
| ---------------------------------------------------- | ------------------------------ |
| Which models depend on this model or source?         | `dogsled model lineage`        |
| Which columns feed this model column?                | `dogsled model lineage`        |
| Which entity attributes depend on this source field? | `dogsled entity-graph lineage` |
| Which attributes have incomplete provenance?         | `dogsled entity-graph lineage` |

## Model lineage

To show the dependency graph of one integration's models, run `dogsled model lineage`:

```bash
dogsled model lineage --integration duckdb
```

To get model and column lineage in a form that programs can read, add `--json` or
`--yaml`:

```bash
dogsled model lineage --integration duckdb --json
dogsled model lineage --integration duckdb --yaml
```

To focus on one model column, add `--column`:

```bash
dogsled model lineage --integration duckdb --column fct_orders.ORDER_ID --json
dogsled model lineage --integration duckdb --column fct_orders.ORDER_ID --yaml
```

The JSON and YAML output have the same shape. For each integration in `integrations`,
they include the following lists:

- `models`: one entry for each model, with `name`, `refs` (the models it reads),
  `source_refs`, `materialization`, `trust_tier`, and `effective_trust_tier`.
- `column_lineage`: one entry for each output column, with `model`, `column`,
  `upstream` (the columns that feed it), and `isComplete`.

Treat `isComplete: false` as a signal to review the column. It means that Dogsled
reached a lineage boundary that it doesn't guess through, such as `raw_sql`, a
subquery, a reshaping operation, or an agentic model.

### What model column lineage traces

Model lineage reads each model's parsed expressions and records the upstream columns
that they reference. It also includes the dependencies that decide which rows exist.
The following table shows how each construct appears:

| Construct                                     | Behavior                                                                                           |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Column expressions                            | Dogsled lists the upstream columns that the expression references.                                 |
| `include_all_columns`                         | Passed-through source columns map one to one, when Dogsled knows the source schema.                |
| `joins[].on`                                  | Dogsled adds the join's columns to the output columns that reference the joined table.             |
| `source.filter`, `where`, `having`, `qualify` | Dogsled adds the filter's columns to every output column, because filters decide which rows exist. |
| `raw_sql`, subqueries                         | The entry has `isComplete: false`.                                                                 |
| `flatten_json`, `pivot`, `unpivot`            | The entry has `isComplete: false`.                                                                 |
| Agentic model outputs                         | The entry has no upstream columns and `isComplete: false`.                                         |

## Entity graph lineage

To preview attribute provenance without writing to the warehouse, compile it with
`--dry-run`:

```bash
dogsled entity-graph lineage compile --dry-run --json
```

To save the provenance in the `lineage` table of the entity graph schema,
`entity_graph.lineage` by default, compile it with a runner:

```bash
dogsled entity-graph lineage compile --runner ./runner.js --json
```

To query the provenance of one entity attribute, run `dogsled entity-graph lineage`:

```bash
dogsled entity-graph lineage --entity company --attribute name --runner ./runner.js --json
```

The runner module exports `run(sql)` for `compile` and `query(sql)` for queries.

Entity graph lineage rows describe the schema by default, so their `entity_id` is
`null`. They map survivorship attributes to resolution input references and source
columns, including standardization transforms and `is_complete`. For the table schema,
SQL examples, and the `explain` integration, see the
[entity graph lineage guide](entity-graph-lineage-guide.md).

## Check a change

Before you remove, rename, or materially change a source field, a model column, or a
survivorship attribute, follow these steps:

1. Get the model lineage of the model or column that you plan to change:

   ```bash
   dogsled model lineage --integration duckdb --column stg_orders.ORDER_ID --json
   ```

   For output that people read in a handoff or a pull request, use `--yaml` instead.

1. If the change feeds resolved entities, compile the entity lineage with `--dry-run`:

   ```bash
   dogsled entity-graph lineage compile --dry-run --json
   ```

1. Query the saved entity lineage of the affected attributes:

   ```bash
   dogsled entity-graph lineage --entity company --attribute name --runner ./runner.js --json
   ```

1. Don't merge the change until someone reviews each of the following results:
   - A removed or renamed column appears in a lineage row with `is_complete` set to
     `true`.
   - The change increases the number of rows with `is_complete` set to `false`.
   - A change to a survivorship `source_order` switches the winning source table for a
     critical attribute.

1. After you merge the change and run the updated pipeline, refresh the saved lineage:

   ```bash
   dogsled entity-graph lineage compile --runner ./runner.js --json
   ```

## Change checklist

Whether you or a coding agent change extraction specs, models, resolution specs, or
survivorship specs, complete the following checklist:

- Inspect the model lineage of the changed models or columns.
- When entity graph specs exist, inspect the entity lineage of the affected resolved
  attributes.
- List every row with `isComplete: false` in the pull request's risk notes.
- Add or update tests when lineage behavior changes.
- Update the documentation when the meaning of a command or the shape of its output
  changes.

## Related pages and skills

- [Model lineage quick start](../../../packages/model-spec/docs/lineage-quickstart.md)
- [Entity graph lineage guide](entity-graph-lineage-guide.md)
- [Entity graph authoring guide](entity-graph-authoring-guide.md)
- [Lineage skill](../../../.agents/skills/lineage/SKILL.md)
