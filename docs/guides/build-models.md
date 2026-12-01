# Build models

A model is a YAML file that describes a table or view: what it reads, its columns as
SQL expressions, and how Dogsled materializes it. Dogsled compiles models to SQL for
your warehouse, orders them by the references between them, and runs them. This guide
shows how to add views, incremental models, seeds, tests, and lineage to a project.

## Before you begin

- Complete [Get started](../getting-started.md). This guide continues its `shop`
  project, which has an `orders` source, a `customer_revenue` model, and a `warehouse`
  integration.
- Install Dogsled locally, as Get started does, not globally. The seed and expectation
  examples use a runner module that imports `@bobsled-inc/dogsled/connections`, and
  Node.js doesn't resolve that import from a global installation.

## Connect to the warehouse

Models run through an integration whose `source_type` names the warehouse. In the
`shop` project, `integrations/warehouse.yml` points at the DuckDB file:

```yaml
spec_version: '1'
type: integration
name: warehouse
source_type: duckdb
connection:
  schema: analytics
auth:
  type: file
  path: .dogsled/dogsled.duckdb
```

Dogsled creates models in the schema that `connection.schema` names. Models run on
DuckDB, PostgreSQL, Snowflake, BigQuery, Databricks, and ClickHouse. Each warehouse
uses the same kind of file with its own connection fields. For example, the following
integration connects to PostgreSQL and reads the password from the `PG_PASSWORD`
environment variable:

```yaml
spec_version: '1'
auth_env_vars: [PG_PASSWORD]
type: integration
name: pg_warehouse
source_type: postgres
connection:
  host: db.example.com
  port: 5432
  database: analytics
  schema: marts
auth:
  type: password
  user: modeler
  password: ${{ env.PG_PASSWORD }}
```

Integrations that `dogsled extract run` reads from use different fields, such as
`password_env`. For more information, see
[Extract from databases](extract-from-databases.md).

When a project has more than one warehouse integration, pass `--integration` with the
integration name to every `dogsled model` command.

## Sources and models

A source declares a table that already exists in the warehouse. A model reads from a
source or from another model, which it names in `source.ref`:

- `INTEGRATION.SOURCE` refers to a source, for example `warehouse.orders`.
- `MODEL` refers to another model, for example `customer_revenue`.

To add a view of the customers who spent more than 100, follow these steps:

1. Create `models/top_customers.yml`:

   ```yaml
   spec_version: '0.2'
   type: model
   name: top_customers
   description: Customers whose orders total more than 100.
   grain: [customer]
   source:
     ref: customer_revenue
   columns:
     - name: customer
       expr: customer
     - name: total_amount
       expr: total_amount
   where: total_amount > 100
   materialization:
     type: view
   ```

   Every model needs a `description` and a `grain`, which lists the columns that
   identify a row.

1. Validate and run the models. `dogsled model validate` names any field that is
   missing or wrong:

   ```bash
   dogsled model validate --integration warehouse
   dogsled model run --integration warehouse
   ```

   The output is similar to the following:

   ```text
   ✓ customer_revenue (3 columns)
   ✓ top_customers (2 columns)
   Validated 2 model(s): 2 passed
   ...
   ✓ customer_revenue: executed.
   ✓ top_customers: executed.
   ✓ Executed 2 model operation(s).
   ```

Dogsled builds `customer_revenue` first, because `top_customers` reads from it. To
run one model, name it, as in `dogsled model run top_customers`. To print the SQL plan
without running it, add `--dry-run`.

## Materializations

The `materialization.type` field sets what Dogsled creates in the warehouse. The
following table lists the types:

| `materialization.type` | Result                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `view`                 | A view.                                                                                                                                 |
| `table`                | A table that Dogsled rebuilds on every run.                                                                                             |
| `incremental`          | A table that Dogsled updates instead of rebuilding.                                                                                     |
| `ephemeral`            | Nothing in the warehouse. Models that read it inline it as a common table expression.                                                   |
| `snapshot`             | A type 2 slowly changing dimension, which keeps the history of each `unique_key` in `valid_from`, `valid_to`, and `is_current` columns. |
| `dynamic_table`        | A Snowflake dynamic table.                                                                                                              |
| `materialized_view`    | A materialized view on Snowflake, BigQuery, PostgreSQL, or Databricks.                                                                  |

For the options of each type and the warehouses that support it, see the
[materializations reference](../../packages/model-spec/docs/materializations-reference.md).

An incremental model updates rows in place instead of rebuilding the table. Its
`strategy` is `merge` (the default), `delete_insert`, or `append`. `merge` and
`delete_insert` need a `unique_key`. `incremental_filter` limits the rows that each
run reads, and `append` requires it.

To add a model that keeps one row of revenue for each order day, follow these steps:

1. Create `models/daily_revenue.yml`:

   ```yaml
   spec_version: '0.2'
   type: model
   name: daily_revenue
   description: Revenue per order day.
   grain: [order_day]
   source:
     ref: warehouse.orders
   columns:
     - name: order_day
       expr: CAST(ordered_at AS DATE)
     - name: revenue
       expr: SUM(amount)
   group_by: [order_day]
   materialization:
     type: incremental
     strategy: merge
     unique_key: order_day
   ```

1. Run the model and query the result:

   ```bash
   dogsled model run daily_revenue --integration warehouse
   dogsled query "SELECT * FROM analytics.daily_revenue ORDER BY order_day" --db-path .dogsled/dogsled.duckdb
   ```

   The output is similar to the following:

   ```text
   order_day	revenue
   2026-01-03T00:00:00.000Z	120.5
   2026-01-04T00:00:00.000Z	80
   2026-01-09T00:00:00.000Z	42.25
   2026-02-01T00:00:00.000Z	300
   2026-02-11T00:00:00.000Z	15.75
   ```

Models also take `joins`, `having`, `qualify`, `dedupe`, `order_by`, `windows`,
`union`, `pivot`, `unpivot`, `flatten_json`, `pre_hook`, `post_hook`, and other
fields. For the full list, see the [model reference](../reference/project-files.md#models).

## Seeds

Seeds are small CSV files, such as mappings and reference lists, that Dogsled loads
as tables. `dogsled model seed load` compiles a seed to SQL for the warehouse that
`--dialect` names, which the command requires. To run that SQL, the command also
needs a runner: a small module that executes SQL in your warehouse.

To load a seed of customer regions, follow these steps:

1. Create `seeds/data/regions.csv`:

   ```csv
   customer,region
   ada,north
   grace,south
   linus,north
   ```

1. Create `seeds/regions.yml`:

   ```yaml
   spec_version: '0.2'
   type: seed
   name: regions
   description: Customer to sales region.
   payload:
     format: csv
     path: data/regions.csv
   schema:
     columns:
       - { name: customer, type: STRING }
       - { name: region, type: STRING }
   materialization:
     type: table
     target_schema: analytics
     on_conflict: replace
   ```

1. Create `runner.mjs`, which runs SQL in the DuckDB file through Dogsled's DuckDB
   connection:

   ```js
   import { buildDuckDbRunner } from '@bobsled-inc/dogsled/connections';

   async function withRunner(method, sql) {
     const runner = await buildDuckDbRunner({
       spec_version: '1',
       type: 'integration',
       name: 'warehouse',
       source_type: 'duckdb',
       connection: { schema: 'analytics' },
       auth: { type: 'file', path: '.dogsled/dogsled.duckdb' },
     });
     try {
       return await runner[method](sql);
     } finally {
       await runner.close?.();
     }
   }

   export const run = (sql) => withRunner('run', sql);
   export const query = (sql) => withRunner('query', sql);
   ```

1. Validate and load the seed, and then query the new table:

   ```bash
   dogsled model seed validate
   dogsled model seed load --dialect duckdb --runner ./runner.mjs
   dogsled query "SELECT * FROM analytics.regions ORDER BY customer" --db-path .dogsled/dogsled.duckdb
   ```

   The output is similar to the following:

   ```text
   customer	region
   ada	north
   grace	south
   linus	north
   ```

To use a seed in a model, declare its table as a source, like any other table. To
compare the loaded table with the CSV file, run `dogsled model seed diff` with the same
`--dialect` and `--runner` flags. The command needs `unique_columns` or primary-key
columns in the seed's schema.

## Test your models

Dogsled turns columns marked `primary_key: true` or `not_null: true`, and the entries
of a model's `tests` list, into data tests. To print the SQL of those tests, run
`dogsled model test`:

```bash
dogsled model test customer_revenue --integration warehouse
```

The output is similar to the following:

```text
-- customer_revenue: customer_not_null
SELECT * FROM "analytics"."customer_revenue" WHERE customer IS NULL;
...
✔ Generated 2 test(s).
```

Expectations check a built model and report violations. To add two expectations to
`models/customer_revenue.yml` and run them, run the following commands:

```bash
cat >> models/customer_revenue.yml <<'EOF'
expect:
  - kind: row_count_between
    min: 1
    max: 100
  - kind: accepted_values
    column: customer
    values: [ada, grace, linus]
EOF
dogsled model expect run --integration warehouse --runner ./runner.mjs
```

The output is similar to the following:

```text
✔ customer_revenue: row_count_between row_count
✔ customer_revenue: accepted_values customer
```

Without `--runner`, `dogsled model expect run` prints the SQL instead of running it.
With a runner, the command exits with code 2 when an expectation fails. The
expectation kinds are `primary_key`, `non_null`, `unique`, `in_range`, `regex`,
`accepted_values`, `row_count_between`, `schema_contains`, `expression`, and `custom`.

## Show lineage

To show the models and sources that a model reads from, run `dogsled model lineage`:

```bash
dogsled model lineage top_customers --integration warehouse
```

The output is similar to the following:

```text
top_customers [bronze]
  ← customer_revenue (model)
```

The label in brackets is the model's trust tier. To show the columns that feed one
model column, pass `--column MODEL.COLUMN`. The command goes up one step, so run it
again for each upstream column. An upstream column shows as `(unresolved)` when the
model doesn't qualify it with a table alias, such as `t0`. For more information, see
[Trace model lineage](../../packages/model-spec/docs/lineage-quickstart.md). To print
the full graph as JSON, pass `--json`.

## Other model commands

The `dogsled model` command group also includes the following commands:

- `dogsled model compile -o build/` writes the compiled SQL to files. With
  `--include-metadata`, it also writes the metrics, relationships, and verified
  queries as JSON.
- `dogsled model dry-run` runs the compiled `SELECT` statements without creating
  anything. `--mode` is `parse`, `limit0` (the default), or `sample`, which reads the
  number of rows that `--row-limit` sets.
- `dogsled model profile TABLE` samples a warehouse table and reports column types,
  formats, keys, and anomalies. `dogsled model profile suggest cleaning TABLE`
  proposes cleaning expressions. For a walkthrough, see
  [Profile a table](../../packages/model-spec/docs/profiler-quickstart.md).
- `dogsled model generate --fromsql query.sql --sources sources/` turns a Snowflake
  `SELECT` statement into model files. Each common table expression becomes an
  ephemeral model.
- `dogsled model init` creates a model project with example files.
- `dogsled model models list` lists prebuilt model packages, and
  `dogsled model models install PACKAGE` copies one into your project.
- `dogsled model ossie import` and `dogsled model ossie export` exchange models in
  the Apache Ossie (incubating) format. For more information, see
  [Exchange models with Apache Ossie](semantic-model.md#exchange-models-with-apache-ossie).

## Models across warehouses

A model can join sources from different warehouses. The `execution.engine` field
names the integration that runs the model, and Dogsled copies the other inputs into
it first. `DOGSLED_XWH_STAGING_FORMAT` sets the format of that copy: `jsonl` (the
default) or `parquet`. `DOGSLED_XWH_SOURCE_TIMEOUT_S` sets a time limit, in seconds,
for copying each source. For more information, see the
[cross-warehouse model publishing cookbook](../reference/advanced/cross-warehouse-cookbook.md).

## What's next

- [Query data](query-data.md): query tables and API-backed sources, and run verified
  queries.
- [Semantic model](semantic-model.md): add descriptions, metrics, relationships, and
  verified queries to your models.
- [Entity graph](entity-graph.md): resolve records from several sources into one
  entity each.
- [Project files reference](../reference/project-files.md): every field of sources,
  models, and seeds.
