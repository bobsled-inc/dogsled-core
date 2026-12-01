# Incremental cursors

This example loads events from a fictional HTTPS API twice. The second load uses the
saved cursor, so it fetches only the new events and adds no duplicate rows.

## What the example shows

- An incremental resource that uses the integer `id` field as its cursor and the
  `append` load strategy.
- The cursor value that Dogsled saves in `.extractor/state.json` after a load.
- A second load that sends the saved cursor to the API as the `since` parameter.

## Before you begin

- Clone the Dogsled Core repository. The test API script, `scripts/e2e/mock-api.mjs`,
  is in the repository.
- Install Node.js 24 or later, OpenSSL, and `curl`.
- Install Dogsled so that the `dogsled` command is on your `PATH`.

## Run the example

In a source checkout that you set up with `pnpm run setup`,
`pnpm e2e:incremental-cursors` runs the same steps automatically. To run them
yourself, follow these steps:

1. From the repository root, start the fictional HTTPS API in one terminal:

   ```bash
   node scripts/e2e/mock-api.mjs incremental-cursors
   ```

   The script prints five `export` commands. They set a loopback URL, a synthetic
   local token, the path to a temporary certificate, and
   `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS`, which lets the extractor connect to a
   loopback address. Keep the API running until you finish the example.

1. Open a second terminal at the repository root and run the five `export` commands.
   Then copy the example project and change to its folder:

   ```bash
   cp -R examples/incremental-cursors /tmp/dogsled-incremental-cursors
   cd /tmp/dogsled-incremental-cursors
   ```

1. Load the first 100 events and inspect the saved cursor:

   ```bash
   dogsled pipeline --integration shop_api --resource events --dest duckdb --db-path data.duckdb --log-format json
   cat .extractor/state.json
   ```

   The pipeline extracts 100 records. In the state file, the `shop_api/events` stream
   has a `cursor_value` of `"100"`.

1. Add 50 fictional events to the running API, repeat the same load, and count the
   rows:

   ```bash
   curl --cacert "$NODE_EXTRA_CA_CERTS" -X POST -H 'Authorization: Bearer showcase-local-key' "$SHOWCASE_API_URL/advance"
   dogsled pipeline --integration shop_api --resource events --dest duckdb --db-path data.duckdb --log-format json
   dogsled query 'SELECT count(*) AS n, count(DISTINCT id) AS unique_ids FROM events' --db-path data.duckdb
   ```

   The `curl` command returns `{"advanced":true}`. The second load sends `since=100`
   and extracts 50 records; it doesn't fetch the first 100 again. Both values in the
   query result are 150.

1. To stop the API, press Control+C in its terminal.

The API accepts only one `advance` request. To repeat the example, restart the API
and start again from a fresh copy of the project.

## What's next

- [Extract from an API](../../docs/guides/extract-from-an-api.md): configure
  incremental loads for your own resources.
- [Load data](../../docs/guides/load-data.md): compare the `append`, `merge`, and
  `full_refresh` load strategies.
- [Protocol reference](../../docs/reference/protocol.md): see how `STATE` messages
  carry the cursor.
