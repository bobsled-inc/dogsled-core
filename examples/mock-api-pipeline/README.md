# Mock API pipeline

This example extracts three resources from a fictional HTTPS API that runs on your
machine and loads them into DuckDB with one `dogsled pipeline` command.

## What the example shows

- Bearer-token authentication, with the token and host read from environment
  variables.
- Cursor pagination across five pages of orders.
- Batch output as JSON Lines files.
- Loading every resource of an integration, or only the resources that you select.

## Before you begin

- Clone the Dogsled Core repository. The test API script, `scripts/e2e/mock-api.mjs`,
  is in the repository.
- Install Node.js 24 or later and OpenSSL.
- Install Dogsled so that the `dogsled` command is on your `PATH`.

## Run the example

In a source checkout that you set up with `pnpm run setup`,
`pnpm e2e:mock-api-pipeline` runs the same steps automatically. To run them yourself,
follow these steps:

1. From the repository root, start the fictional HTTPS API in one terminal:

   ```bash
   node scripts/e2e/mock-api.mjs mock-api-pipeline
   ```

   The script prints five `export` commands. They set a loopback URL, a synthetic
   local token, the path to a temporary certificate, and
   `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS`, which lets the extractor connect to a
   loopback address. Keep the API running until you finish the example.

1. Open a second terminal at the repository root and run the five `export` commands.
   Then copy the example project and change to its folder:

   ```bash
   cp -R examples/mock-api-pipeline /tmp/dogsled-mock-api-pipeline
   cd /tmp/dogsled-mock-api-pipeline
   ```

1. Validate the integration, check its first resource, load all three resources, and
   count the orders:

   ```bash
   dogsled extract validate shop_api
   dogsled extract health-check shop_api --resource products
   dogsled pipeline --integration shop_api --dest duckdb --db-path data.duckdb --batch --batch-format jsonl --batch-size 100 --log-format json
   dogsled query 'SELECT count(*) AS n FROM orders' --db-path data.duckdb
   ```

   The pipeline extracts 550 records: 20 products, 500 orders, and 30 customers. It
   requests five pages of orders and writes JSON Lines batch files. The
   `PIPELINE_SUMMARY` log line on standard error reports 3 for `total_streams`, 550
   for `total_records_extracted`, and 0 for `failed`. The query returns 500.

1. Load only the `products` resource into a separate database:

   ```bash
   dogsled pipeline --integration shop_api --resource products --dest duckdb --db-path selected.duckdb --log-format json
   ```

   The summary reports one stream with 20 products.

1. To stop the API, press Control+C in its terminal.

## What's next

- [Extract from an API](../../docs/guides/extract-from-an-api.md): add authentication,
  pagination, and incremental loads to your own resources.
- [Load data](../../docs/guides/load-data.md): choose a destination and a load
  strategy.
- [Incremental cursors](../incremental-cursors/): load only new records on each run.
