# Cross-warehouse publishing limitations

This page lists what cross-warehouse publishing supports and the limits that matter
when you run it. It's for operators who publish models with `publish` or with
`execution.engine`.

For model basics, see [Build models](../../guides/build-models.md). To set up a
published model, see [Publish a model across warehouses](cross-warehouse-cookbook.md).
For where rows and credentials travel, see
[Cross-warehouse data flow and residency](cross-warehouse-data-flow.md).

## What publishing supports

Cross-warehouse publishing supports the following:

- Sources: `warehouse_table` sources from PostgreSQL, Snowflake, BigQuery, Databricks,
  and DuckDB integrations, in any combination.
- API sources: `api_resource` sources with `mode: live` or `mode: lazy`, joined with
  warehouse tables. For the rules, see
  [Mixed models with API sources](#mixed-models-with-api-sources).
- Destinations: DuckDB, PostgreSQL, Snowflake, BigQuery, and Databricks integrations.
- Materializations: `table`, `incremental`, and `snapshot`.
- A model `SELECT` statement that runs in the destination against temporary
  `_xwh_stage_*` tables.
- A copy method for each source: UNLOAD to Parquet when the destination sets
  `cross_warehouse_staging.uri` and both sides support it, and streaming otherwise.
- Schema drift checks for incremental and snapshot targets.
- Source pruning with `materialization.cursor_field` for incremental models.
- Cleanup of the host's temporary files, including on `SIGINT` and `SIGTERM`, and of
  the destination's temporary tables at the end of each publish.
- Redaction of warehouse integration values in warnings and errors.
- Conversion of driver values before a streamed load: decimal objects and integers
  beyond JavaScript's safe range become strings, `Date` values become ISO 8601
  strings, and binary values become Base64 strings.

With `execution.engine` set to a DuckDB integration, a `view` model can also join live
or lazy API sources with tables from other warehouses. Dogsled copies those tables into
the DuckDB file and recomputes the view on every run. This path doesn't publish to a
warehouse.

## Materializations

Published models reject the following materializations, because each one lives inside
one warehouse and doesn't move data:

- `view`
- `materialized_view`
- `dynamic_table`
- `ephemeral`

Use `table`, `incremental`, or `snapshot` instead. A snapshot accepts only
`on_schema_change: fail`.

## Model columns

A published model must list its output columns. Dogsled rejects
`include_all_columns: true` on a published model, because it needs a fixed schema for
the temporary tables and the target.

## Mixed models with API sources

A published model can join a live or lazy `api_resource` source with warehouse
tables. The following rules apply:

- Dogsled always streams API sources: there's no source warehouse to run UNLOAD. It
  fetches the source on every publish, so `live` and `lazy` behave the same here.
- The resource needs a `query` block. Without one, the publish fails.
- The extractor reads the API credentials from the process environment. The
  `--secrets` file doesn't apply to API sources.
- A `table`, `incremental`, `snapshot`, `materialized_view`, or `dynamic_table` model
  can't read from a `live` source, directly or through other models. Use a `view`, or
  use a `lazy` source to materialize a snapshot of the data.
- A published model's destination must not be the DuckDB file that caches live and
  lazy sources. Two connections to one DuckDB file corrupt it, so use a separate
  warehouse or DuckDB file.
- API sources are exempt from the OAuth rule in the next section.

## Authentication

When a model sets `publish`, Dogsled rejects warehouse sources that use `oauth` or
`oauth_m2m` auth. It reports the error when it validates the project, because an OAuth
token can expire during a long publish. For Snowflake sources, use `rsa_key` or `pat`;
for Databricks sources, use `pat`.

The destination integration also needs a supported auth type:

- DuckDB: `file`
- PostgreSQL: `password`
- Databricks: `pat`

## Publish targets

The following limits apply to the destination:

- `publish` accepts an integration of type `duckdb`, `postgres`, `snowflake`,
  `bigquery`, or `databricks`. MySQL isn't a model integration type, so it can't be a
  target.
- A model has one target. To publish the same model to several warehouses, declare one
  model for each target, or use an external orchestrator.
- `publish` names an integration directly and doesn't accept `${{ env.NAME }}`
  references. To publish to different targets in development and production, use
  separate model files or generate them with a template.
- A custom SQL runner that a library host passes to `runProject` can read a source if
  it implements `query()` or `streamQueryRows()`. A target must be one of the built-in
  warehouse types.

## UNLOAD and shared storage

Dogsled uses UNLOAD for a source only when all of the following are true:

- The destination integration sets `cross_warehouse_staging.uri`.
- The source is a Snowflake, BigQuery, Databricks, or DuckDB table.
- The destination is Snowflake, BigQuery, Databricks, or DuckDB.

PostgreSQL has no UNLOAD support in Dogsled, so PostgreSQL sources and PostgreSQL
destinations always stream. A model can still mix both methods: for example, a
PostgreSQL source streams while a Snowflake source uses UNLOAD, and the destination
joins both temporary tables.

The staging location must be writable by the source warehouse and readable by the
destination warehouse. BigQuery accepts only `gs://` locations, both for an export
and for a load. Dogsled doesn't configure cloud IAM, storage integrations, external
locations, or cross-cloud network policy.

If UNLOAD fails at runtime, Dogsled prints a warning and streams that source. The
publish can still succeed, but it's slower, and that source's rows pass through the
Dogsled host. Dogsled doesn't delete the files that UNLOAD writes.

## Concurrency

Dogsled doesn't lock a published model or its target. Two `dogsled model run`
invocations of the same published model can write to the same target at the same
time. Run each published model one at a time in CI, cron, and workflow schedulers.

## Cost controls

`--dry-run` shows the plan only. It doesn't count source rows, estimate egress, or
estimate destination compute, and publishing has no row cap of its own.

Use the cost controls of each warehouse and store, such as Databricks SQL warehouse
auto-stop, Snowflake warehouse limits, BigQuery reservations and quotas, and
object-store lifecycle rules for staging prefixes.

## Observability

When a publish succeeds, the CLI prints one summary line with the row count, the time
spent copying sources, the rest of the publish time, the streaming format, and the
copy method. Cross-warehouse publishing doesn't emit protocol `METRIC` messages. The
`substrate` value in the summary says only whether the destination sets a staging URI.
A warning names each source that fell back to streaming.

## Restarts

A failed publish doesn't resume. The next `dogsled model run` starts again from the
beginning: it gets a new publish ID, copies every source again, and runs the model
again. Dogsled records a published model in `.dogsled/model-spec/run-state.json` only
after the publish succeeds, so a failed run doesn't change the state that incremental
and snapshot models read. Resume options such as `--agent-resume` apply only to
agentic models, which don't support `publish`.

## Scale guidance

For large warehouse-to-warehouse publishes, use UNLOAD, so that the warehouses move
the rows and the destination runs the model. Streaming works, but every streamed row
passes through the Dogsled host, and the host holds the whole result of a PostgreSQL,
BigQuery, or DuckDB source in memory. For a very large PostgreSQL source, load it into
the destination with an extract and load pipeline first, and then use a model that
runs in one warehouse. For more information, see
[Run pipelines](../../guides/run-pipelines.md).
