# PostgreSQL pipeline and models

This example loads two resources from a fictional HTTPS API into PostgreSQL, builds
two models on the loaded tables, and runs their expectations.

## What the example shows

- A `dogsled pipeline` load into a PostgreSQL schema, with the password read from an
  environment variable.
- The `_dogsled_loaded_at` column that Dogsled adds to every loaded table.
- A PostgreSQL integration for models, a table model with expectations, and a view
  model.
- A runner module, `runner.mjs`, that executes the expectations through Dogsled's
  public connection API.

## Before you begin

- Clone the Dogsled Core repository. The test API script, `scripts/e2e/mock-api.mjs`,
  is in the repository.
- Install Node.js 24 or later, OpenSSL, and Docker with Docker Compose.
- Install Dogsled so that the `dogsled` command is on your `PATH`.

All records in this example are synthetic.

## Run the example

In a source checkout that you set up with `pnpm run setup`,
`pnpm e2e:postgres-pipeline` runs the same steps automatically. To run them yourself,
follow these steps:

1. From the repository root, start the fictional HTTPS API in one terminal:

   ```bash
   node scripts/e2e/mock-api.mjs postgres-pipeline
   ```

   The script prints five `export` commands. They set a loopback URL, a synthetic
   local token, the path to a temporary certificate, and
   `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS`, which lets the extractor connect to a
   loopback address. Keep the API running until you finish the example.

1. Open a second terminal at the repository root and run the five `export` commands.
   Then copy the example project and change to its folder:

   ```bash
   cp -R examples/postgres-pipeline /tmp/dogsled-postgres-pipeline
   cd /tmp/dogsled-postgres-pipeline
   ```

1. Start a disposable PostgreSQL server, and configure the copied project to use it:

   ```bash
   docker compose up -d --wait
   export SHOWCASE_PG_PORT=$(docker compose port postgres 5432 | sed 's/.*://')
   export SHOWCASE_PG_PASSWORD=unused-local-only
   node configure-postgres.mjs
   docker compose exec postgres psql -U postgres -d showcase -c 'CREATE SCHEMA IF NOT EXISTS pipeline'
   ```

   The `configure-postgres.mjs` script writes the server's random loopback port into
   `integrations/local_pg.yml`.

1. Load the API resources with the same flags as the automated check, and then count
   the loaded rows:

   ```bash
   dogsled pipeline --integration shop_api --dest postgres --postgres-host 127.0.0.1 --postgres-port "$SHOWCASE_PG_PORT" --postgres-database showcase --postgres-user postgres --postgres-schema pipeline --postgres-password '$SHOWCASE_PG_PASSWORD' --log-format json
   docker compose exec postgres psql -U postgres -d showcase -c 'SELECT count(*) FROM pipeline.staff; SELECT count(*) FROM pipeline.departments'
   ```

   The single quotes pass `$SHOWCASE_PG_PASSWORD` to Dogsled unexpanded, and Dogsled
   reads the value from the environment. The `staff` table has 200 rows and the
   `departments` table has 10. Both tables have a `_dogsled_loaded_at` column.

1. Install Dogsled and the PostgreSQL driver in the project, and then validate and run
   the models and their expectations:

   ```bash
   npm install @bobsled-inc/dogsled pg
   dogsled model validate --integration local_pg
   dogsled model run --integration local_pg --json
   dogsled model expect run --integration local_pg --runner ./runner.mjs --json
   docker compose exec postgres psql -U postgres -d showcase -c 'SELECT count(*), sum(headcount) FROM pipeline.department_headcount; SELECT count(*) FROM pipeline.salary_band'
   ```

   The local installation lets `runner.mjs` import Dogsled's public connection API.
   To test a build that isn't published, install your packed CLI tarball instead of
   the package name. The `department_headcount` table has 10 rows with a total
   headcount of 200, the `salary_band` view has 200 rows, and the expectations pass.

1. To stop the API, press Control+C in its terminal. Then remove the PostgreSQL
   server:

   ```bash
   docker compose down --volumes
   ```

## What's next

- [Load data](../../docs/guides/load-data.md): load into PostgreSQL and other
  destinations.
- [Build models](../../docs/guides/build-models.md): connect models to a warehouse and
  add expectations.
