# One extraction, three destinations

This example extracts customers from a fictional HTTPS API once and loads the same
records into DuckDB, PostgreSQL, and local JSON Lines files.

## What the example shows

- Named destinations declared as JSON in `destinations.json`: a DuckDB file, a
  PostgreSQL schema, and a local JSON Lines archive.
- One extraction that feeds every destination. Adding destinations doesn't repeat
  the API requests.
- A PostgreSQL password read from an environment variable, declared in the
  destination's `auth_env_vars`.

## Before you begin

- Clone the Dogsled Core repository. The test API script, `scripts/e2e/mock-api.mjs`,
  is in the repository.
- Install Node.js 24 or later, OpenSSL, and Docker with Docker Compose.
- Install Dogsled so that the `dogsled` command is on your `PATH`.

## Run the example

In a source checkout that you set up with `pnpm run setup`, `pnpm e2e:fan-out` runs
the same steps automatically. To run them yourself, follow these steps:

1. From the repository root, start the fictional HTTPS API in one terminal:

   ```bash
   node scripts/e2e/mock-api.mjs fan-out
   ```

   The script prints five `export` commands. They set a loopback URL, a synthetic
   local token, the path to a temporary certificate, and
   `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS`, which lets the extractor connect to a
   loopback address. Keep the API running until you finish the example.

1. Open a second terminal at the repository root and run the five `export` commands.
   Then copy the example project and change to its folder:

   ```bash
   cp -R examples/fan-out /tmp/dogsled-fan-out
   cd /tmp/dogsled-fan-out
   ```

1. Start a disposable PostgreSQL server on a random loopback port, and configure the
   copied project to use it:

   ```bash
   docker compose up -d --wait
   export SHOWCASE_PG_PORT=$(docker compose port postgres 5432 | sed 's/.*://')
   export SHOWCASE_PG_PASSWORD=unused-local-only
   node configure-postgres.mjs
   docker compose exec postgres psql -U postgres -d showcase -c 'CREATE SCHEMA IF NOT EXISTS fanout'
   cat destinations.json
   ```

   The `configure-postgres.mjs` script writes the PostgreSQL port into
   `destinations.json` and changes nothing else. The password is synthetic: the
   disposable server listens only on the loopback interface and doesn't check
   passwords.

1. Run one extraction that loads into all three destinations, and then count the rows
   in DuckDB and PostgreSQL:

   ```bash
   dogsled pipeline --integration shop_api --resource customers --destinations-json "$(cat destinations.json)" --output-dir archive --log-format json
   dogsled query 'SELECT count(*) AS n FROM customers' --db-path data.duckdb
   docker compose exec postgres psql -U postgres -d showcase -c 'SELECT count(*), count(_dogsled_loaded_at) FROM fanout.customers'
   ```

   The pipeline reports zero failed streams. Each destination has 200 rows,
   including the JSON Lines files in `archive/`, and all 200 PostgreSQL rows have a
   `_dogsled_loaded_at` value. The API serves two pages in total.

1. To stop the API, press Control+C in its terminal. Then remove the PostgreSQL
   server:

   ```bash
   docker compose down --volumes
   ```

## Limitations

Named destinations don't support DuckLake. To load into DuckLake, use
`dogsled load run --dest ducklake`, as the
[golden-path quickstart](../golden-path-quickstart/) does.

## What's next

- [Load data](../../docs/guides/load-data.md): load into PostgreSQL, Snowflake,
  BigQuery, and other destinations.
- [Run pipelines](../../docs/guides/run-pipelines.md): declare destinations and
  pipelines in `dogsled.yml`.
