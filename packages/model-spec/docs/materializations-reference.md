# Materializations reference

The `materialization` block of a model says how Dogsled builds the model in the warehouse.
Model Spec has seven materialization types: `view`, `table`, `incremental`, `ephemeral`,
`snapshot`, `dynamic_table`, and `materialized_view`. The compiler maps each type to DDL
for the dialect of the target integration. When the dialect doesn't support a type, the
compiler fails with exit code 2 instead of falling back to another type.

Every model needs a `materialization` block. Hooks and the target location are fields of
the model, so put `pre_hook`, `post_hook`, `target_schema`, and `target_database` next to
`materialization`, not inside it.

## Types

- `view`: runs `CREATE OR REPLACE VIEW`. A view stores no data and is always fresh.
- `table`: rebuilds the whole table on every run. The DDL depends on the dialect:
  - Snowflake, BigQuery, Databricks, and DuckDB run `CREATE OR REPLACE TABLE`.
  - ClickHouse runs `CREATE OR REPLACE TABLE ... ENGINE = MergeTree() ORDER BY tuple()`.
  - PostgreSQL, pgvector, and Redshift build `NAME__dogsled_new`, rename the live table to
    `NAME__dogsled_old`, rename the new table into place, and drop the old table with
    `CASCADE`. The live table stays available while the new copy builds, and the rename
    avoids the error `cannot drop table because other objects depend on it` when a
    `materialized_view` reads the table. `CASCADE` drops that dependent view. Dogsled
    re-creates it later in the same run, because the model that owns it runs after this
    table.
  - MySQL runs `DROP TABLE IF EXISTS`, and then `CREATE TABLE`.
- `incremental`: creates the table on the first run and applies a strategy on later runs.
  For more information, see [Incremental strategies](#incremental-strategies).
- `ephemeral`: inlines the model as a CTE in the models that read it. Dogsled runs no DDL,
  so the model isn't a database object.
- `snapshot`: keeps the history of changes to the tracked columns of each key as
  slowly changing dimension type 2 (SCD-2) rows. For more information, see
  [Snapshots](#snapshots).
- `dynamic_table`: creates a Snowflake dynamic table with a `target_lag` and a
  `warehouse`. It works on Snowflake only.
- `materialized_view`: creates a materialized view that the warehouse manages.

## Dialect support

The following table shows which types the compiler supports for each dialect.
`dogsled model run` runs models only on the warehouses that
[Compatibility and support](../../../docs/reference/compatibility.md) lists, so the
MySQL and Redshift columns describe only the SQL that the compiler generates:

| Type                | Snowflake | BigQuery | PostgreSQL | Databricks | MySQL | DuckDB | Redshift |    ClickHouse     |
| ------------------- | :-------: | :------: | :--------: | :--------: | :---: | :----: | :------: | :---------------: |
| `view`              |    Yes    |   Yes    |    Yes     |    Yes     |  Yes  |  Yes   |   Yes    |        Yes        |
| `table`             |    Yes    |   Yes    |    Yes     |    Yes     |  Yes  |  Yes   |   Yes    |        Yes        |
| `incremental`       |    Yes    |   Yes    |    Yes     |    Yes     |  Yes  |  Yes   |   Yes    | `append` strategy |
| `ephemeral`         |    Yes    |   Yes    |    Yes     |    Yes     |  Yes  |  Yes   |   Yes    |        Yes        |
| `snapshot`          |    Yes    |   Yes    |    Yes     |    Yes     |  Yes  |  Yes   |   Yes    |        No         |
| `dynamic_table`     |    Yes    |    No    |     No     |     No     |  No   |   No   |    No    |        No         |
| `materialized_view` |    Yes    |   Yes    |    Yes     |    Yes     |  No   |   No   |   Yes    |        No         |

pgvector uses the PostgreSQL column. The flags `materializedView`, `dynamicTable`,
`incrementalMerge`, and `snapshot` on `DialectProfile.capabilities` record this table,
and `supportsDialectCapability(dialect, capability)` reads them.

An unsupported type fails at compile time with exit code 2. The error suggests another
type: `materialized_view` for a `dynamic_table` when the dialect supports materialized
views, and `table` in every other case.

ClickHouse has no `MERGE` statement, so the compiler treats incremental merge as
unsupported there. It doesn't reject the `merge` strategy at compile time. Use the
`append` strategy on ClickHouse.

## Choose a type

| Need                                                                                    | Type                                                  |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Always-fresh exploratory queries                                                        | `view`                                                |
| Curated outputs that many consumers read                                                | `table`                                               |
| Source data that grows fast, and you want an incremental refresh                        | `incremental` (`merge`, `append`, or `delete_insert`) |
| Internal staging logic that doesn't need storage                                        | `ephemeral`                                           |
| Slowly changing dimensions where you need history                                       | `snapshot`                                            |
| Snowflake-managed outputs that stay fresh                                               | `dynamic_table`                                       |
| A cached query that the warehouse manages (Snowflake, BigQuery, PostgreSQL, Databricks) | `materialized_view`                                   |

For `incremental`, use `merge` for upserts, `append` for sources that only insert, and
`delete_insert` for batched updates that must fully replace a slice of the target.

## Schema changes

The `on_schema_change` setting applies to `incremental` and `snapshot` models. Dogsled
compares the columns of the model, with their names, types, keys, and nullability, to the
columns of the last successful run:

- `fail` is the default. When the columns change, the model fails with exit code 3, and
  Dogsled doesn't advance the run state. Rebuild the table with `--full-refresh`, or
  change the spec back.
- `full_refresh` rebuilds the table automatically when the columns change. Dogsled
  discards the prior data and reports a warning, so the rebuild is visible in logs.

Snapshots accept only `fail`, because a rebuild loses the history. The schema rejects
`full_refresh` for a snapshot.

```yaml
materialization:
  type: incremental
  strategy: merge
  unique_key: order_id
  incremental_filter: 'updated_at > DATEADD(hour, -2, self)'
  on_schema_change: full_refresh
```

## Change a materialization

Dogsled records the materialization type of each model in the run state. When you change
the type of a model that has run before, Dogsled handles the change as follows:

- The same type: nothing changes.
- `view` to `table`, or `table` to `view`: Dogsled drops the old object with
  `DROP VIEW IF EXISTS` or `DROP TABLE IF EXISTS`, and then creates the new one. On
  Snowflake, `CREATE OR REPLACE` includes `COPY GRANTS`, which preserves privileges only.
  It doesn't preserve future grants, masking policies, row access policies, or ownership.
- Any other change, such as `incremental` to `table` or `snapshot` to `table`: the model
  fails with exit code 3, and the message contains the exact `DROP` statement to run
  before you rerun the model. This guard prevents an accidental loss of data or history.
  To drop the old object and rebuild in one step, run the model with `--full-refresh`.

The failure message has the following form:

```text
Materialization type for model `fct_orders` changed from `incremental` to `table`.
This transition could lose data or history and must be performed explicitly.

To migrate:
  DROP TABLE IF EXISTS "ANALYTICS"."FCT_ORDERS";
  -- then re-run: dogsled model run fct_orders

Dialect: snowflake
```

A change to `strategy`, `unique_key`, `incremental_filter`, `on_schema_change`,
`target_schema`, or `target_database` also triggers a rebuild. Dogsled drops the table at
its previous location, creates it again, and reports the change as a warning.
Whitespace-only edits to `incremental_filter` don't count as a change.

> [!CAUTION]
> A configuration change rebuilds the table from the current source rows. History that
> the source no longer has is lost.

## Hooks

The model fields `pre_hook` and `post_hook` are lists of SQL statements. Dogsled runs the
pre-hooks before the DDL of the materialization and the post-hooks after it, in the same
execution batch. An `ephemeral` model runs no hooks.

In a hook, `{schema}` becomes the effective target schema, and `{name}` becomes the model
name:

```yaml
materialization:
  type: table
pre_hook:
  - "CALL ops.set_session_tag('build:{name}')"
post_hook:
  - 'ANALYZE {schema}.{name}'
```

Validation rejects a hook that contains a semicolon, or that starts with `DROP`, `ALTER`,
`TRUNCATE`, `DELETE`, `GRANT`, or `REVOKE`. Use a stored procedure with `CALL`, or admin
tooling outside the hooks, for those operations.

## Snapshots

A snapshot keeps one row for each version of a key. A snapshot has the following
settings:

- `unique_key`: required. A column name, or a list of column names.
- `tracked_columns`: optional. The columns whose changes create a new version. The
  default is every column that isn't a key. The list can't include a key column.
- `valid_from_column` and `valid_to_column`: optional. The default names are `valid_from`
  and `valid_to`.
- `on_schema_change`: must be `fail`.

Dogsled adds a boolean column named `is_current` to every snapshot.

On the first run, Dogsled creates the table with every source row as a current row:
`is_current` is `TRUE`, `valid_from` is `CURRENT_TIMESTAMP`, and `valid_to` is `NULL`. On
each later run, Dogsled runs two steps:

1. Close the changed rows. A `MERGE` (an `UPDATE` on MySQL) sets
   `valid_to = CURRENT_TIMESTAMP` and `is_current = FALSE` for the keys whose tracked
   columns changed. Change detection uses `IS DISTINCT FROM`, and MySQL uses `<=>`.
1. Insert the new versions. One `INSERT` with a `NOT EXISTS` condition adds a current row
   for each source key that has no current row in the target. That covers new keys and
   the keys that step 1 closed. The condition doesn't compare timestamps, so it's
   safe on dialects where `CURRENT_TIMESTAMP` differs between statements.

```yaml
spec_version: '0.2'
name: customer_history
type: model
description: SCD-2 of customer attributes
grain: customer_id
source:
  ref: ecom.raw_customers
columns:
  - name: customer_id
    expr: ID
    primary_key: true
  - name: name
    expr: NAME
  - name: email
    expr: EMAIL
  - name: tier
    expr: TIER
materialization:
  type: snapshot
  unique_key: customer_id
  tracked_columns: [name, email, tier]
```

## Dynamic table options

These options apply to `dynamic_table` on Snowflake only. Using `dynamic_table` on
another dialect fails with exit code 2.

- `target_lag`: optional. The default is `DOWNSTREAM`. Use `DOWNSTREAM`, or a duration
  string such as `'1 hour'` with the unit `second`, `minute`, `hour`, or `day`. A
  duration must be at least 60 seconds.
- `warehouse`: required, unless the Snowflake integration sets `connection.warehouse`,
  which the model then inherits. It must be a valid Snowflake identifier.

```yaml
materialization:
  type: dynamic_table
  target_lag: '1 hour'
  warehouse: TRANSFORMING_WH
```

To refresh whenever a downstream consumer needs fresh data, use `DOWNSTREAM`:

```yaml
materialization:
  type: dynamic_table
  target_lag: DOWNSTREAM
```

The compiler generates the following DDL for Snowflake. The `...` stands for the SELECT
statement of the model.

```sql
CREATE OR REPLACE DYNAMIC TABLE "ANALYTICS"."FCT_ORDERS"
  TARGET_LAG = '1 hour'
  WAREHOUSE = TRANSFORMING_WH COPY GRANTS
AS (
  ...
);
```

## Materialized view options

Materialized views work on Snowflake, BigQuery, PostgreSQL, and Databricks. The compiler
also generates them for Redshift. They don't work on MySQL, DuckDB, or ClickHouse.

BigQuery accepts the optional setting `max_staleness`. Write it as `"30 minute"`,
`"1 hour"`, or `"3 day"`, or as a BigQuery `INTERVAL "N" UNIT` value. The value must be
between 30 minutes and 3 days, inclusive. Setting `max_staleness` on another dialect
fails with exit code 2.

```yaml
# BigQuery with max_staleness
materialization:
  type: materialized_view
  max_staleness: '1 hour'
```

```yaml
# A plain materialized view on PostgreSQL
materialization:
  type: materialized_view
```

The compiler generates the following DDL for PostgreSQL. The `...` stands for the SELECT
statement of the model.

```sql
DROP MATERIALIZED VIEW IF EXISTS "analytics"."fct_orders";
CREATE MATERIALIZED VIEW "analytics"."fct_orders" AS (
  ...
);
```

## Incremental strategies

The `strategy` setting of an `incremental` model has three values. The default is
`merge`. Dogsled creates the table on the first run and ignores `incremental_filter`
then. On later runs, it applies the strategy, and it adds `incremental_filter` to the
`WHERE` clause of the SELECT statement.

- `merge` runs `MERGE INTO` with `WHEN MATCHED THEN UPDATE` and
  `WHEN NOT MATCHED THEN INSERT`. It requires `unique_key`. MySQL has no `MERGE`, so
  Dogsled runs `INSERT ... ON DUPLICATE KEY UPDATE` instead.
- `delete_insert` runs `DELETE FROM ... WHERE unique_key IN (...)`, and then
  `INSERT INTO`, inside a transaction (`BEGIN` and `COMMIT`, or `START TRANSACTION` and
  `COMMIT` on MySQL). On Snowflake, the transaction is one `EXECUTE IMMEDIATE` block of
  Snowflake Scripting that rolls back on any error, so it also works on runners that
  give each statement its own session, such as the Snowflake SQL API. It requires
  `unique_key`. Use it when the source emits batches that must fully replace earlier
  rows.
- `append` runs `INSERT INTO` only. It requires `incremental_filter`, because without it
  every run duplicates every row.

In `incremental_filter`, the keyword `self` stands for the table of the model. Dogsled
replaces it with the fully qualified table name.

```yaml
# merge: upsert on unique_key
materialization:
  type: incremental
  strategy: merge
  unique_key: order_id
  incremental_filter: 'updated_at > DATEADD(hour, -2, self)'
```

```yaml
# delete_insert: replace a batched slice
materialization:
  type: incremental
  strategy: delete_insert
  unique_key: [batch_id, order_id]
  incremental_filter: 'batch_id IN (SELECT batch_id FROM staging.recent_batches)'
```

```yaml
# append: a source that only inserts, such as an event stream
materialization:
  type: incremental
  strategy: append
  incremental_filter: "event_ts > (SELECT COALESCE(MAX(event_ts), TIMESTAMP '1970-01-01') FROM self)"
```

## Run state

Dogsled saves metadata for each model in `.dogsled/model-spec/run-state.json`, under the
key `INTEGRATION_HANDLE.MODEL_NAME`. An entry records the materialization type, the time
of the last run, a checksum of the spec, the columns of the model, and the settings whose
changes trigger a rebuild. Dogsled compares the saved state with the current spec to find
materialization changes, configuration changes, and schema changes.

When a model fails, its state doesn't advance, so you can fix the problem and rerun
safely. The `--full-refresh` flag treats each selected model as if it were on its first
run. Models outside the selection keep their state.

A library host can pass the prior state to `runProject` with the `state` option, so that
Dogsled doesn't read or write the file. For more information, see
[Model Spec programmatic API](programmatic-api.md).

## Errors and exit codes

- Exit code 2 means a validation failure: an unsupported dialect or option combination,
  malformed configuration, or a missing required option, such as `unique_key` for
  `merge`.
- Exit code 3 means that you must act before the run can continue: schema drift in `fail`
  mode, or an unsupported change of materialization type.
- Exit code 1 means a runtime or connection error.

The library function `runProject` doesn't throw for exit code 3. It returns `ok: false`,
and the failed model appears in `byIntegration[].executionResults` with `status: 'failed'`
and `exitCode: 3`. The `dogsled model run` command exits with code 3.

## Related pages

- [Model Spec README](../README.md): the YAML schema overview.
- [Build models](../../../docs/guides/build-models.md): a guide to authoring and running
  models.
- [Snowflake materializations tutorial](tutorials/snowflake-materializations.md): a
  multi-step tutorial.
- The `dogsled-model-spec` Built-in Skill: the authoring guide for coding agents.
