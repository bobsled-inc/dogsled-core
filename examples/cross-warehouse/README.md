# Cross-warehouse publish

This example defines models that read from Databricks and Snowflake and publish their
results to the `analytics` schema in Databricks, through each model's
`publish.target: databricks` setting.

## What the example shows

The example has three models, one for each materialization that a published model
supports:

- `customer_event_revenue`: a table that Dogsled rebuilds on each run.
- `customer_event_revenue_incremental`: an incremental model with the `merge`
  strategy. After the first successful run, `cursor_field: event_ts` limits the
  source rows that Dogsled reads.
- `customer_event_revenue_snapshot`: a snapshot that keeps the history of changes to
  the account details, as a type 2 slowly changing dimension (SCD2).

## Before you begin

- Get access to a Databricks workspace with a `main.raw.events` table and a Snowflake
  account with a `RAW.PUBLIC.ACCOUNTS` table that match the source definitions.
- Install the Databricks and Snowflake drivers in the project. For more information,
  see [Install a warehouse driver](../../docs/guides/load-data.md#install-a-warehouse-driver).

Validating the models and the dry run in the following steps don't connect to either
warehouse, so they work before you add credentials.

## Run the example

To check the models and preview a run, run the following commands:

```bash
cp secrets.example.yml secrets.yml
dogsled model validate --integration databricks
dogsled model run customer_event_revenue --integration databricks --secrets secrets.yml --dry-run
```

To run the models without `--dry-run`, fill in `secrets.yml` first, or export the
same variables in your shell and omit `--secrets`.

## Staging

The integration files set `cross_warehouse_staging.uri: ${{ env.XWH_SHARED_STAGING_URI }}`
so that each source warehouse can use a native `UNLOAD`. Set the variable to a shared
object-storage prefix that the source warehouse can write and the destination can
read. To use the streaming fallback instead, remove the `cross_warehouse_staging`
blocks from the integration files.

A native `UNLOAD` writes Parquet files to the staging URI. The streaming fallback
writes temporary files of limited size under `$TMPDIR/dogsled-xwh-MODEL-*`, where
`MODEL` is the model name. Then it loads the rows into staging tables in the
destination before the destination runs the model's `SELECT`.

## What's next

- [Publish a model across warehouses](../../docs/reference/advanced/cross-warehouse-cookbook.md):
  set up shared storage and the permissions that each warehouse needs.
- [Cross-warehouse publishing limitations](../../docs/reference/advanced/cross-warehouse-limitations.md):
  see what a published model supports.
- [Build models](../../docs/guides/build-models.md): run models across warehouses.
- [Mixed models](../mixed-models/): join an API source with tables in two
  warehouses.
