# Trace model lineage

In this quickstart, you use `dogsled model lineage` to see which models and source
tables each model reads, and which upstream columns feed each output column. Lineage is
static analysis of your model YAML, so it needs no warehouse connection.

The quickstart continues the `shop` project from
[Get started](../../../docs/getting-started.md) and
[Build models](../../../docs/guides/build-models.md). That project has an integration
named `warehouse`, a source named `orders`, and two models: `customer_revenue` reads
`warehouse.orders`, and `top_customers` reads `customer_revenue`.

## Before you begin

Open a Dogsled project that has at least one model. The examples run `dogsled`. If you
installed Dogsled in the project folder, as in Get started, run `npx dogsled` instead.
If the project has several integrations, pass `--integration HANDLE` to choose one.

## Show the model graph

To list every model with its upstream sources and models, run the following command:

```bash
dogsled model lineage --integration warehouse
```

The output is similar to the following:

```text
customer_revenue [bronze]
  ← warehouse.orders (source)

top_customers [bronze]
  ← customer_revenue (model)
```

Each model shows its trust tier in brackets. Under it, each line shows a source or a
model that it reads.

To show one model, name it:

```bash
dogsled model lineage top_customers --integration warehouse
```

The output is similar to the following:

```text
top_customers [bronze]
  ← customer_revenue (model)
```

## Trace a column

To trace one output column to its upstream columns, pass `--column MODEL.COLUMN`. You
can't combine `--column` with model names.

```bash
dogsled model lineage --integration warehouse --column customer_revenue.total_amount
```

The output is similar to the following:

```text
customer_revenue.total_amount
  ← (unresolved).amount
```

The source is `(unresolved)` because the expression `sum(amount)` doesn't say which
table `amount` comes from. To resolve the source, qualify the column with a table alias.
The model's own source has the alias `t0`, and each join has the next alias: `t1`, `t2`,
and so on.

To resolve the source of `total_amount`, follow these steps:

1. In `models/customer_revenue.yml`, change the expression of `total_amount` to
   `sum(t0.amount)`.

1. Run the same command again:

   ```bash
   dogsled model lineage --integration warehouse --column customer_revenue.total_amount
   ```

   The output is similar to the following:

   ```text
   customer_revenue.total_amount
     ← warehouse.orders.amount
   ```

## Get structured output

To get the same data for scripts and coding agents, add `--json` or `--yaml`. Both
formats use one envelope. Use JSON for strict automation, and use YAML when a person or
an agent reads the result directly. Dogsled prints JSON by default when standard output
isn't a terminal, when `CI` is `1` or `true`, or when `DOGSLED_OUTPUT_FORMAT` is `json`.
To print the lineage of a column as JSON, run the following command:

```bash
dogsled model lineage --integration warehouse --column customer_revenue.total_amount --json
```

The output is similar to the following:

```json
{
  "command": "model.lineage",
  "executed": "2026-11-30T17:55:53.930Z",
  "warnings": [],
  "skipped": [],
  "integrations": [
    {
      "handle": "warehouse",
      "dialect": "duckdb",
      "models": [
        {
          "name": "customer_revenue",
          "refs": [],
          "source_refs": ["warehouse.orders"],
          "materialization": "table",
          "trust_tier": "bronze",
          "effective_trust_tier": "bronze"
        }
      ],
      "column_lineage": [
        {
          "model": "customer_revenue",
          "column": "total_amount",
          "upstream": [{ "alias": "t0", "source": "warehouse.orders", "column": "amount" }],
          "isComplete": true
        }
      ]
    }
  ]
}
```

The envelope has the following fields:

| Field                           | Meaning                                                                                                                                |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `executed`                      | The time that the command ran, as an ISO 8601 timestamp.                                                                               |
| `warnings`, `skipped`           | Project load warnings, and integrations that no selected model uses.                                                                   |
| `models[].refs`                 | The models that the model reads.                                                                                                       |
| `models[].source_refs`          | The sources that the model reads.                                                                                                      |
| `models[].trust_tier`           | The declared trust tier. A model without one is `bronze`.                                                                              |
| `models[].effective_trust_tier` | The lowest tier among the model and the models upstream of it. It's lower than `trust_tier` when an upstream model has a lower tier.   |
| `column_lineage[].upstream`     | The columns that feed the output column. `alias` and `source` appear only when the expression qualifies the column with a table alias. |
| `column_lineage[].isComplete`   | Whether Dogsled traced the column through its expression and the known source schemas.                                                 |

## What counts as complete

`isComplete: true` means that Dogsled traced the column through the parsed expressions
and the known source schemas. `isComplete: false` means that Dogsled found an opaque
boundary. The following constructs are opaque:

- `raw_sql(...)` expressions
- Subqueries
- `flatten_json`, `pivot`, and `unpivot`
- `include_all_columns`, when the upstream schema isn't available
- The output columns of agentic models

Incomplete lineage still helps. It shows reviewers exactly where Dogsled refuses to
infer where a value comes from.

## How dependencies are counted

Column lineage includes more than the inputs of a column's own expression:

- `include_all_columns` adds an identity edge for each passthrough source column when
  the source schema is known.
- Join `ON` references appear on each output column that uses a qualified column of the
  joined table.
- References in `source.filter`, `where`, `having`, and `qualify` appear on every output
  column, because they constrain which rows exist.

## Check the impact of a change

Lineage traces columns upstream. To find the columns that depend on a source or model
column that you plan to change, search the lineage of the whole project:

1. Get the lineage of every model as YAML or JSON:

   ```bash
   dogsled model lineage --integration warehouse --yaml
   ```

1. Search `column_lineage[].upstream` for the `source` and `column` that you plan to
   change. Each match is a column that depends on it.

1. Read the YAML of every model that has a column with `isComplete: false`. An opaque
   column can depend on the column even when it isn't listed.

1. If entity graph specs consume the model, also run entity lineage. For more
   information, see the [Lineage guide](../../../docs/reference/advanced/lineage-guide.md).

## Use lineage from code

`lineageProject()` returns the same data for each integration, and it adds
`columnLineage` for host applications. Each entry in `byIntegration` has the fields
`handle`, `dialect`, `models`, `columnLineage`, and `effectiveTiers`.

```ts
import { lineageProject } from '@bobsled-inc/dogsled/model-spec/project';

const result = await lineageProject(process.cwd(), {
  integration: 'warehouse',
  models: ['customer_revenue'],
});

const columns = result.byIntegration[0]?.columnLineage ?? [];
```

## What's next

- [Lineage guide](../../../docs/reference/advanced/lineage-guide.md): lineage across
  models and entity graphs.
- [Model Spec programmatic API](programmatic-api.md): call lineage, compile, run, and
  validate from code.
- [Profile a table](profiler-quickstart.md): check a table before you write a model.
