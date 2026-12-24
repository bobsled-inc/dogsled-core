# Model Spec

Model Spec is the Dogsled Core compiler for declarative data models. It compiles YAML
sources, models, and entity resolution pipelines to warehouse SQL and runs the SQL in
dependency order. This page is the reference for Model Spec files and `dogsled model`
commands, for people who write model files or build tools on the compiler. For a guided
introduction, see [Build models](../../docs/guides/build-models.md).

Model Spec ships inside `@bobsled-inc/dogsled` and isn't published on its own. Run it
with `dogsled model` and, for entity resolution, `dogsled entity-graph`.

A model compiles to SQL for Snowflake, BigQuery, PostgreSQL, Databricks, ClickHouse,
and DuckDB, and runs there. Model Spec also generates SQL for MySQL, Redshift, and
pgvector, which have no built-in runner. Expressions use ANSI SQL, and the compiler
handles each target's quoting, functions, and DDL. Each model is one self-contained
YAML file with no hidden state, which coding agents can write and people can review.

## Quick Start

In this quick start, you create a project, compile its model for DuckDB and BigQuery,
run the model in a local DuckDB file, and profile the result. You don't need a
warehouse account.

### Create a project

To create a project, follow these steps:

1. Scaffold a project and change to its folder:

   ```bash
   dogsled model init my-project
   cd my-project
   ```

   The command creates the following files and a `.gitignore` file:

   ```text
   my-project/
   ├── model-spec.yml                                      # Project directories and checkpoint storage
   ├── integrations/example.yml                     # DuckDB integration (credentials-free, local)
   ├── sources/example/raw_users.yml                # Source definition
   ├── models/stg_users.yml                         # Model definition
   ├── metrics/users_total.yml                      # First-class metric (JSON-emitted)
   ├── relationships/README.md                      # Relationship spec template (markdown)
   └── vqs/users_created_this_month.yml             # Verified query (NLQ → SQL)
   ```

1. Point the example integration at a DuckDB file. Replace the contents of
   `integrations/example.yml` with the following:

   ```yaml
   spec_version: '1'
   type: integration
   name: example
   source_type: duckdb
   connection:
     schema: analytics
   auth:
     type: file
     path: .dogsled/model-spec/warehouse.duckdb
   ```

   Models run in the DuckDB file at `auth.path`, in the `connection.schema` schema.

### Read the source and model

`sources/example/raw_users.yml` tells the compiler that a warehouse table exists and
lists its columns. Its main fields are the following:

```yaml
spec_version: '0.2'
name: raw_users
type: source
source_type: warehouse_table
connection: example
table: raw.raw_users
schema:
  columns:
    - name: id
      type: INTEGER
    - name: email
      type: VARCHAR
    - name: created_at
      type: TIMESTAMP
```

`models/stg_users.yml` reads from the source, defines output columns as SQL
expressions, and sets how to materialize the result. Without comments, it contains the
following:

```yaml
spec_version: '0.2'
name: stg_users
type: model
description: Staged users with cleaned fields
grain: user_id
source:
  ref: example.raw_users
columns:
  - name: user_id
    expr: t0.id
    primary_key: true
  - name: email
    expr: LOWER(t0.email)
  - name: created_at
    expr: t0.created_at
materialization:
  type: view
```

In expressions, `t0` is the alias of the model's source table.

### Compile the model

To compile the model to SQL, run the following command:

```bash
dogsled model compile --integration example
```

The output is similar to the following:

```text
-- Model: stg_users
-- Description: Staged users with cleaned fields
-- Grain: user_id
-- Trust: bronze
-- Refs: example.raw_users
CREATE OR REPLACE VIEW "analytics"."stg_users" AS (
SELECT t0.id AS user_id, LOWER(t0.email) AS email, t0.created_at AS created_at FROM raw.raw_users AS t0
);

✔ Compiled 1 model(s).
```

Without `--integration`, the command compiles for every integration that a model uses
and labels each one's output, or writes it to `target/HANDLE/` with `--output`.

### Compile for another warehouse

To compile the same YAML for BigQuery, follow these steps:

1. Create a second integration file, `integrations/bigquery_dev.yml`:

   ```yaml
   # integrations/bigquery_dev.yml
   spec_version: '1'
   type: integration
   name: bigquery_dev
   source_type: bigquery
   connection:
     project_id: my-dev-project
   auth:
     type: adc
   ```

1. Compile the model for the new integration:

   ```bash
   dogsled model compile --integration bigquery_dev
   ```

   The output is similar to the following:

   ```text
   ...
   CREATE OR REPLACE VIEW `public`.`stg_users` AS (
   SELECT t0.id AS user_id, LOWER(t0.email) AS email, t0.created_at AS created_at FROM raw.raw_users AS t0
   );
   ...
   ```

The compiler adapts quoting, identifier case, and function calls to each dialect. This
integration sets no `connection.dataset`, so the view goes to the `public` dataset.

### Run the model

`dogsled model run` builds its runner from the integration file. To run the model in the
local DuckDB file, follow these steps:

1. Create the DuckDB file with the source table that the model reads:

   ```bash
   mkdir -p .dogsled/model-spec
   dogsled query "CREATE SCHEMA raw; CREATE TABLE raw.raw_users AS SELECT 1 AS id, 'Ada@Example.com' AS email, TIMESTAMP '2026-01-03 10:00:00' AS created_at" \
     --db-path .dogsled/model-spec/warehouse.duckdb
   ```

1. Preview the execution plan:

   ```bash
   dogsled model run --integration example --dry-run
   ```

1. Run the model:

   ```bash
   dogsled model run --integration example
   ```

   The output is similar to the following:

   ```text
   ℹ Ensuring schema exists: CREATE SCHEMA IF NOT EXISTS "analytics"
   ℹ Executing stg_users...
   ✓ stg_users: executed.
   ✓ Executed 1 model operation(s).
   ```

Integration files read credentials from `${{ env.VAR }}` placeholders or legacy `_env`
fields. To supply values from a file instead of the environment, pass a flat YAML map
of variable names, such as `SNOWFLAKE_TOKEN`, to values with `--secrets`:

```bash
dogsled model run --integration example --secrets secrets.env.yml
```

### Profile a table or model

Profile a table before you write model metadata, cleaning expressions, or entity graph
specs. `dogsled model profile` samples a table or model and reports confidence-scored
types, formats, semantic roles, anomalies, key candidates, and cleaning suggestions:

```bash
dogsled model profile example.raw_users --integration example --json
dogsled model profile stg_users --integration example --sample-size 1000 --json
dogsled model profile suggest cleaning example.raw_users --integration example --confidence-min 0.9 --json
```

For a walkthrough, see [Model profiler quick start](docs/profiler-quickstart.md).

## Models across warehouses

Each source names its integration in `connection`, the `name` of a `type: integration`
file, and each integration compiles the models that read its sources in its own
dialect. `dogsled model run` keeps state under `HANDLE.MODEL` keys in
`.dogsled/model-spec/run-state.json`. A model that joins or unions sources from two
integrations fails validation unless it sets `publish` or `execution.engine`.

### Cross-warehouse publish

Use `publish` when a model reads warehouse tables from several integrations and writes
the result to one warehouse. Set it to the target integration's handle, or to an object
with `target` and optional `target_schema` and `target_database`:

```yaml
spec_version: '0.2'
name: customer_event_revenue
type: model
description: Customer events enriched with Snowflake account metadata.
grain: event_id
publish:
  target: databricks
  target_schema: analytics
source:
  ref: databricks.events
joins:
  - ref: snowflake.accounts
    type: left
    on: databricks.events.account_id = snowflake.accounts.account_id
columns:
  - { name: event_id, expr: databricks.events.event_id, type: integer, primary_key: true }
  - { name: account_id, expr: databricks.events.account_id, type: integer }
  - { name: account_name, expr: snowflake.accounts.account_name, type: string }
  - { name: event_value, expr: databricks.events.event_value, type: number }
materialization:
  type: table
```

`dogsled model run --integration databricks` copies the columns that the model reads
into temporary tables in the target, runs the model's SELECT there, and applies the
materialization. Publishing has the following rules and limits:

- The materialization must be `table`, `incremental`, or `snapshot`, because `view`,
  `materialized_view`, `dynamic_table`, and `ephemeral` don't move data.
- If the target integration sets `cross_warehouse_staging.uri`, sources with native
  `UNLOAD` write Parquet files there for the target to load. Other sources, including
  PostgreSQL, and failed `UNLOAD` attempts stream rows instead.
- An incremental published model can set `cursor_field` to read only new rows from the
  driving source after its first run. Incremental and snapshot published models apply
  `materialization.on_schema_change` before they write.
- Warehouse sources need long-lived credentials: Snowflake `rsa_key` or `pat`,
  Databricks `pat`, or PostgreSQL `password` or `iam`. Validation rejects `oauth` and
  `oauth_m2m`, whose tokens can expire during a long publish (after one hour by default
  on Snowflake). API resource sources can use OAuth.
- A model publishes to one target, with no row caps, minimum rerun intervals, restart
  or resume, or cost estimates.

For an example, see [`examples/cross-warehouse`](../../examples/cross-warehouse/). For
a production walkthrough, see the
[Cross-warehouse model publishing cookbook](../../docs/reference/advanced/cross-warehouse-cookbook.md).

### Mixed models and API sources

`execution.engine` names the integration that a model runs in and marks a model that
mixes integrations as intentional; for a warehouse engine, `publish: HANDLE` is an
alias. The engine's `source_type` selects one of two paths:

- **Warehouse engine** (Snowflake, BigQuery, PostgreSQL, Databricks, or DuckDB as a
  warehouse) with `table`, `incremental`, or `snapshot`: the publish path. Dogsled
  stages foreign sources into the engine, and the model materializes there.
- **DuckDB engine** with a `view`: the live recompute path. Dogsled stages foreign
  warehouse sources into that DuckDB file, and the view recomputes on every run.

A mixed model can also join a live or lazy API source (an `api_resource` source with
`mode: live` or `mode: lazy`) to warehouse tables. The following model enriches live
API issues with a warehouse `teams` table:

```yaml
spec_version: '0.2'
name: team_issues_live
type: model
description: Live API issues enriched with warehouse team names.
grain: issue_id
execution:
  engine: lake # a DuckDB integration: stage crm.teams into it, recompute the view
source:
  ref: lake.linear_issues_live # api_resource, mode: live
joins:
  - ref: crm.teams # warehouse_table in a separate integration
    type: left
    on: lake.linear_issues_live.team_key = crm.teams.team_key
columns:
  - { name: issue_id, expr: lake.linear_issues_live.id, primary_key: true }
  - { name: team_name, expr: crm.teams.team_name }
materialization:
  type: view
```

Mixed models follow these rules:

- **API sources always stream into the engine.** They have no warehouse to `UNLOAD`
  from, so Parquet staging applies only to warehouse sources.
- **A persisted model can't depend on a `live` source**, directly or through other
  models; it must be a `view`, because a live source has no stored copy. To materialize
  a snapshot, use a `lazy` source.
- **A published model's engine can't be the live source cache's DuckDB file.** The
  live orchestrator and the publisher open it as two uncoordinated connections, which
  corrupts it. Use a separate warehouse or DuckDB file.

For a runnable API, Snowflake, and BigQuery example, see
[`examples/mixed-models`](../../examples/mixed-models/).

## Programmatic edit API

Coding agents and web UIs can make small, validated edits to Model Spec YAML through the
`@bobsled-inc/model-spec/edit` subpath, which code in this repository can import:

```ts
import { addModelColumn, updateModel, updateSourceColumn } from '@bobsled-inc/model-spec/edit';

const result = updateSourceColumn({
  projectDir: '/repo/analytics',
  sourceName: 'raw_customers',
  connection: 'ecom',
  columnName: 'EMAIL',
  patch: {
    description: 'Primary email address for customer communications',
    pii: true,
    semantic_role: 'email',
  },
});

if (!result.ok) throw new Error(result.error);
```

Each function reads the file, applies one change, validates it with the compiler's
schemas, and writes the file atomically. It returns `{ ok: false, error }`, or
`{ ok: true, data: { filePath, content } }` so that callers can show a diff without
reading the file again. To preview an edit without writing it, pass `dryRun: true`:

```ts
const preview = addModelColumn({
  projectDir: '/repo/analytics',
  modelName: 'stg_orders',
  column: {
    name: 'ORDER_YEAR',
    expr: "DATE_PART('year', ORDER_DATE)",
    description: 'Year the order was placed',
  },
  dryRun: true,
});
```

The functions cover source and model columns, model and source metadata, metrics,
relationships, and verified queries. For the full reference, see
[Programmatic edit API](docs/programmatic-edit-api.md); coding agents can use the
`dogsled-model-spec-edit` skill.

## Sources

A source registers an existing warehouse table so that models can reference it.
Dogsled finds sources by `type: source` anywhere in the project; by convention, they
live in `sources/CONNECTION/`:

```yaml
spec_version: '0.2'
name: raw_orders
type: source
source_type: warehouse_table
connection: ecom # Used in refs: ecom.raw_orders
table: RAW.RAW_ORDERS # Fully-qualified table in the warehouse
schema:
  columns:
    - name: ID
      type: NUMBER
    - name: CUSTOMER_ID
      type: NUMBER
    - name: TOTAL
      type: NUMBER
    - name: STATUS
      type: VARCHAR
    - name: ORDERED_AT
      type: TIMESTAMP
```

### Source fields

A source takes the following fields:

| Field                           | Required | Description                                                                    |
| ------------------------------- | -------- | ------------------------------------------------------------------------------ |
| `spec_version`                  | Yes      | Must be `"0.2"`                                                                |
| `name`                          | Yes      | Identifier for this source, such as `raw_orders`                               |
| `type`                          | Yes      | Must be `source`                                                               |
| `source_type`                   | Yes      | `warehouse_table`, or `api_resource` for an API resource                       |
| `connection`                    | Yes      | Integration handle, and the prefix in model refs, such as `ecom.raw_orders`    |
| `table`                         | Yes      | Qualified table name, such as `RAW.RAW_ORDERS`. `warehouse_table` sources only |
| `schema.columns`                | Yes      | Columns, each with `name` and `type`                                           |
| `description`                   | No       | Description of the source                                                      |
| `trust_tier`                    | No       | Data quality tier: `bronze` (default), `silver`, or `gold`                     |
| `quality.freshness.max_age`     | No       | Maximum acceptable data age, such as `24h`                                     |
| `quality.row_count.min`, `.max` | No       | Expected row count bounds                                                      |
| `ai_context`, `synonyms`        | No       | Context and other names for AI tools                                           |

Source columns also take `primary_key` and the metadata fields in
[Column fields](#column-fields). An `api_resource` source replaces `table` with
`integration` and `resource`, the extractor integration and resource to read, and takes
`mode` (`extract`, `lazy`, or `live`), `max_age` (such as `15m`), `filter`, `refresh`,
and `destination.schema`.

## Models

A model defines a derived table or view. It reads from a source or another model,
computes output columns with SQL expressions, and sets a materialization:

```yaml
spec_version: '0.2'
name: stg_orders
type: model
description: Staging layer for orders
grain: order_id
source:
  ref: ecom.raw_orders # connection.source_name for sources
columns:
  - name: ORDER_ID
    expr: ID
    primary_key: true
  - name: TOTAL
    expr: 'CAST(TOTAL / 100.0 AS NUMERIC(16, 2))'
  - name: ORDER_DATE
    expr: "DATE_TRUNC('day', ORDERED_AT)"
materialization:
  type: view
```

### Model fields

A model takes the following fields:

| Field                    | Required | Description                                                                            |
| ------------------------ | -------- | -------------------------------------------------------------------------------------- |
| `spec_version`           | Yes      | Must be `"0.2"`                                                                        |
| `name`                   | Yes      | Identifier for this model, such as `fct_orders`                                        |
| `type`                   | Yes      | Must be `model`                                                                        |
| `description`            | Yes      | Summary of what the model represents                                                   |
| `grain`                  | Yes      | Unique key of the output: a column name, or a list for a composite key                 |
| `source.ref`             | Yes      | Base relation: `CONNECTION.NAME` for a source, or a model name                         |
| `source.filter`          | No       | WHERE condition applied to the base relation before joins                              |
| `columns`                | Yes      | Output columns, each with `name` and `expr`. Optional with `include_all_columns: true` |
| `materialization`        | Yes      | How the model is stored. See [Materializations](#materializations)                     |
| `joins`                  | No       | Joins to other sources or models. See [Joins](#joins)                                  |
| `group_by`               | No       | Columns to group by, so that `expr` can use aggregate functions                        |
| `where`                  | No       | WHERE clause applied after joins                                                       |
| `having`                 | No       | HAVING clause that filters aggregated rows. Use it with `group_by`                     |
| `qualify`, `dedupe`      | No       | Filters on window results. See [Filter on window results](#filter-on-window-results)   |
| `order_by`               | No       | List of `{ column, direction, nulls }`: `asc` or `desc`, and `first` or `last`         |
| `limit`, `offset`        | No       | Maximum number of output rows, and rows to skip. `offset` requires `limit`             |
| `distinct`               | No       | When `true`, emits `SELECT DISTINCT`                                                   |
| `include_all_columns`    | No       | When `true`, selects every source column (`SELECT *`), except any `exclude_columns`    |
| `windows`                | No       | Named windows for column expressions. See [Expressions](#expressions)                  |
| `flatten_json`           | No       | Expand a JSON array column into rows. See [Flatten JSON](#flatten-json)                |
| `pivot`, `unpivot`       | No       | Turn values into columns, or columns into rows. A model can't use both                 |
| `union`                  | No       | Branches to combine: `union_all` (default), `union`, `intersect`, `except`, or `minus` |
| `hierarchy`, `recurse`   | No       | Recursive walks. See [Recursion](#recursion)                                           |
| `derived_columns`        | No       | Columns computed in an outer SELECT, which can reference other computed columns        |
| `variables`              | No       | Key-value map. Write `$NAME` in an expression to substitute a value                    |
| `tests`, `expect`        | No       | Data tests and expectations. See [Test](#test) and [Expect](#expect)                   |
| `pre_hook`, `post_hook`  | No       | SQL statements to run before or after materialization                                  |
| `publish`, `execution`   | No       | Where a model runs. See [Models across warehouses](#models-across-warehouses)          |
| `tags`, `owner`          | No       | String tags, and the person or team that owns the model                                |
| `trust_tier`             | No       | Data quality tier: `bronze` (default), `silver`, or `gold`                             |
| `target_schema`          | No       | Schema override. Set it at the top level, not inside `materialization`                 |
| `target_database`        | No       | Database override. Not allowed on PostgreSQL, pgvector, or Redshift                    |
| `ai_context`, `synonyms` | No       | Context and other names for AI tools                                                   |

An agentic model sets `model_kind: agentic` and takes its own fields; see
[Agentic models](#agentic-models).

### Column fields

Each entry in `columns` takes the following fields:

| Field           | Required | Description                                                                                                                                                                                  |
| --------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | Yes      | Output column name, a valid SQL identifier                                                                                                                                                   |
| `expr`          | Yes      | SQL expression that computes the value                                                                                                                                                       |
| `description`   | No       | Description of the column                                                                                                                                                                    |
| `type`          | No       | Data type hint, such as `NUMBER`. A `VECTOR` column also needs `dimension`                                                                                                                   |
| `primary_key`   | No       | Marks the column as part of the primary key                                                                                                                                                  |
| `not_null`      | No       | Asserts that the column has no NULL values                                                                                                                                                   |
| `semantic_role` | No       | `entity_id`, `measure`, `event_timestamp`, `extraction_timestamp`, `time_dimension`, `categorical`, `identifier`, `name`, `address`, `email`, `phone`, `url`, `currency`, `count`, or `rate` |
| `references`    | No       | Foreign key reference, such as `stg_customers.CUSTOMER_ID`                                                                                                                                   |
| `tags`          | No       | String tags                                                                                                                                                                                  |
| `business_rule` | No       | The business logic behind the column                                                                                                                                                         |
| Other metadata  | No       | `unit`, `format`, `pii`, `enum_values`, `examples`, `quality_notes`, `owner`, `deprecated`, `embedding_candidate`, `embedded_from`, `ai_context`, and `synonyms`                             |

For the metadata fields, see
[Data tests and contracts](../../docs/reference/advanced/data-tests-and-contracts.md).

### Joins

Models can join other models or sources:

```yaml
source:
  ref: stg_orders
joins:
  - ref: stg_customers
    type: left
    on: 'stg_orders.CUSTOMER_ID = stg_customers.CUSTOMER_ID'
columns:
  - name: ORDER_ID
    expr: stg_orders.ORDER_ID
  - name: CUSTOMER_NAME
    expr: stg_customers.CUSTOMER_NAME
```

Each join takes the following fields:

| Field           | Required | Description                                                        |
| --------------- | -------- | ------------------------------------------------------------------ |
| `ref`           | Yes      | Source or model to join, such as `stg_customers`                   |
| `type`          | Yes      | `left`, `inner`, `cross`, or `full`                                |
| `on`            | Yes      | Join condition                                                     |
| `description`   | No       | Description of the join                                            |
| `pre_aggregate` | No       | Aggregate the joined relation first, with `group_by` and `columns` |

### Expressions

Column `expr` fields are SQL expressions. The compiler parses each one and transpiles
it to the target dialect:

```yaml
# Column references
expr: ID
expr: stg_orders.ORDER_ID

# Functions (auto-transpiled across dialects)
expr: LOWER(EMAIL)
expr: "DATE_TRUNC('day', ORDERED_AT)"
expr: "COALESCE(PHONE, 'N/A')"

# Arithmetic and casting
expr: 'CAST(AMOUNT / 100.0 AS NUMERIC(16, 2))'

# CASE expressions
expr: "CASE WHEN STATUS = 'active' THEN 1 ELSE 0 END"

# Window functions, including frames and explicit null placement
expr: 'ROW_NUMBER() OVER (PARTITION BY CUSTOMER_ID ORDER BY CREATED_AT DESC NULLS LAST)'
expr: 'SUM(AMOUNT) OVER (PARTITION BY CUSTOMER_ID ORDER BY ORDER_DATE ROWS UNBOUNDED PRECEDING)'
```

The following functions keep one argument order on every warehouse:

| Function                             | Dialect mapping                                                                                                                                                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timestamp_diff('unit', start, end)` | Snowflake and Databricks: `TIMESTAMPDIFF(UNIT, start, end)`; BigQuery: `TIMESTAMP_DIFF(end, start, UNIT)`; PostgreSQL: integer interval arithmetic; DuckDB: `date_diff('unit', start, end)`                                 |
| `position(needle, haystack)`         | Snowflake: `CHARINDEX(needle, haystack)`; BigQuery: `STRPOS(haystack, needle)`; PostgreSQL and DuckDB: `POSITION(needle IN haystack)`; Databricks: `LOCATE(needle, haystack)`; ClickHouse: `positionUTF8(haystack, needle)` |

`position` returns the 1-based index of the first character, or `0` when the needle is
absent. On PostgreSQL and
DuckDB, `timestamp_diff` takes `microsecond`, `millisecond`, `second`, `minute`,
`hour`, `day`, `week`, `month`, `quarter`, or `year`, with typed timestamps such as
`CAST('1970-01-01' AS TIMESTAMP)`. PostgreSQL truncates elapsed fixed-length units
toward zero and returns `BIGINT`, counts month, quarter, and year as completed calendar
months from `age(end, start)`, and rejects other units at compile time. DuckDB's
`date_diff` returns `BIGINT` and counts unit boundaries: `00:59:59` to `01:00:00` is
one hour, and January 31 to February 1 is one month. Snowflake, BigQuery, and
Databricks keep their native behavior. Redshift divides elapsed epoch seconds by 30
days for a month, 365 days for a year, and a day for microsecond, millisecond, and
quarter.

The compiler supports the full window grammar: `PARTITION BY`, `ORDER BY` with
`NULLS FIRST` or `NULLS LAST`, `ROWS`, `RANGE`, and `GROUPS` frames with `INTERVAL`
offsets, the frame `EXCLUDE` clause, and named windows. Don't wrap a window expression
in `raw_sql()`, which loses the mapping between dialects and blanks the column's
lineage. A construct that a target lacks fails with `[unsupported_feature:CAPABILITY]`;
see the
[window support table](../../.agents/skills/dogsled-model-spec-expressions/references/model-spec.md#per-dialect-support).
The following frame is bounded by time, not by row count:

```yaml
# Trailing seven days, bounded by time rather than by row count
expr: "SUM(AMOUNT) OVER (ORDER BY ORDER_DATE RANGE BETWEEN INTERVAL '7' DAY PRECEDING AND CURRENT ROW)"
```

`INTERVAL N UNIT` is a literal that works anywhere an expression does. Both
`INTERVAL 7 DAY` and `INTERVAL '7' DAY` parse, and each target gets its own spelling.

When the parser can't handle an expression, it passes the SQL through as written, which
[`dogsled model validate`](#validate) rejects by default. To opt into passthrough, use
`raw_sql(...)`. An unknown function doesn't need it, because it passes through as a
function call. Use `raw_sql()` for dialect-specific operators and syntax that have no
other form:

```yaml
# A dialect-specific operator
expr: "raw_sql(payload ->> 'id')"
```

Declare a named window in `windows` and reference it by name. For targets without a
`WINDOW` clause, the compiler inlines the window at each use:

```yaml
windows:
  - name: by_customer
    partition_by: [CUSTOMER_ID]
    order_by:
      - column: ORDER_DATE
        direction: asc
        nulls: last
    frame: ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
columns:
  - name: running_total
    expr: SUM(AMOUNT) OVER by_customer
```

`QUALIFY` is a query-level clause, not a column expression. Use the model-level
`qualify` field instead:

```yaml
qualify: 'ROW_NUMBER() OVER (PARTITION BY USER_ID ORDER BY CREATED_AT DESC) = 1'
```

Don't use `raw_sql()` for `LATERAL FLATTEN`, `UNNEST`, `EXPLODE`, or `JSON_TABLE`.
These are FROM-clause constructs, not column expressions; use
[`flatten_json`](#flatten-json) instead.

### Flatten JSON

The `flatten_json` field expands a JSON array column into rows with each dialect's
`LATERAL`, `UNNEST`, or `EXPLODE` syntax, which a column expression can't express:

```yaml
spec_version: '0.2'
name: stg_events
type: model
description: Events with flattened payload
grain: event_id
source:
  ref: ecom.raw_events
flatten_json:
  column: PAYLOAD
columns:
  - name: event_id
    expr: ID
  - name: item_value
    expr: 'FLATTENED.VALUE::STRING'
materialization:
  type: view
```

To flatten an array inside the JSON, set `path`:

```yaml
flatten_json:
  column: JSON
  path: infrastructure.databricks
  alias: f
columns:
  - name: platform
    expr: 'F.VALUE:databricks_cloud_platform::STRING'
```

To keep parent rows whose array is empty or NULL, as a LEFT JOIN does, set
`outer: true`:

```yaml
flatten_json:
  column: PAYLOAD
  path: items
  outer: true
```

Snowflake (`OUTER => TRUE`), BigQuery (`LEFT JOIN UNNEST`), PostgreSQL
(`LEFT JOIN LATERAL`), and Databricks (`EXPLODE_OUTER`) support outer flattens. DuckDB
and MySQL reject them at compile time. Redshift and ClickHouse don't support
`flatten_json`. To flatten arrays inside an array, set `flatten_json` to a list of
steps; a later step reads an earlier step's output through `input`, such as
`input: 'f.VALUE:regional'`.

Each flatten step takes the following fields:

| Field    | Required | Description                                                                 |
| -------- | -------- | --------------------------------------------------------------------------- |
| `column` | One of   | Source column that holds the JSON array. Set `column` or `input`, not both  |
| `input`  | One of   | Expression that returns the JSON array, such as an earlier step's output    |
| `path`   | No       | Dot-separated path into the JSON, such as `data.items`                      |
| `alias`  | No       | Alias for the output (default: `flattened`). Can't be `t0`, `t1`, and so on |
| `outer`  | No       | Keep parent rows that have an empty or NULL array (default: `false`)        |

For `column: col` and `path: items`, the compiler adds the following to the FROM
clause:

| Dialect    | Generated SQL                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| Snowflake  | `, LATERAL FLATTEN(INPUT => T0.COL, PATH => 'items') AS FLATTENED(SEQ, KEY, PATH, INDEX, VALUE, THIS)` |
| BigQuery   | `CROSS JOIN UNNEST(JSON_EXTRACT_ARRAY(t0.col, '$.items')) AS flattened`                                |
| PostgreSQL | `, JSON_ARRAY_ELEMENTS(t0.col -> 'items') AS flattened`                                                |
| Databricks | `LATERAL VIEW EXPLODE(t0.col.items) AS flattened`                                                      |
| MySQL      | `, JSON_TABLE(t0.col, '$.items[*]' COLUMNS(value JSON PATH '$')) AS flattened`                         |
| DuckDB     | `JOIN UNNEST(t0.col -> '$.items') AS flattened ON TRUE`                                                |

To read flatten output, use the colon-path syntax in a column expression. The compiler
rewrites it to each dialect's JSON accessor:

```yaml
expr: 'FLATTENED.VALUE:workspace:id::STRING'
```

For an accessor that the syntax can't express, use `raw_sql()` with the dialect's own
syntax:

```yaml
# Snowflake: semi-structured access with type cast
expr: 'raw_sql(FLATTENED.VALUE:workspace:id::STRING)'

# BigQuery
expr: 'raw_sql(JSON_VALUE(flattened))'

# Postgres
expr: "raw_sql(flattened ->> 'name')"
```

### Filter on window results

`qualify` filters on window function results, after `WHERE` and `GROUP BY` and before
`ORDER BY` and `LIMIT`. `dedupe` states the common case, one row for each key, and
compiles to `QUALIFY ROW_NUMBER() ... = 1`:

```yaml
dedupe:
  keys: [ORDER_ID]
  strategy: keep_last
  order_by:
    - column: UPDATED_AT
      direction: asc
      nulls: last
```

`dedupe.strategy` is `keep_first` (default) or `keep_last`, which requires `order_by`.
Snowflake, BigQuery, Databricks, Redshift, ClickHouse, and DuckDB get `QUALIFY` as
written. PostgreSQL and MySQL lack it, so the compiler moves the window expressions into
the SELECT list and filters a wrapping subquery. The expressions can still read columns
that the model doesn't output, but the rewrite adds a helper column that these targets
can't drop without `SELECT * EXCEPT`, so they reject `include_all_columns` with
`qualify` or `dedupe`. List the columns explicitly instead.

### Recursion

Some transformations are fixpoints, such as a hierarchy walk, a reachability closure, or
a cycle audit, which SQL writes with `WITH RECURSIVE`. Model Spec expresses them with
two fields instead of raw SQL, so the output schema stays declared, column lineage
resolves, and the YAML compiles for every target. Recursion stays inside one model:
`prior` names the previous iteration, not a model, so the DAG stays acyclic.

#### Hierarchy walks

Most recursive SQL walks a parent and child edge, which `hierarchy` states directly:

```yaml
spec_version: '0.2'
name: company_tree
type: model
description: Corporate hierarchy walked from the ultimate parents.
grain: company_id
source:
  ref: enrichment_vendor.companies
columns:
  - { name: company_id, expr: company_id }
  - { name: company_name, expr: name }
hierarchy:
  parent_key: parent_id
  child_key: company_id
  max_depth: 20
  seed: roots
  emit:
    root: root_id
    depth: depth
    path: id_path
materialization:
  type: table
```

Each column travels with its row. `emit` adds facts about the walk under names that you
choose: the starting row (`root`), the number of hops (`depth`), the delimited chain of
keys (`path`), and whether the row revisits a key (`cycle`).

`seed: roots`, the default, starts at rows with no parent. A cycle has no parentless
row, so a walk from the roots never reaches an isolated cycle and reports only the
entry row of a reachable one. A cycle audit needs `seed: all_nodes`, which starts at
every row, costs more, and requires `emit.cycle`:

```yaml
hierarchy:
  parent_key: parent_id
  child_key: company_id
  max_depth: 20
  seed: all_nodes
  emit: { path: id_path, cycle: is_cycle }
```

Cycle detection carries the visited keys as delimited text and flags the row that
revisits one. The delimiter surrounds every key, so `/5/` can't match inside `/51/`. If
`/` occurs in your keys, set `path_delimiter` to another character.

#### General recursion

`hierarchy` compiles to `recurse`, the general bounded fixpoint. Use `recurse` when the
step isn't a parent and child walk, such as a running value down a chain or a graph
expanded over an edge table:

```yaml
columns:
  - { name: company_id, expr: company_id }
  - { name: level, expr: '0' }
where: parent_id IS NULL
recurse:
  max_depth: 20
  step:
    source:
      join_on: source.parent_id = prior.company_id
    columns:
      - { name: company_id, expr: company_id }
      - { name: level, expr: prior.level + 1 }
```

The model's own `columns` and `where` are the anchor: the output schema and the seed
rows. The step gives an expression for each column, so both halves of the union line
up. In a step expression, `prior.` reads the previous iteration, and an unqualified
column reads the row that the step joins in. `step.source.ref` defaults to the model's
own source; another source adds an ordinary dependency. `step.source.where` filters the
joined rows, and `recurse.cycle` adds a cycle guard with `on` (the key column), `emit`
(a flag column), and `delimiter` (default `/`).

#### Recursion rules

The following rules apply to `hierarchy` and `recurse`:

- `max_depth` is required, from 1 to 100, and it's a real predicate in the emitted SQL.
  BigQuery stops a recursive CTE at 500 iterations, and an unbounded walk over a cyclic
  graph never ends.
- The materialization is `view` or `table`. A folded `ephemeral` CTE can't carry
  `WITH RECURSIVE` into every dialect, and an `incremental` fixpoint has no defined
  meaning.
- Clauses that reshape the FROM clause or run after aggregation belong in a downstream
  model: `group_by`, `having`, `qualify`, `dedupe`, `distinct`, `pivot`, `unpivot`,
  `union`, `flatten_json`, `derived_columns`, and `include_all_columns`. `order_by`,
  `limit`, and `offset` apply to the result.
- The anchor and step combine with `UNION ALL`, because Snowflake rejects `UNION` there;
  the depth bound and cycle guard end the recursion.
- The `__bms_` prefix is reserved for compiler columns. The compiler rejects a declared
  column, emitted name, named window, or derived column that uses it.

The following table shows which targets support `WITH RECURSIVE`:

| Target     | `WITH RECURSIVE`          |
| ---------- | ------------------------- |
| Snowflake  | Yes                       |
| BigQuery   | Yes, up to 500 iterations |
| PostgreSQL | Yes                       |
| Redshift   | Yes                       |
| DuckDB     | Yes                       |
| MySQL      | Yes                       |
| Databricks | Rejected at compile time  |
| ClickHouse | Rejected at compile time  |

Databricks added recursive CTEs in Databricks SQL 2025.20 and Runtime 17.0, and
ClickHouse in version 24.3, but the compiler can't see a server's version, so both
targets fail with `[unsupported_feature:recursiveCte]`.

### Materializations

Every model sets `materialization.type`; there's no default:

```yaml
# View — lightweight, always fresh
materialization:
  type: view

# Table — full refresh on every run
materialization:
  type: table

# Incremental merge — upsert new/changed rows
materialization:
  type: incremental
  strategy: merge
  unique_key: order_id
  incremental_filter: 'created_at > DATEADD(day, -3, CURRENT_DATE)'

# Ephemeral — inlined as CTE, no DDL emitted
materialization:
  type: ephemeral

# Snapshot — SCD Type 2 historical tracking
materialization:
  type: snapshot
  unique_key: customer_id
  tracked_columns: [status, email, tier]

# Dynamic table (Snowflake) — warehouse-managed always-fresh output
materialization:
  type: dynamic_table
  target_lag: '1 hour'
  warehouse: TRANSFORMING_WH

# Materialized view (Snowflake / BigQuery / Postgres / Databricks / Redshift)
materialization:
  type: materialized_view
  max_staleness: '1 hour' # BigQuery only — 30 min to 3 day range
```

An incremental `strategy` is `merge` (default), `delete_insert`, or `append`. The first
two need `unique_key`; `append` needs `incremental_filter`, or each run adds all rows
again. A snapshot needs `unique_key` and takes `valid_from_column` and
`valid_to_column`. For dialect support, transitions, `on_schema_change`, hooks, and
snapshots, see [Materializations reference](docs/materializations-reference.md).

### Dependency graph

Models reference other models through `source.ref` and `joins[].ref`. The compiler
builds a DAG, sorts it topologically, compiles in dependency order, and rejects circular
references. To see the graph, run [`dogsled model lineage`](#lineage).

## CLI reference

For every option of the `dogsled model` commands, see the
[CLI reference](../../docs/reference/cli.md#dogsled-model). For `dogsled model init` and
the seed commands, see [Quick Start](#quick-start) and [Seeds](#seeds).

Commands that take model names accept dbt-style selectors: `NAME` selects one model,
`+NAME` adds its upstream models, `NAME+` adds its downstream models, `+NAME+` adds
both, and `tag:TAG` selects models by tag. Without names, a command uses every model.

`--integration HANDLE` selects one integration file. Without it, `compile`, `run`,
`validate`, `test`, `lineage`, and `expect run` process each integration that a model
uses, and `profile` requires it when a project has several. Model commands read the
dialect, target schema, and target database from the integration, and a model's
`target_schema` and `target_database` override them. The seed commands take
`--dialect` instead, and write to the seed's `materialization.target_schema` or, when the
seed doesn't set one, to `--schema` (default `PUBLIC`). `dogsled model` also takes `-v, --verbose` and
`-q, --quiet`.

### Compile

`dogsled model compile` generates SQL from model specs:

```bash
dogsled model compile --integration duckdb                                 # All models to stdout
dogsled model compile stg_customers --integration snowflake                # Single model
dogsled model compile -o target/ --integration bigquery                    # Write each model to target/INTEGRATION/MODEL.sql
dogsled model compile -o target/ --include-metadata --integration duckdb   # Also emit metrics.json / relationships.json / entity-relationships.json / vqs.json
```

`--include-metadata` requires `--output`. To reject expressions that fall back to raw
SQL, run `dogsled model validate`.

### Run

`dogsled model run` compiles models and runs them in dependency order with a runner
that it builds from the integration:

```bash
dogsled model run --integration duckdb --dry-run                # Show execution plan without running
dogsled model run --integration snowflake --secrets env.yml     # Execute with the built-in Snowflake runner
dogsled model run --secrets env.yml                             # Fan out — run every declared integration in sequence
dogsled model run --integration duckdb --full-refresh           # Force full table rebuild
```

Built-in runners cover DuckDB (`file` and `memory` auth), Snowflake (`pat`, `rsa_key`,
and `oauth`), BigQuery (`adc`, `wif`, and `service_account`), PostgreSQL (`password`
and `iam`), Databricks (`pat` and `oauth_m2m`), and ClickHouse (`password`). Their
drivers are optional peer dependencies that load only when needed. Snowflake's
`workload_identity` and `sledhouse_oidc` auth types need a
[custom runner](#custom-sql-runner).

On BigQuery, `model run` checks every model first. It looks up source tables in
`INFORMATION_SCHEMA`, and a missing table fails the run with its name. It then dry-runs
each model's SQL: up front when the model's inputs exist, or right before the model
executes when it reads a table or view that the same run builds. A failed dry run stops
that model and skips its dependents. An upstream model that the run doesn't build, such
as one that you didn't select, must already exist. `model run --json` lists the models
whose dry run waited in each integration's `deferred_models`.

A model whose upstream already exists is checked against that upstream. If one change
adds a column to an upstream model and reads it downstream, the first dry run fails,
because the old upstream lacks the column. Run the upstream model first, then the rest:

```bash
dogsled model run stg_orders --integration warehouse
dogsled model run stg_orders+ --integration warehouse
```

A source whose table a model in the same run builds is ordered after that model only
when the model already runs first. Otherwise, Dogsled warns; reference the model with
`ref: MODEL` instead of the source, so that the DAG orders them.

#### Check what a run writes

`runProject` from `@bobsled-inc/model-spec/project` returns each planned statement
with `writes`: the relations, schemas and databases it creates, replaces, inserts
into, merges into, updates, deletes from, alters or drops. Dogsled builds every name it
writes, so the targets come from the compiler, not from parsing SQL. Each target names
the `database` (BigQuery project, Databricks catalog), `schema` (BigQuery dataset) and
relation `name` as the warehouse reads them, unquoted and in the dialect's case. A part
that the SQL leaves out, such as the database of a model without `target_database`, is
absent, so the connection's default applies. ClickHouse has no schema level, so its
namespace is reported as `database`. A BigQuery dataset written `project.dataset` is
reported as database `project` and schema `dataset`. A dataset with more dots, or a
dotted dataset with a `target_database` as well, runs as before, but its writes are
unknown: Core cannot say which project and dataset BigQuery reads from it.

A dry run needs no warehouse connection. The following example refuses any write
outside the `draft_1` schema:

```ts
import { listPlannedWrites, runProject } from '@bobsled-inc/model-spec/project';

const plan = await runProject('.', { dryRun: true, state: { models: {} } });
for (const integration of plan.byIntegration) {
  const { targets, cascadeDrops, unknown } = listPlannedWrites(integration);
  if (unknown.length > 0) throw new Error(unknown.map((entry) => entry.reason).join('\n'));
  if (cascadeDrops.length > 0) throw new Error('The plan drops relations with CASCADE');
  for (const { target, modelName } of targets) {
    if (target.kind === 'database' || target.schema !== 'draft_1') {
      throw new Error(`${modelName} writes outside draft_1`);
    }
  }
}
```

`listPlannedWrites` also lists the `CREATE SCHEMA IF NOT EXISTS` statements that a run
sends before the plan (`schemaStatements`). It lists each `DROP ... CASCADE` in
`cascadeDrops` rather than `targets`: dependents of that relation, in any schema, are
also dropped and are not listed. The PostgreSQL `table` swap drops its
`<model>__dogsled_old` table this way.

Some writes are unknown: `pre_hook` and `post_hook` statements, which are free SQL; a
config-drift `DROP` of a name in the supplied run state that doesn't match that state's
target schema and database; every statement around a model `SELECT` that contains
`INSERT`, `UPDATE`, `DELETE` or `MERGE` SQL; a PostgreSQL or Redshift statement that
names an identifier longer than 63 or 127 bytes, which those warehouses truncate (a
`table` model swap adds 13 bytes to the model name); and models that write outside the plan,
such as published and agentic models (`unknownWrites`). The check fails closed: a
statement without `writes`, or a result without `schemaStatements` or `unknownWrites`,
is unknown too.

The targets describe the DDL and DML that Dogsled generates around each model's
`SELECT`. They do not cover side effects of functions the model SQL calls, such as
PostgreSQL volatile functions, `nextval` or `dblink`, or external and remote functions
in other warehouses. Keep the warehouse login's grants to the schemas a run may write:
they are the backstop for what the targets cannot see.

### Validate

`dogsled model validate` checks model specs and the references of metrics,
relationships, and verified queries, without writing SQL or connecting to the
warehouse:

```bash
dogsled model validate --integration duckdb                # All models + entities (strict by default)
dogsled model validate --no-strict --integration duckdb    # Allow raw_sql fallbacks
dogsled model validate --integration duckdb --semantic-check=strict
```

Validation rejects expressions that fall back to raw SQL unless you pass
`--no-strict`. `--semantic-check` warns about missing or divergent semantic metadata,
and `--semantic-check=strict` fails on it.

### Test

`dogsled model test` generates SQL from each model's `tests` block:

```bash
dogsled model test --integration duckdb                # All models
dogsled model test stg_orders --integration duckdb     # Single model
```

Define tests in the model spec. In a `custom` test, `{name}` stands for the model's
table:

```yaml
tests:
  - type: not_null
    column: customer_id
  - type: unique
    column: order_id
  - type: accepted_values
    column: status
    values: [pending, shipped, delivered]
  - type: custom
    sql: 'SELECT * FROM {name} WHERE amount < 0'
```

For field metadata, semantic checks, expectations, and cleaning specs, see
[Data tests and contracts](../../docs/reference/advanced/data-tests-and-contracts.md).

### Expect

`dogsled model expect run` compiles or runs expectations. Each expectation query returns
a `violation_count`, and with `--runner`, the command reports pass, warn, and fail
statuses for agents and CI:

```bash
dogsled model expect run --integration duckdb                         # Compile all expectation SQL
dogsled model expect run --integration duckdb --model stg_customers   # Scope to one model
dogsled model expect run --integration duckdb --runner ./runner.js --json
```

Define expectations in the model spec:

```yaml
expect:
  - kind: primary_key
    columns: [customer_id]
  - kind: non_null
    column: email
  - kind: accepted_values
    column: status
    values: [active, inactive]
    severity: warn
  - kind: custom
    sql: |
      SELECT COUNT(*) AS violation_count
      FROM {model}
      WHERE lifetime_value < 0
```

The kinds are `primary_key`, `non_null`, `unique`, `in_range`, `regex`,
`schema_contains`, `row_count_between`, `accepted_values`, `expression`, and `custom`.
`severity` is `error` (default) or `warn`. A `custom` query must return a column named
`violation_count`, and `{model}` stands for the model's table.

### Lineage

`dogsled model lineage` shows the dependency graph and the upstream references of each
column:

```bash
dogsled model lineage --integration duckdb                 # Full graph
dogsled model lineage fct_orders --integration duckdb      # One model
dogsled model lineage +fct_orders --integration duckdb     # One model and its upstream models
dogsled model lineage --integration duckdb --json          # JSON envelope with column_lineage
dogsled model lineage --integration duckdb --yaml          # YAML envelope with column_lineage
dogsled model lineage --integration duckdb --column fct_orders.ORDER_ID --json
dogsled model lineage --integration duckdb --column fct_orders.ORDER_ID --yaml
```

Column lineage follows parsed expressions, `include_all_columns` passthrough when source
schemas are known, join predicates, and filter predicates that limit which rows appear.
At `raw_sql`, subqueries, `flatten_json`, `pivot`, and `unpivot`, it sets `isComplete` to
`false` instead of guessing. For more information, see
[Model Spec lineage quick start](docs/lineage-quickstart.md) and the
[Dogsled lineage guide](../../docs/reference/advanced/lineage-guide.md).

### Profile

`dogsled model profile` profiles a warehouse table, a source, or a model:

```bash
dogsled model profile ecom.raw_customers --integration ecom --json
dogsled model profile fct_orders --integration ecom --sample-size 1000 --json
dogsled model profile raw_customers --integration ecom --confidence-min 0.8
```

The command resolves source refs, model names, approximate source names, and physical
table names. For a model whose columns set `references`, it also samples the referenced
model, so that foreign key candidates include observed hit rates. To emit only cleaning
suggestions, run `profile suggest cleaning`:

```bash
dogsled model profile suggest cleaning ecom.raw_customers --integration ecom --confidence-min 0.9 --json
```

The command takes the following options:

| Option                    | Description                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `--integration HANDLE`    | Select one integration. Required when the project has more than one                                                             |
| `--runner PATH`           | Use a module with `query(sql)` instead of a runner built from the integration                                                   |
| `--secrets PATH`          | YAML secret overlay for the integration's runner                                                                                |
| `--sample-size ROWS`      | Rows to sample. Defaults to `500`; the maximum is `100000`                                                                      |
| `--confidence-min NUMBER` | Keep inferences, candidates, and suggestions at or above this confidence, from `0` to `1`                                       |
| `--json`                  | Emit one line of JSON, which is valid JSON Lines. Also turns on in CI, without a terminal, or with `DOGSLED_OUTPUT_FORMAT=json` |
| `--quiet`                 | Suppress status messages                                                                                                        |

For the output format, runner requirements, and limits, see
[Model profiler user guide](docs/profiler-user-guide.md).

## Seeds

Seeds load small reference tables from CSV files, and `dogsled model seed init NAME`
creates a seed spec and CSV file. `seed load` and `seed diff` don't use an integration;
they require `--dialect`. They write to the seed's `materialization.target_schema`, or to
`--schema` when the seed doesn't set one (default `PUBLIC`):

```bash
dogsled model seed validate [--json]                                 # Validate seed specs
dogsled model seed load --dialect duckdb [--runner ./r.js] [--json]  # Load seed data or print SQL
dogsled model seed diff --dialect duckdb --runner ./r.js [--json]    # Compare warehouse state vs local CSV
```

Without `--runner`, `seed load` prints the SQL. With it, the runner receives one
statement for each call, the `CREATE TABLE` and then one `INSERT` for each batch, which
suits drivers that reject multi-statement scripts, such as BigQuery and Snowflake.
`seed diff` needs a runner module with `query(sql)`. For seed file fields, see
[Project files](../../docs/reference/project-files.md). Seed column types map to each
`--dialect` as follows:

| Seed type                   | BigQuery    | Snowflake        | PostgreSQL         | DuckDB             | MySQL                   | Databricks       | ClickHouse                 |
| --------------------------- | ----------- | ---------------- | ------------------ | ------------------ | ----------------------- | ---------------- | -------------------------- |
| `STRING`                    | `STRING`    | `VARCHAR`        | `VARCHAR(4096)`    | `VARCHAR`          | `VARCHAR(4096)`         | `STRING`         | `Nullable(String)`         |
| `VARCHAR`, `TEXT`           | `STRING`    | as written       | as written         | as written         | `VARCHAR(4096)`, `TEXT` | `STRING`         | `Nullable(String)`         |
| `INTEGER`, `INT`            | `INT64`     | `INTEGER`        | `INTEGER`          | `INTEGER`          | `INTEGER`               | `INTEGER`        | `Nullable(Int64)`          |
| `FLOAT`, `DOUBLE`, `NUMBER` | `FLOAT64`   | `FLOAT`          | `DOUBLE PRECISION` | `DOUBLE PRECISION` | `DOUBLE`                | `DOUBLE`         | `Nullable(Float64)`        |
| `DECIMAL`                   | `NUMERIC`   | `DECIMAL(38, 9)` | `DECIMAL`          | `DECIMAL(38, 9)`   | `DECIMAL(38, 9)`        | `DECIMAL(38, 9)` | `Nullable(Decimal(38, 9))` |
| `BOOLEAN`, `BOOL`           | `BOOL`      | `BOOLEAN`        | `BOOLEAN`          | `BOOLEAN`          | `BOOLEAN`               | `BOOLEAN`        | `Nullable(Bool)`           |
| `DATE`                      | `DATE`      | `DATE`           | `DATE`             | `DATE`             | `DATE`                  | `DATE`           | `Nullable(Date)`           |
| `TIMESTAMP`                 | `TIMESTAMP` | `TIMESTAMP`      | `TIMESTAMP`        | `TIMESTAMP`        | `DATETIME`              | `TIMESTAMP`      | `Nullable(DateTime64(3))`  |

A bare `DECIMAL` gets scale 9 where the dialect's default rounds fractions: scale 0 on
Snowflake, MySQL, and Databricks, and 3 on DuckDB. `NUMBER` is a float, as in seed
validation; Snowflake's bare `NUMBER` has scale 0, so it becomes `FLOAT`. For exact
values, use `DECIMAL` or `NUMBER(p, s)`.

Seeds also accept the following aliases and parameterized types. BigQuery maps them,
such as `BIGINT` to `INT64` and `VARCHAR(50)` to `STRING(50)`, and keeps
`NUMERIC(10, 2)`; other dialects keep them as written:

- Text: `CHAR`, `CHARACTER`, `NVARCHAR`.
- Integer: `BIGINT`, `SMALLINT`, `TINYINT`, `INT64`.
- Float: `REAL`, `FLOAT64`, `DOUBLE PRECISION`.
- Exact: `NUMERIC(p, s)`, `NUMBER(p, s)`.
- Temporal: `DATETIME`, `TIMESTAMP_NTZ`, `TIME`.

Any other type fails `seed validate` and `seed load`, naming the seed, column, and type.

Values become literals of the column type. Integers, floats, and booleans are bare.
Dates, timestamps, and decimals use `CAST('…' AS type)`, and a value that doesn't parse
is cast as quoted text, so the warehouse rejects it. A blank cell is `NULL`. Each
`INSERT` holds up to 1,000 rows and about 512 KB of SQL. `seed diff` compares values by
type: `1.50` matches `1.5`, `yes` matches `true`, and a timestamp matches the same
instant in the warehouse's format. If a load fails partway, the table can hold some
rows; fix the error and rerun `seed load`, which rebuilds the table
(`on_conflict: replace`) or inserts only the missing keys (`on_conflict: skip`).

## Entity resolution

Entity resolution finds records in different sources that describe the same entity and
merges them. You define the pipeline in YAML, and `dogsled entity-graph` commands
compile it to SQL, run it, export and apply reviews, and cluster the results. To create
starter specs, run `dogsled entity-graph quickstart` or `dogsled entity-graph scaffold`.
For the full workflow, agent tasks, and runner requirements, see the
[Entity graph authoring guide](../../docs/reference/advanced/entity-graph-authoring-guide.md).

Use entity resolution for tasks such as the following:

- Merge accounts or companies across CRM, ecommerce, and enrichment systems
- Deduplicate provider data before downstream modeling
- Produce a stable crosswalk from source-system IDs to unified entity IDs

The [B2B company master example](examples/entity-graph-b2b-company-master/) builds a
company master from Salesforce accounts, Shopify B2B companies, and an enrichment
vendor's data, with resolution, survivorship, and truthsets.

### Run entity resolution

To resolve companies across two sources, follow these steps:

1. Create a source spec for each input table.

1. Create a resolution spec in the `entity-graph/` folder:

   ```yaml
   # entity-graph/company_resolution.yml
   spec_version: '0.2'
   name: company_resolution
   type: resolution
   description: Resolve company entities across internal and provider sources.

   inputs:
     - ref: revops.salesforce_accounts
       role: internal
       trust_tier: gold
       id_fields: [salesforce_account_id]
     - ref: marketing.enrichment_vendor_companies
       role: provider
       trust_tier: bronze
       id_fields: [enrichment_vendor_company_id]

   standardize:
     - field: company_name
       transforms: [lowercase, strip_legal_suffixes, collapse_whitespace]
     - field: domain
       transforms: [lowercase, strip_www, strip_protocol]
     - field: phone
       transforms: [digits_only, strip_country_code]

   blocking:
     rules:
       - name: exact_domain
         key: standardized_domain
       - name: name_prefix
         key: 'LEFT(standardized_company_name, 6)'

   deterministic_rules:
     - name: duns_match
       conditions:
         - field: duns_number
           operator: exact
           both_not_null: true
       action: auto_merge
       confidence: 1.0

   scoring:
     method: weighted_features
     features:
       - field: standardized_company_name
         algorithm: jaro_winkler
         weight: 0.45
       - field: standardized_domain
         algorithm: exact
         weight: 0.25
       - field: standardized_phone
         algorithm: exact
         weight: 0.15

   thresholds:
     auto_merge: 0.93
     review: 0.6
     auto_reject: 0.6

   entity_id_policy:
     strategy: stable
     new_id: component_id
     merge: oldest_entity_id
     split: preserve_anchor

   outputs:
     target_schema: ENTITY_GRAPH
   ```

1. Validate and compile the spec:

   ```bash
   dogsled entity-graph resolve validate company
   dogsled entity-graph resolve validate company --json
   dogsled entity-graph resolve compile company -o ./sql
   dogsled entity-graph resolve compile company --json
   ```

1. Run the pipeline. To see the plan and SQL first, pass `--dry-run`:

   ```bash
   # Show the execution plan and emitted SQL
   dogsled entity-graph resolve run company --dry-run

   # Execute against the warehouse
   dogsled entity-graph resolve run company --runner ./runner.js

   # Emit a machine-readable execution summary
   dogsled entity-graph resolve run company --runner ./runner.js --json
   ```

   `resolve run` builds `company__standardized`, `company__candidate_pairs`,
   `company__pair_scores`, and `company__review_queue`, and then clusters the merged
   pairs into the stable ID, crosswalk, golden record, and profile tables.

1. Export the review queue:

   ```bash
   # With a query-capable runner, write real CSV
   dogsled entity-graph review export company --format csv --runner ./runner.js --output ./review/company_queue.csv

   # Without --runner, emit the SQL query you should run in the warehouse
   dogsled entity-graph review export company --format csv

   # For agents, emit structured JSON instead of CSV/SQL stdout
   dogsled entity-graph review export company --runner ./runner.js --json
   ```

1. Apply the review decisions and cluster again:

   ```bash
   dogsled entity-graph review apply --input ./review/company_queue.csv --entity company --runner ./runner.js
   dogsled entity-graph resolve cluster company --runner ./runner.js
   dogsled entity-graph resolve cluster company --runner ./runner.js --json
   ```

### Resolution spec fields

A resolution spec takes the following fields:

| Field                   | Required | Description                                                                                                                      |
| ----------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `spec_version`          | Yes      | Must be `"0.2"`                                                                                                                  |
| `name`                  | Yes      | Resolution identifier, usually `ENTITY_resolution`                                                                               |
| `type`                  | Yes      | Must be `resolution`                                                                                                             |
| `description`           | Yes      | Summary of the resolution                                                                                                        |
| `inputs`                | Yes      | Input sources, each with `ref` and `id_fields`, and optional `role` (`internal` or `provider`) and `trust_tier`                  |
| `standardize`           | No       | Ordered field transforms. See [Standardize functions](#standardize-functions)                                                    |
| `blocking`              | No       | Rules that generate candidate pairs. Without blocking, every pair is a candidate                                                 |
| `deterministic_rules`   | No       | Exact-match rules that merge a pair (`action: auto_merge`) or send it to review (`action: flag_for_review`)                      |
| `scoring`               | No       | `weighted_features` fuzzy matching, or `fellegi_sunter` probabilistic matching                                                   |
| `thresholds`            | Yes      | Score bands that route pairs. See [Thresholds](#thresholds)                                                                      |
| `agent_policy`          | No       | AI review settings                                                                                                               |
| `entity_id_policy`      | No       | Stable serving-ID policy. Defaults to `stable`, with component IDs for new entities, oldest-ID merge survival, and anchor splits |
| `pair_count_warn_limit` | No       | Warn when candidate-pair generation exceeds this count                                                                           |
| `semantic_triage`       | No       | Embedding similarity that moves review pairs to merge or reject                                                                  |
| `entity_semantics`      | No       | Definition, categories, and examples of the entity for AI review                                                                 |
| `profile`               | No       | Golden-record attributes, PII masking, quality scoring, activations, and clean views                                             |
| `outputs`               | No       | Overrides such as `target_schema`                                                                                                |

A spec needs `deterministic_rules`, `scoring`, or both. To cap the candidates without
blocking, set an empty `rules` list and a `candidate_limit`, such as
`blocking: { rules: [], candidate_limit: 5000 }`.

### Thresholds

Thresholds must satisfy the following order:

```text
auto_merge > review >= auto_reject
```

Pairs at or above `auto_merge` merge automatically, and pairs from `review` up to
`auto_merge` go to `__review_queue`. To turn off merges by score, set
`auto_merge: null`; then only deterministic rules merge pairs, and the spec needs one.

### Output tables

Tables take their names from the entity, not the spec: `company_resolution` creates
`company__pair_scores`, not `company_resolution__pair_scores`. Resolution creates the
following tables:

| Table                    | DDL strategy         | Purpose                                                    |
| ------------------------ | -------------------- | ---------------------------------------------------------- |
| `__standardized`         | create or replace    | Normalized input rows                                      |
| `__resolve_state`        | create if not exists | Source watermarks for incremental runs                     |
| `__match_inbox`          | create if not exists | Records that `match --mode stage` queues                   |
| `__candidate_pairs`      | create or replace    | Candidate pairs after blocking                             |
| `__pair_scores`          | create or replace    | Deterministic and fuzzy pair scores                        |
| `__review_queue`         | create or replace    | Ambiguous pairs that wait for review                       |
| `__review_decisions`     | create if not exists | Append-only decision log                                   |
| `__components`           | create or replace    | Current connected-component topology                       |
| `__entity_id_events`     | create if not exists | Append-only stable-ID assignment events                    |
| `__entity_id_record_map` | create if not exists | Latest stable entity for every record ever seen            |
| `__entity_id_current`    | create if not exists | Current active record membership                           |
| `__entity_id_aliases`    | create if not exists | Retired IDs that resolve to active IDs                     |
| `__clusters`             | create or replace    | Stable entity assignments; `cluster_id` equals `entity_id` |
| `__crosswalks`           | create or replace    | Source record to stable entity mapping                     |
| `__golden_record`        | create if not exists | Golden attributes, one row for each entity and attribute   |
| `__golden`               | create or replace    | One wide golden row for each entity                        |
| `__golden_masked`        | create or replace    | View of `__golden` with `profile.pii_controls` masking     |
| `__entity_profile`       | create or replace    | Profile attributes, confidence, and freshness              |
| `__entity_quality`       | create or replace    | Trust scores and trust tier for each entity                |
| `__forgotten_records`    | create if not exists | Records removed with `entity-graph forget`                 |
| `__not_match_edges`      | create if not exists | Explicit rejections that block rematches                   |
| `__survivorship_audit`   | create if not exists | Field-level provenance audit trail                         |
| `__split_events`         | create if not exists | Cluster splits that `review unmerge` records               |

### Standardize functions

Each `standardize` entry names a resolution `field` and a list of `transforms`, which
apply in order. The output column is `standardized_FIELD`:

```yaml
standardize:
  - field: company_name
    transforms: [strip_legal_suffixes, lowercase, collapse_whitespace]
  - field: domain
    transforms: [strip_www, lowercase]
  - field: phone
    transforms: [digits_only, strip_country_code]
```

The following transforms are available:

| Transform                     | Effect                                                                               | Model Spec function equivalent                |
| ----------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------- |
| `lowercase`                   | Lowercase all characters                                                             | `lower(col)`                                  |
| `uppercase`                   | Uppercase all characters                                                             | `upper(col)`                                  |
| `trim`                        | Remove leading and trailing whitespace                                               | `trim(col)`                                   |
| `collapse_whitespace`         | Collapse runs of whitespace into one space                                           | `collapse_whitespace(col)`                    |
| `nullif_empty`                | Convert blank strings to `NULL`                                                      | `nullif_empty(col)`                           |
| `normalize_email`             | Trim and lowercase emails                                                            | `normalize_email(col)`                        |
| `normalize_email_uid2`        | Normalize emails with UID2-compatible Gmail dot and plus handling                    | `normalize_email_uid2(col)`                   |
| `extract_email_domain`        | Extract the domain from an email address                                             | `extract_email_domain(col)`                   |
| `strip_email_subaddress`      | Remove plus-addressing                                                               | `strip_email_subaddress(col)`                 |
| `strip_accents`               | Remove common accents and diacritics                                                 | `strip_accents(col)`                          |
| `strip_legal_suffixes`        | Remove a trailing legal suffix, such as Inc., LLC, Ltd., Corp., or Co.               | `strip_legal_suffixes(col)`                   |
| `strip_trading_as`            | Remove d/b/a, dba, trading as, and t/a aliases                                       | `strip_trading_as(col)`                       |
| `normalize_company`           | Company-name cleanup in one step                                                     | `normalize_company(col)`                      |
| `strip_www`                   | Remove `http://`, `https://`, and `www.` prefixes                                    | `strip_www(col)`                              |
| `strip_protocol`              | Remove `http://` or `https://` prefixes                                              | `strip_www(col)` (same function handles both) |
| `extract_domain`              | Extract the host from full URLs                                                      | `extract_domain(col)`                         |
| `digits_only`                 | Keep only the digits `0–9`                                                           | `digits_only(col)`                            |
| `strip_country_code`          | Remove a leading US or Canada `1` from 11-digit phone strings                        | `strip_country_code(col)`                     |
| `strip_phone_extension`       | Remove extension suffixes from phone strings                                         | `strip_phone_extension(col)`                  |
| `normalize_phone`             | Phone cleanup in one step                                                            | `normalize_phone(col)`                        |
| `normalize_state`             | Normalize US state names and abbreviations to two-letter codes                       | `normalize_state(col)`                        |
| `expand_street_abbreviations` | Convert USPS street suffixes, unit designators, and directionals to short forms      | `expand_street_abbreviations(col)`            |
| `normalize_street`            | Lowercase, remove punctuation, collapse whitespace, and standardize USPS tokens      | `normalize_street(col)`                       |
| `normalize_postal`            | Trim, uppercase, and compact postal codes, and shorten US ZIP+4 codes to five digits | `normalize_postal(col)`                       |
| `remove_punctuation`          | Remove punctuation, leaving letters, digits, and spaces                              | `remove_punctuation(col)`                     |
| `fingerprint`                 | Build a sorted, deduplicated token key for matching                                  | `fingerprint(col)`                            |
| `parse_number`                | Parse formatted currency and number strings                                          | `parse_number(col)`                           |
| `sha256`                      | Hash with SHA-256. Must be the last transform                                        | `sha256(col)`                                 |
| `hmac_sha256`                 | Keyed match hash with `DOGSLED_MATCH_KEY_SECRET`. Must be the last transform         | `hmac_sha256(col)`                            |

A field hashed with `sha256` or `hmac_sha256` can use only `exact` scoring.
`parse_dates` isn't a transform; the profiler uses that name for a suggestion. To parse
dates, use `parse_date(col, 'iso8601')` in a staging model column, and then reference
the cleaned column in the resolution field.

The following transform orders suit common fields:

- Company name: `[strip_legal_suffixes, lowercase, collapse_whitespace]`
- Domain: `[strip_www, strip_protocol, lowercase]`
- Phone: `[digits_only, strip_country_code]`
- Email: `[lowercase, trim]`
- State: `[normalize_state]`

### Fuzzy algorithms

Scoring features use the following algorithms:

| Algorithm          | Best for                   |
| ------------------ | -------------------------- |
| `exact`            | IDs, domains, hard keys    |
| `jaro_winkler`     | Company or person names    |
| `edit_distance`    | Short strings with typos   |
| `soundex`          | Phonetic name matching     |
| `numeric_distance` | Numeric proximity          |
| `date_proximity`   | Dates within a known range |
| `token_cosine`     | Multi-word text            |

Fuzzy algorithms compile only to native functions; if a target lacks one, compilation
fails instead of passing raw SQL through. `soundex` works on every target.
`jaro_winkler` and `edit_distance` work on Snowflake, BigQuery, Databricks, DuckDB, and
PostgreSQL, and ClickHouse also has `edit_distance`. `token_cosine` works on those five
targets and Redshift. MySQL has only `soundex`. `metaphone` works only on PostgreSQL and
pgvector, with the extension that provides it.

### Review workflow

The review commands behave as follows:

- With a `--runner` module that implements `query()`, `review export` writes CSV, JSON,
  or YAML rows. Without `--runner`, it prints the SQL to run yourself.
- `review export --json` returns an envelope with the row count, the output path, and
  the rows when they go to standard output.
- `review apply` accepts the entity name (`company`) or the spec name
  (`company_resolution`), writes the decisions to the entity's tables, and with
  `--json` returns counts and the status of each statement.
- `resolve cluster` turns merge decisions into `__clusters` and `__crosswalks`.
- Every `resolve`, `review`, and seed command that changes data accepts `--json`.

`resolve` also has `init`, `report`, `status`, `estimate`, and `inspect` commands, and
`review` has `list`, `show`, `decide`, `unmerge`, and `feedback`. For their options, see
[`dogsled entity-graph resolve`](../../docs/reference/cli.md#dogsled-entity-graph-resolve)
and
[`dogsled entity-graph review`](../../docs/reference/cli.md#dogsled-entity-graph-review)
in the CLI reference.

### Survivorship

After clustering, survivorship rules choose each attribute's value in an entity's golden
record. Define a survivorship spec in `entity-graph/`:

```yaml
# entity-graph/company_survivorship.yml
spec_version: '0.2'
name: company_survivorship
type: survivorship
description: Golden-record rules for company.
resolution_ref: company_resolution

entity_id_policy:
  strategy: stable_uuid

default_timestamp_field: updated_at
```

The `survivorship` commands are `init`, `validate`, `compile`, `run`, and `inspect`. For
their options, see
[`dogsled entity-graph survivorship`](../../docs/reference/cli.md#dogsled-entity-graph-survivorship).
`survivorship run` writes each attribute's chosen value, source, and strategy to
`__survivorship_audit`. Clustering builds `__golden_record` and `__golden` and applies
the survivorship rules when a spec exists. To check one cluster, run
`survivorship inspect` with `--cluster-id`.

### Truthsets

A truthset is a CSV file of labeled pairs that measures and tunes threshold quality.
Define a truthset spec in `entity-graph/`:

```yaml
# entity-graph/company_truthset.yml
spec_version: '0.2'
name: company_truthset
type: truthset
description: Regression labels for company matching.
resolution_ref: company_resolution

labels:
  format: csv
  path: data/company_truthset.csv

targets:
  min_auto_merge_precision: 0.98
```

The CSV file needs `pair_id` and `label` columns, and each label is `merge` or
`not_match`. `labels.path` is relative to the spec file.

`truthset init` creates a spec and CSV file, and `truthset validate` checks them.
`truthset score` reports precision and recall at the current thresholds, and
`truthset tune` recommends thresholds from labeled scores; treat a recommendation as
input to a reviewed spec change, not as an automatic rewrite. `truthset train` learns
the match and non-match probabilities of `fellegi_sunter` scoring. `score`, `tune`, and
`train` need a `--runner` module. For their options, see
[`dogsled entity-graph truthset`](../../docs/reference/cli.md#dogsled-entity-graph-truthset).

### Agent tasks

The `agent` commands run bounded, one-shot tasks for coding agents and scheduled
routines, on top of the `resolve`, `review`, `survivorship`, and `truthset` commands.
Start with `agent triage`, which recommends one next action for each entity. Run
`agent review-batch` with `--mode propose`, and use `--mode apply` only when your policy
allows writes. The other tasks are `survivorship-refresh`, `truthset-regress`,
`onboard-discover`, `onboard-generate`, and `onboard-verify`. `agent init-profile`
creates a task profile YAML file, and `--profile PATH` reads entity names, the mode, and
output paths from one. For their options, see
[`dogsled entity-graph agent`](../../docs/reference/cli.md#dogsled-entity-graph-agent).

## Configuration

An optional `model-spec.yml` file at the project root holds Model Spec settings, all
optional; the warehouse dialect, schema, database, and credentials live in integration
files. Dogsled finds sources, models, metrics, relationships, verified queries, and
integrations by their `type` anywhere in the project, so their folder keys don't limit
where those files live, but `seeds_dir` and `entity_graph_dir` still locate seeds and
entity graph specs. A configuration file elsewhere must declare
`type: model_spec_config`:

```yaml
type: model_spec_config # Required only when the file is not the root model-spec.yml
sources_dir: sources # Where source specs live
models_dir: models # Where model specs live
seeds_dir: seeds # Where seed specs live
entity_graph_dir: entity-graph # Where entity graph specs live
integrations_dir: integrations # Where integration specs live
targets_dir: targets # Where load-target specs live
metrics_dir: metrics # First-class named measures
relationships_dir: relationships # Multi-column join descriptions
vqs_dir: vqs # Verified NLQ-to-SQL pairings
```

`checkpoint_store` sets where agentic models keep checkpoints: an `integration` and a
`schema`, and optional `database`, `lease_seconds`, and `retention_days`. For more
information, see [Agentic execution state](docs/agentic-state.md). The removed
`dialect` and `schema` keys fail validation, and `mdm_dir` still works as an alias for
`entity_graph_dir`.

## Library API

Code in this repository imports the compiler from `@bobsled-inc/model-spec`.
Applications that install `@bobsled-inc/dogsled` import the same functions from
`@bobsled-inc/dogsled/model-spec`, `@bobsled-inc/dogsled/model-spec/project`, and
`@bobsled-inc/dogsled/connections`. The following example compiles every model for
Snowflake:

```ts
import {
  buildDag,
  buildSourceRegistry,
  buildModelRegistry,
  parseTransformSpecFromParsed,
  generateSql,
  collectYamlFiles,
} from '@bobsled-inc/model-spec';

const { registry } = buildSourceRegistry('./sources');
const modelFiles = collectYamlFiles('./models');
const { order } = buildDag(modelFiles);

const modelReg = buildModelRegistry(
  order.map((n) => n.name),
  'PUBLIC',
  'snowflake'
);

for (const node of order) {
  const { spec } = parseTransformSpecFromParsed(node.parsedSpec, registry, modelReg);
  const sql = generateSql(spec, 'PUBLIC', 'snowflake');
  console.log(sql);
}
```

### Dialect introspection

To query compiler targets and their capabilities at run time, use the dialect
functions:

```ts
import {
  SUPPORTED_DIALECTS,
  CANONICAL_DIALECTS,
  resolveDialectProfile,
  supportsDialectCapability,
  supportsFuzzyAlgorithm,
  isSupportedDialect,
} from '@bobsled-inc/model-spec';

// All compiler targets (snowflake, bigquery, postgres, pgvector, redshift, ...)
console.log(SUPPORTED_DIALECTS);

// Inspect a target's profile
const profile = resolveDialectProfile('redshift');
console.log(profile.canonicalDialect); // 'postgres'
console.log(profile.capabilities.flattenJson); // false

// Capability queries
supportsDialectCapability('redshift', 'qualify'); // true
supportsFuzzyAlgorithm('redshift', 'jaro_winkler'); // false

// Validate user input
isSupportedDialect('redshift'); // true
isSupportedDialect('oracle'); // false
```

### Custom SQL runner

For custom orchestration, resolve a runner from an integration with
`@bobsled-inc/connections`:

```ts
import { executeSqlStatements } from '@bobsled-inc/model-spec';
import {
  loadIntegration,
  resolveRunner,
  EnvSecretResolver,
  interpolateSecrets,
} from '@bobsled-inc/connections';

const integration = await loadIntegration(process.cwd(), 'duckdb');
const secretResolver = new EnvSecretResolver();
const interpolated = await interpolateSecrets(integration, secretResolver);
const runnerModule = await resolveRunner(interpolated, { secretResolver });

const results = await executeSqlStatements(statements, runnerModule.run, {
  onInfo: (msg) => console.log(msg),
  onError: (msg) => console.error(msg),
});

await runnerModule.close?.();
```

To plug in your own runner, create a `CustomRunnerRegistry`, call its
`register(sourceType, authType, factory)` method, and pass the registry to
`resolveRunner(integration, { customRunners })`.

### Metadata entities

To load metrics, relationships, and verified queries and check their references, import
the registry functions from the `project` subpath:

```ts
import {
  loadMetadataRegistry,
  validateMetadataReferences,
} from '@bobsled-inc/model-spec/project';

const registry = await loadMetadataRegistry(process.cwd(), {
  metricsDir: 'metrics',
  relationshipsDir: 'relationships',
  vqsDir: 'vqs',
});

validateMetadataReferences(registry, {
  modelNames: new Set([...]),
  sourceKeys: new Set([...]),
  integrationHandles: new Set([...]),
});
```

## Dialects

The compiler quotes identifiers for each target as follows:

| Dialect      | Quoting     | Case       | Example          |
| ------------ | ----------- | ---------- | ---------------- |
| `snowflake`  | `"COL"`     | UPPER      | `"ORDER_ID"`     |
| `bigquery`   | `` `col` `` | lower      | `` `order_id` `` |
| `postgres`   | `"col"`     | lower      | `"order_id"`     |
| `databricks` | `` `col` `` | lower      | `` `order_id` `` |
| `mysql`      | `` `col` `` | lower      | `` `order_id` `` |
| `duckdb`     | `"col"`     | lower      | `"order_id"`     |
| `clickhouse` | `` `col` `` | as written | `` `ORDER_ID` `` |

`redshift` and `pgvector` quote like `postgres`. The compiler also maps function calls:
for example, `DATEDIFF` on Snowflake becomes `DATE_DIFF` on BigQuery.

## Agentic models

An agentic model (`model_kind: agentic`) sends prepared rows to an AI executor and
stores the typed results as a table. From the CLI, the executor is a module that you
supply or the built-in TypeSafe classifier. Start with
[Agentic models](../../docs/guides/agentic-models.md), then use the
[YAML reference](../../docs/reference/advanced/agentic-model-reference.md),
[operations guide](../../docs/reference/advanced/agentic-model-operations.md), and
[host integration guide](docs/agentic-hosts.md). The
[contracts guide](docs/agentic-contracts.md) covers the public
`@bobsled-inc/model-spec/agentic` schemas and executor interface, the
[execution state guide](docs/agentic-state.md) covers durable checkpoints, supplied
stores, and explicit start and resume calls, and the
[publication guide](docs/agentic-publication.md) covers atomic output and receipts.

### Incremental agentic inputs

To process only new rows, declare a cursor on an agentic model input:

```yaml
sources:
  pairs:
    ref: candidate_pairs
    incremental:
      cursor_field: updated_at
```

The first batch reads all input rows; later batches read rows whose cursor is strictly
greater than the last published batch's cursor. Dogsled freezes these inputs and their
maximum cursors in the execution checkpoint, and it advances the shared cursor only
after it confirms publication. An input that succeeds with zero output rows still
advances progress. Output metadata timestamps don't control this cursor.

Use a non-null timestamp, date, integer, or number column. Timestamps that hosts return
must be UTC ISO strings; Dogsled keeps fractional seconds. Late inputs with an older or
equal cursor aren't selected, and a deletion needs an explicit input record. Cursor
fields must belong to prepared inputs, not to sources that only tools read. Dogsled
filters each input independently, so plan grouped or reduced inputs that need
unchanged context rows accordingly.

Where Dogsled stores cursors depends on the execution configuration:

- Local file checkpoints share one `agentic_cursors` index in
  `.dogsled/model-spec/run-state.json`.
- The default DuckDB publisher shares one `_dogsled_agentic_publication.cursors` table
  across models when no separate checkpoint store is supplied.
- A configured warehouse checkpoint store shares one `__dogsled_cursors` table in its
  system schema, on PostgreSQL, Snowflake, BigQuery, or Databricks. Databricks requires
  catalog-managed transactions, as publication does.
- Library hosts can supply `agentic.cursorStore` or expose `cursors` on their checkpoint
  store. Dogsled doesn't fall back to local cursors for a supplied store.

A cursor record belongs to a scope, a model, and a target, holds each input's bookmark,
and reserves the run ID of the unfinished batch; resume that ID to reuse saved work. A
fresh start can take over an unpublished batch only after it acquires the run
exclusively and durably retires the old run, and a prepared or confirmed publication
must be resumed first; see
[fresh-start recovery](docs/agentic-state.md#starting-fresh-after-a-failed-incremental-run).
Changing input references or cursor fields conflicts with existing progress, so migrate
or reset that progress explicitly. Dogsled rejects `fullRefresh` for incremental agentic
models, and it doesn't reset their cursors.

A run takes the oldest new rows that fit in one batch, in cursor order, leaves the rest
for the next run, and warns that more rows are waiting. A batch is what the run's state
store holds: 10,000 rows and 16 MiB on the row store on DuckDB, PostgreSQL, and
Snowflake, which includes the CLI's default DuckDB run files, and 1,000 rows and 1 MiB
on the file store and the warehouse store; see
[row store limits](docs/agentic-state.md#row-store-limits). The run saves this limit
with the batch, so a resumed run warns too. A batch never splits rows that share the
cursor value at the cut; if more rows share one value than fit, the run fails and asks
for a cursor with more distinct values.

Hosts receive `prepare(context).incremental` with `cursor_field` and an optional
`after`. Apply the filter **before** the input row limit; Dogsled checks the returned
rows again. Hosts that set `incrementalBatches` also receive `batch: true` and must
order rows by the cursor; for other hosts, a run fails when the backlog doesn't fit.
Existing hosts stay valid for bounded inputs but must push the filter down to process
large tables efficiently. Agentic input cursors require durable publication, not the
experimental publication callback.

## Ossie import and export

Dogsled imports and exports semantic models in the Apache Ossie (incubating) format.
`dogsled model ossie import` and `dogsled model ossie export` convert between Ossie
`0.1.1` documents and native source, model, metric, and relationship YAML. Build
settings and verified queries are carried in `COMMON` extensions under the default key
`BOBSLED`. For the CLI and SDK, incomplete imports, `COMMON` extensions, metadata
preservation, export limits, and migration from older raw Ossie project files, see
[Import and export Ossie semantic models](docs/ossie-interchange.md).

## License

Apache-2.0
