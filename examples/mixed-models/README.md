# Mixed models

A mixed model joins sources that live in different engines. This example defines one
mixed model that joins an API source with tables in two warehouses, and shows two ways
to run it: materialized in a warehouse, or recomputed in a local DuckDB file.

## What the example shows

The model `signup_account_events` (D) reads three sources:

- `signups` (A): an `api_resource` source in `lazy` mode, which serves cached rows
  for up to an hour before it fetches again. It's defined in `sources/signups.yml`.
- `accounts` (B): a table in Snowflake, the first warehouse (W1). It's defined in
  `sources/accounts.yml`.
- `events` (C): a table in BigQuery, the second warehouse (W2). It's defined in
  `sources/events.yml`.

A mixed model names the engine that runs the join in `execution.engine`, as an
integration handle. Dogsled copies every input into that engine before the join.

## Before you begin

- Get access to a Snowflake account with a `RAW.PUBLIC.ACCOUNTS` table and a
  BigQuery project with a `raw.events` table that match the source definitions.
- Install the Snowflake and BigQuery drivers in the project. For more information,
  see [Install a warehouse driver](../../docs/guides/load-data.md#install-a-warehouse-driver).
- Replace the API source. The `integration: example_api` and `resource: signups`
  values in `sources/signups.yml` are placeholders, not an entry in the integration
  library. Point them at an API integration and resource in your project. The
  source's `connection: lake` value is the DuckDB cache where the fetched rows land.

## Run the materialized model

By default, the example materializes the model as a table in BigQuery:

```yaml
execution:
  engine: bigquery # a warehouse handle
  staging: ephemeral
materialization:
  type: table
```

Dogsled stages the inputs from other engines into BigQuery: it fetches `signups` from
the API and loads it, moves `accounts` from Snowflake through object storage to
BigQuery, and reads `events` where it is. Then it materializes D as a table in
BigQuery. The model setting `publish: bigquery` is an equivalent alias for
`execution.engine: bigquery`.

To fill in your credentials and run the model, run the following commands:

```bash
cp secrets.example.yml secrets.yml   # fill in
dogsled model run --secrets secrets.yml --integration bigquery
```

To move the Snowflake rows with a native `UNLOAD` to Parquet, set
`XWH_SHARED_STAGING_URI` to an object-storage location that Snowflake can write and
BigQuery can read. To stream the rows through the machine that runs Dogsled instead,
remove the setting.

## Run the live model

To recompute the model on every run, point the engine at the local DuckDB integration
and make the model a view:

```yaml
execution:
  engine: lake # the duckdb integration
materialization:
  type: view
```

Every run copies A, B, and C into `./data/lake.duckdb` and builds D as a view. A
`live` source fetches fresh rows from the API on every run, and a `lazy` source uses
its cache while the cache is fresh. Dogsled doesn't publish the model to a
warehouse.

To run the model and query the view, run the following commands:

```bash
dogsled model run --secrets secrets.yml      # auto-selects the lake engine
dogsled query "SELECT * FROM sources.signup_account_events LIMIT 5" --db-path ./data/lake.duckdb
```

Without `--integration`, Dogsled skips the integrations that no model targets, so the
run uses the `lake` engine. The view is in the `sources` schema, the schema of the
`lake` integration.

> [!NOTE]
> A source can't be staged in two engines at once. If both a warehouse-engine model
> and the live model read the same source, keep one engine per source, or split the
> work into staging models for each engine.

## Freshness

D can't be fresher than B and C are in their own warehouses. A live model is live for
A, and as of the last warehouse refresh for B and C.

## What's next

- [Build models](../../docs/guides/build-models.md): run models across warehouses.
- [Cross-warehouse publishing limitations](../../docs/reference/advanced/cross-warehouse-limitations.md):
  see the rules for API sources in mixed models.
- [Cross-warehouse publish](../cross-warehouse/): publish models that read from
  Databricks and Snowflake.
