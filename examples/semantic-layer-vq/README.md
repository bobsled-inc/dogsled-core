# Semantic metadata and verified queries

This example adds two metrics and a relationship to the fictional shop from the
[models example](../models-full/), and runs two parameterized verified queries over a
fictional HTTPS API.

## What the example shows

- Metric and relationship definitions that `dogsled model validate` checks against
  the shop's models. Dogsled validates metric definitions; it doesn't compute them.
- Verified queries that read API sources and take typed parameters. The `dogsled vq`
  command runs them.
- Parameter validation that rejects a bad value before the query runs.

The metadata checks and the verified queries are separate parts of the example.

## Before you begin

- Clone the Dogsled Core repository. The test API script, `scripts/e2e/mock-api.mjs`,
  is in the repository.
- Install Node.js 24 or later and OpenSSL.
- Install Dogsled so that the `dogsled` command is on your `PATH`.
- Complete the [models example](../models-full/). The first step adds definitions to
  that project.

## Run the example

In a source checkout that you set up with `pnpm run setup`,
`pnpm e2e:semantic-layer-vq` runs the same steps automatically. It prepares the shop
from the models example, copies the definitions, and checks that the project has two
metrics and one relationship with valid references. To run the steps yourself, follow
these steps:

1. Copy this example's `metrics/` and `relationships/` folders into your models
   example project, and then validate the project:

   ```bash
   dogsled model validate --integration local_duckdb
   ```

1. From the repository root, start the fictional HTTPS API in another terminal:

   ```bash
   node scripts/e2e/mock-api.mjs semantic-layer-vq
   ```

   The API serves the four CSV seed files from the models example. The script prints
   five `export` commands. They set a loopback URL, a synthetic local token, the path
   to a temporary certificate, and `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS`, which
   lets the extractor connect to a loopback address. Run these commands in the
   terminal where you run the queries.

1. In the query terminal, at the repository root, copy the API project and run the
   two verified queries:

   ```bash
   cp -R examples/semantic-layer-vq/api-query /tmp/dogsled-semantic-queries
   cd /tmp/dogsled-semantic-queries
   dogsled vq revenue_by_customer --param start_date=2025-01-01 --param end_date=2025-12-31
   dogsled vq top_products --param category=electronics
   ```

   The first query returns 50 customer rows with a total revenue of 50,500. The second
   returns four electronics products. The project's `sources/`, `resources/`,
   `integrations/`, and `vqs/` folders define everything that the queries read. In
   the SQL of a verified query, `{name}` is a parameter placeholder; Dogsled
   validates and escapes each value before it runs the query.

1. Pass an invalid date to see parameter validation:

   ```bash
   dogsled vq revenue_by_customer --param start_date=not-a-date --param end_date=2025-12-31
   ```

   The command exits with code 2 and reports that `start_date` must be a
   `YYYY-MM-DD` date. It doesn't run the query.

1. To stop the API, press Control+C in its terminal.

## Limitations

The `dogsled vq` command runs verified queries over API sources. It doesn't run
verified queries against warehouse models, and it has no `list` or `validate`
subcommands. The automated check also loads the verified queries with the public
loader and checks them against the public schema, and it serves rows from the seeded
DuckDB database through the same local API.

## What's next

- [Semantic model](../../docs/guides/semantic-model.md): describe metrics,
  relationships, and verified queries for your own models.
- [Query data](../../docs/guides/query-data.md): query APIs as tables and run verified
  queries.
- [Self-hosted multi-warehouse shop](../multi-warehouse-ecom/): validate a verified
  query that reads warehouse models.
