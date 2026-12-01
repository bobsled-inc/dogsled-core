# Self-hosted multi-warehouse shop

This example loads a fictional shop's CSV exports into DuckDB and PostgreSQL with one
extraction, builds models in both databases, and joins data across them. It runs on
your machine and needs no hosted service or cloud account.

## What the example shows

- Fictional data: eight customers, six products, and 16 orders with a total amount
  of 1,360.
- The built-in `local` file source loading into two named destinations in one run.
- Models that run in DuckDB and in PostgreSQL.
- A model, `mixed_order_report`, that joins PostgreSQL customers with DuckDB orders.
- Two metrics, two relationships, and a verified query that Dogsled validates as
  metadata.

## Before you begin

- Clone the Dogsled Core repository.
- Install Node.js 24 or later, and Docker with Docker Compose.
- Install Dogsled so that the `dogsled` command is on your `PATH`.

## Run the example

In a source checkout that you set up with `pnpm run setup`,
`pnpm e2e:multi-warehouse-ecom` runs the same steps automatically. It starts a
disposable PostgreSQL container on a random port, writes the matching local
configuration, and checks the exact counts and revenue in both databases. To run the
steps yourself, follow these steps:

1. From the repository root, copy the example to a disposable folder, start its
   PostgreSQL server, and configure the copied project:

   ```bash
   cp -R examples/multi-warehouse-ecom /tmp/dogsled-multi-warehouse-ecom
   cd /tmp/dogsled-multi-warehouse-ecom
   docker compose up -d --wait
   export SHOWCASE_PG_PORT=$(docker compose port postgres 5432 | sed 's/.*://')
   export SHOWCASE_PG_HOST=127.0.0.1 SHOWCASE_PG_USER=postgres SHOWCASE_PG_PASSWORD=unused-local-only
   node configure-postgres.mjs
   docker compose exec postgres psql -U postgres -d showcase -c 'CREATE SCHEMA IF NOT EXISTS ecommerce'
   ```

   PostgreSQL listens on a random loopback port, so it doesn't conflict with a local
   database. The `configure-postgres.mjs` script writes that port into the copied
   `integrations/local_pg.yml` and `destinations.json` files and changes nothing
   else.

1. Load the CSV exports into both databases with one extraction, build the models,
   and query the results:

   ```bash
   cat destinations.json
   dogsled pipeline --integration local_exports --resource customers products orders --destinations-json "$(cat destinations.json)" --log-format json
   dogsled model validate
   dogsled model run --json
   dogsled query 'SELECT count(*) AS n, SUM(amount) AS total FROM mixed_order_report' --db-path data.duckdb
   docker compose exec postgres psql -U postgres -d showcase -c 'SELECT count(*), SUM(amount) FROM ecommerce.postgres_order_summary'
   ```

   Each database has 8 customers, 6 products, and 16 orders. Both summary queries
   return 16 orders and a total of 1,360.

1. To remove the PostgreSQL server, run `docker compose down --volumes`.

The committed `destinations.json` file contains the following destinations. The
`port` value is a placeholder that `configure-postgres.mjs` replaces:

```json
[
  {
    "name": "local_db",
    "type": "duckdb",
    "db_path": "data.duckdb",
    "schema": "main"
  },
  {
    "name": "postgres",
    "type": "postgres",
    "host": "127.0.0.1",
    "port": 5432,
    "database": "showcase",
    "schema": "ecommerce",
    "username": "postgres",
    "password": "$SHOWCASE_PG_PASSWORD",
    "auth_env_vars": ["SHOWCASE_PG_PASSWORD"]
  }
]
```

The `secrets.example.yml` file lists only the environment variables that this local
example uses.

## Limitations

The `dogsled vq` command runs verified queries over API sources only. This example's
verified query, `vqs/shop_revenue.yml`, reads a warehouse model, so Dogsled validates
it as metadata, and the automated check runs its SQL with `dogsled query`. For
verified queries that `dogsled vq` runs with parameters, see the
[semantic metadata and verified queries example](../semantic-layer-vq/).

## What's next

- [Build models](../../docs/guides/build-models.md): run models across warehouses.
- [Semantic model](../../docs/guides/semantic-model.md): describe metrics,
  relationships, and verified queries.
- [One extraction, three destinations](../fan-out/): load one extraction into
  DuckDB, PostgreSQL, and JSON Lines files.
