# Seeds, models, expectations, and lineage

This example loads fictional seed data into DuckDB, builds six models with different
materializations, runs their expectations, and traces column lineage. It needs no
account or credentials.

## What the example shows

- Four CSV seeds: 50 customers, 100 orders, 20 products, and five categories.
- Models that depend on other models, built in dependency order.
- Three materializations: `order_summary` and `top_customers` are views,
  `product_stats` and `customer_lifetime` are tables, and `daily_revenue` is an
  incremental model with the `merge` strategy.
- A model that reads from a second database: `cross_engine_report` stages the
  `benchmarks` table from `auxiliary.duckdb` into the engine that runs the model.
- Expectations that a runner module executes, and column lineage from a model column
  back to its source column.

## Before you begin

- Install Node.js 24 or later.
- Copy this folder to a new folder, and install Dogsled there with
  `npm install @bobsled-inc/dogsled`. The `runner.mjs` module imports Dogsled's
  public connection API, so it needs a local installation.

The commands in this README use `dogsled`. If you installed Dogsled only in the
project folder, run them as `npx dogsled`.

## Run the example

In a source checkout, `pnpm e2e:models-full` runs the same steps and an incremental
rerun in a temporary folder. To run the main steps yourself, follow these steps in
the copied folder:

1. Load the four seeds into the `main` schema of `data.duckdb`:

   ```bash
   dogsled model seed load --dialect duckdb --schema main --runner ./runner.mjs --json
   ```

1. Create the `main.benchmarks` table in `auxiliary.duckdb`, with customer IDs 1 to
   50 and a target of 1,000 for each:

   ```bash
   dogsled query "CREATE OR REPLACE TABLE benchmarks AS SELECT i AS customer_id, 1000 AS target FROM range(1,51) AS t(i)" --db-path auxiliary.duckdb
   ```

   The `cross_engine_report` model reads this table. The `prepare` function in
   `showcase.mjs` creates the same table with the public connection API.

1. Validate the models, and then run all six in dependency order:

   ```bash
   dogsled model validate --integration local_duckdb
   dogsled model run --integration local_duckdb --json
   ```

   After the run, `order_summary` has 100 rows, `product_stats` has five, and
   `cross_engine_report` has 50.

1. Run the expectations:

   ```bash
   dogsled model expect run --integration local_duckdb --runner ./runner.mjs --json
   ```

   All four expectations pass with no violations. The `runner.mjs` module adapts
   Dogsled's public connection API and opens and closes a local DuckDB runner for
   each statement. The `dogsled model test` command only generates test SQL;
   `dogsled model expect run` with a runner executes the checks.

1. Print the column lineage:

   ```bash
   dogsled model lineage --integration local_duckdb --json
   ```

   The `total_spent` column of `customer_lifetime` traces back to the `amount` column
   of `orders`.

## What the automated check adds

After these steps, the automated check adds 10 orders to the `orders` table and runs
only `daily_revenue` again. The incremental merge adds the new dates, so the table has
110 rows, one for each of 110 dates, and a total revenue of 50,600.

The automated check uses DuckDB. On BigQuery, the same fresh project also builds in
one run: Dogsled checks a model that reads a relation built earlier in the run with a
dry run immediately before the model executes. Source-schema checks still run first.

## What's next

- [Build models](../../docs/guides/build-models.md): write models, seeds, and
  expectations for your own data.
- [Semantic metadata and verified queries](../semantic-layer-vq/): add metrics and
  relationships on top of these models.
- [Data tests and contracts](../../docs/reference/advanced/data-tests-and-contracts.md):
  choose between model tests, expectations, and other data checks.
