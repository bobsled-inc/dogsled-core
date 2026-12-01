# Publish a model across warehouses

This guide shows you how to publish a model that joins tables from several warehouses
and writes the result to one destination warehouse. It's for operators who already
build models with Dogsled.

When you run a published model, Dogsled copies each source table into a temporary
table in the destination, runs the model's `SELECT` statement in the destination, and
then materializes the result there. For model basics, see
[Build models](../../guides/build-models.md). For what publishing supports, see
[Cross-warehouse publishing limitations](cross-warehouse-limitations.md). For where
rows and credentials travel, see
[Cross-warehouse data flow and residency](cross-warehouse-data-flow.md). The
[cross-warehouse example](../../../examples/cross-warehouse/) is a project that you can
run.

## Before you begin

Make sure that you have the following:

- An integration file for each source warehouse and for the destination. Source
  integrations must not use `oauth` or `oauth_m2m` auth, because a token can expire
  during a long publish. For Snowflake, use `rsa_key` or `pat`; for Databricks, use
  `pat`.
- A destination integration that publishing supports: DuckDB with `file` auth,
  PostgreSQL with `password` auth, Snowflake, BigQuery, or Databricks with `pat` auth.
- The driver for each warehouse that the model reads or writes. For more information,
  see [Load data](../../guides/load-data.md).
- The grants and host resources in the following sections.

### Destination grants

The destination identity creates, fills, reads, and drops the temporary `_xwh_*`
tables, and creates and writes the target table. For Databricks, grant the service
principal the following privileges. Replace `CATALOG` with the destination catalog and
`TARGET_SCHEMA` with the schema of the target table.

| Object                                    | Grant                                  | Why                                               |
| ----------------------------------------- | -------------------------------------- | ------------------------------------------------- |
| Catalog `CATALOG`                         | `USE CATALOG`                          | Resolve schemas and tables.                       |
| Schema `CATALOG.TARGET_SCHEMA`            | `USE SCHEMA`, `CREATE TABLE`, `MODIFY` | Create the temporary tables and the target table. |
| The staging location, when you use UNLOAD | Read access                            | Load Parquet files into the temporary tables.     |

For a Snowflake, BigQuery, DuckDB, or PostgreSQL destination, grant the equivalent
privileges on the target schema: create and drop tables, insert, update, delete, and
merge rows, and read tables.

### Source grants

Each source needs read access to the tables that the model references. When a source
uses UNLOAD, the source warehouse also needs write access to the staging location.

### Dogsled host

The host that runs `dogsled model run` needs the following:

- Network access to every source and to the destination.
- Disk space in its temporary directory for every source that Dogsled streams. Dogsled
  keeps the streamed rows there until the publish ends.
- Enough memory for the largest streamed PostgreSQL, BigQuery, DuckDB, or API source.
  Dogsled receives the whole result of these sources at once; the Snowflake and
  Databricks drivers stream rows.
- Access to the staging location when a DuckDB source or destination uses UNLOAD,
  because DuckDB runs inside the Dogsled process.

The model's `SELECT` statement runs in the destination warehouse, not on the host.

## Write the model

A published model is a regular model file with a `publish` block. The following model
joins a PostgreSQL table with a Snowflake table and publishes the result to Databricks:

```yaml
# models/customer_event_revenue.yml
spec_version: '0.2'
name: customer_event_revenue
type: model
description: Customer events enriched with account names from Snowflake.
grain: event_id
publish:
  target: databricks
  target_schema: analytics
source:
  ref: postgres.events
joins:
  - ref: snowflake.accounts
    type: left
    on: postgres.events.account_id = snowflake.accounts.account_id
columns:
  - { name: event_id, expr: postgres.events.event_id, type: integer, primary_key: true }
  - { name: account_id, expr: postgres.events.account_id, type: integer }
  - { name: account_name, expr: snowflake.accounts.account_name, type: string }
  - { name: event_ts, expr: postgres.events.event_ts, type: timestamp }
  - { name: event_value, expr: postgres.events.event_value, type: number }
materialization:
  type: table
```

The model uses the following fields:

- `publish.target` names the destination integration, and `publish.target_schema`
  names the schema of the target table. `publish` also accepts the integration name
  alone, such as `publish: databricks`, and an optional `target_database`.
- `source.ref` and `joins[].ref` name sources from different integrations.
- `columns` lists every output column. Published models don't accept
  `include_all_columns: true`.
- `materialization.type` must be `table`, `incremental`, or `snapshot`. Published
  models reject `view`, `materialized_view`, `dynamic_table`, and `ephemeral`, because
  those don't move data between warehouses.

A model that sets `execution.engine` instead of `publish` and uses one of these
materializations takes the same publishing path, with the engine integration as the
destination. When a model sets both, `publish` wins.

## Optional: Copy sources with UNLOAD

By default, Dogsled streams each source through the host. With UNLOAD, the source
warehouse writes Parquet files to a shared staging location, and the destination
loads them, so rows don't pass through the host unless the source or destination is
DuckDB, which runs inside the Dogsled process. Dogsled uses UNLOAD for a source when
all of the following are true:

- The destination integration sets `cross_warehouse_staging.uri`.
- The source is a Snowflake, BigQuery, Databricks, or DuckDB table.
- The destination is Snowflake, BigQuery, Databricks, or DuckDB. PostgreSQL
  destinations always stream.

The staging location must be writable by each source warehouse and readable by the
destination warehouse. Across clouds, this is usually a shared object-store prefix,
such as `s3://...` or `gs://...`, with the matching storage integration or IAM grants
in each warehouse.

To turn on UNLOAD, add `cross_warehouse_staging` to the destination integration:

```yaml
# integrations/databricks.yml
spec_version: '1'
auth_env_vars:
  [DATABRICKS_HTTP_PATH, DATABRICKS_TOKEN, DATABRICKS_WORKSPACE_URL, XWH_SHARED_STAGING_URI]
type: integration
name: databricks
source_type: databricks
connection:
  workspace_url: ${{ env.DATABRICKS_WORKSPACE_URL }}
  http_path: ${{ env.DATABRICKS_HTTP_PATH }}
  catalog: main
  schema: raw
auth:
  type: pat
  token: ${{ env.DATABRICKS_TOKEN }}
cross_warehouse_staging:
  uri: ${{ env.XWH_SHARED_STAGING_URI }} # e.g. s3://company-xwh-stage/publish/
```

Each source writes under its own prefix in the staging location. The following table
shows the statement that each source runs. `URI` is that source's prefix, and
`SELECT_SQL` is the statement that reads the source's columns.

| Source     | UNLOAD statement                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------------- |
| Snowflake  | `COPY INTO 'URI' FROM (SELECT_SQL) FILE_FORMAT = (TYPE = PARQUET) HEADER = TRUE OVERWRITE = TRUE`                 |
| BigQuery   | `EXPORT DATA OPTIONS(uri = 'URI/*.parquet', format = 'PARQUET', overwrite = true) AS (SELECT_SQL)`. `gs://` only. |
| Databricks | `INSERT OVERWRITE DIRECTORY 'URI' USING PARQUET SELECT_SQL`                                                       |
| DuckDB     | `COPY (SELECT_SQL) TO 'URI/part-00000.parquet' (FORMAT PARQUET, OVERWRITE TRUE)`                                  |
| PostgreSQL | No UNLOAD. Dogsled always streams PostgreSQL sources.                                                             |

If UNLOAD fails for a source, Dogsled prints a warning and streams that source
instead. Dogsled doesn't delete the files that UNLOAD writes, so set a lifecycle rule
on the staging prefix.

## Preview the plan

To check the project and see the plan before you run a new model, run the model with
`--dry-run`:

```bash
dogsled model run customer_event_revenue --dry-run --secrets secrets.yml
```

The output is similar to the following:

```text
...
ℹ Dry run - execution plan:
-- customer_event_revenue
-- cross-warehouse publish evaluated at runtime

ℹ Plan: 0 statement(s) for 1 model(s).
```

A dry run loads the project and validates the model. It doesn't open source
connections, copy rows, count source rows, or estimate warehouse cost.

## Run the publish

To publish the model, run it without `--dry-run`:

```bash
dogsled model run customer_event_revenue --secrets secrets.yml
```

The output is similar to the following:

```text
...
✓ [databricks] Published customer_event_revenue (12345678 row(s)) in 14m32s; stage=8m12s publish=6m20s format=jsonl substrate=unload-or-stream
✓ Executed 1 model operation(s).
```

The summary line reports the following values:

- `stage`: the time spent copying sources into the destination.
- `publish`: the rest of the run, including the model's `SELECT` statement and the
  materialization.
- `format`: the format of streamed files, from `DOGSLED_XWH_STAGING_FORMAT`. UNLOAD
  always writes Parquet.
- `substrate`: `unload-or-stream` when the destination sets a staging URI, and
  `stream` otherwise. It doesn't say which sources used UNLOAD; a warning names each
  source that fell back to streaming.

After a successful publish, Dogsled records the model in
`.dogsled/model-spec/run-state.json` under `TARGET.MODEL`, where `TARGET` is the
destination integration and `MODEL` is the model name in lowercase. The entry includes
`lastRunAt`, `publishedSnapshotId`, and `publishedAt`. Incremental and snapshot models
read this entry to tell a first run from a later one, so keep the file between runs.
For how to keep state on CI runners and in containers, see
[Run in production](../../guides/run-in-production.md).

## Use an incremental or snapshot materialization

An incremental publish uses the same incremental SQL as a single-warehouse model, run
in the destination. Add `cursor_field` when the destination target's maximum cursor
value can limit what Dogsled reads from the driving source:

```yaml
materialization:
  type: incremental
  strategy: merge
  unique_key: event_id
  cursor_field: event_ts
  incremental_filter: "event_ts > (SELECT COALESCE(MAX(event_ts), TIMESTAMP '1970-01-01') FROM self)"
  on_schema_change: full_refresh
```

A snapshot keeps type 2 history in the destination table:

```yaml
materialization:
  type: snapshot
  unique_key: account_id
  tracked_columns: [account_name, segment]
```

### Schema drift

Before an incremental or snapshot publish writes to an existing target, Dogsled reads
the target's columns from the destination. If the model's columns no longer match, the
following happens:

- With `on_schema_change: fail`, the default, the run fails with exit code `3` before
  it copies any source, and Dogsled doesn't change the target or the run state.
- With `on_schema_change: full_refresh`, an incremental model drops the target and
  rebuilds it as on a first run.
- Snapshot models accept only `fail`, because rebuilding a snapshot discards its
  history.

A `table` materialization replaces the target on every run, so Dogsled doesn't check
its columns.

### Source pruning

For an incremental model with `cursor_field`, Dogsled reads the target's maximum value
of that column and adds `WHERE CURSOR_FIELD > WATERMARK` to the query that reads the
driving source, which is the model's `source.ref`. Dogsled reads the whole source in
the following cases:

- The first run, or a run with `--full-refresh`.
- Snapshot and table materializations.
- Joined sources.
- Sources that don't have the cursor column.
- API sources.

Use a cursor that only increases, such as `updated_at`, `event_ts`, or an increasing
ID. `cursor_field` only limits what Dogsled reads from the source. Keep
`incremental_filter` for the rows that the destination merges or appends.

## Control the copy

To rebuild the target as on a first run, add `--full-refresh` to `dogsled model run`.

The following environment variables change how Dogsled copies sources:

| Variable                            | Effect                                                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOGSLED_XWH_STAGING_FORMAT`        | `jsonl`, the default, or `parquet`: the format of streamed files. Any other value fails the run. UNLOAD always writes Parquet.                  |
| `DOGSLED_XWH_SOURCE_TIMEOUT_S`      | The number of seconds that Dogsled waits for each streamed source, including API sources, before the publish fails. No limit by default.        |
| `DOGSLED_ALLOW_PRIVATE_OAUTH_HOSTS` | `1` allows a Snowflake OAuth token endpoint on a private network address. Publishing rejects OAuth sources, so this applies to the destination. |

For every variable that Dogsled reads, see
[Environment variables](../environment-variables.md).

## Troubleshoot

The following table lists common problems and how to fix them:

| Symptom                                                                 | Cause                                                                                | Fix                                                                                                 |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Warning `UNLOAD failed for source ...; falling back to JSONL streaming` | The source couldn't write to the staging location, or the destination couldn't load. | Check the storage integration or IAM grants, the URI scheme, network policy, and the bucket region. |
| Snowflake `COPY INTO` error for an external URI                         | Snowflake can't write to the external location.                                      | Grant a Snowflake storage integration, or use a location that Snowflake can reach.                  |
| `BigQuery unload requires a gs:// cross_warehouse_staging URI`          | BigQuery exports only to Cloud Storage.                                              | Use a `gs://` staging URI for BigQuery sources.                                                     |
| Databricks `PERMISSION_DENIED` on `COPY INTO`                           | The destination can't read the staged Parquet files.                                 | Grant the service principal read access to the object-store prefix or volume.                       |
| `Model "..." sets publish: "..." with materialization "view"`           | The model uses a materialization that doesn't move data.                             | Use `table`, `incremental`, or `snapshot`.                                                          |
| `Model "..." sets publish: "..." but source "..." uses oauth auth`      | A source uses short-lived OAuth credentials.                                         | Use Snowflake `rsa_key` or `pat`, or Databricks `pat`.                                              |
| `published models cannot use include_all_columns: true`                 | The model doesn't list its columns.                                                  | List every output column in `columns`.                                                              |
| `publish: ... target requires auth.type: ...`                           | The destination uses an auth type that publishing doesn't support.                   | Use `file` for DuckDB, `password` for PostgreSQL, or `pat` for Databricks.                          |
| `No models target integration "..."`                                    | `--integration` names an integration that owns no models.                            | Pass the publish target, or leave out `--integration`.                                              |
| `Cross-warehouse target ... schema drifted from model "..."`            | The target's columns no longer match the model.                                      | Update the model, or set `on_schema_change: full_refresh` on an incremental model.                  |
| `Source ... exceeded DOGSLED_XWH_SOURCE_TIMEOUT_S (...)`                | A streamed source took longer than the timeout.                                      | Raise the timeout, set up UNLOAD, or read less from the source.                                     |
| `cross-warehouse models require a publisher`                            | A program called `runProject` without a publisher.                                   | Run the model with `dogsled model run`, or pass `crossWarehousePublisher` to `runProject`.          |

## What's next

- [Cross-warehouse publishing limitations](cross-warehouse-limitations.md): supported
  sources and targets, concurrency, and restarts.
- [Cross-warehouse data flow and residency](cross-warehouse-data-flow.md): where rows
  and credentials travel, and what Dogsled leaves behind.
- [Cross-warehouse example](../../../examples/cross-warehouse/): a Snowflake and
  Databricks project that you can run.
- [Run in production](../../guides/run-in-production.md): schedule runs and keep their
  state.
