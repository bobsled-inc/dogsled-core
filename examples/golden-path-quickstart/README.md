# Golden-path quickstart

This example loads three CSV files into a local DuckLake catalog, runs a SQL model on
the loaded data, and checks the result. It needs no account or API key.

## What the example shows

- A default project from `dogsled init`, which loads into a
  [DuckLake](https://ducklake.select/) catalog.
- The built-in `local` source, which reads three fictional CSV files of 25 rows
  each: customers, products, and orders.
- A load into the `bronze` schema of the DuckLake catalog.
- A SQL model that runs through a short script, `lake-models.mjs`. Model
  integrations have no DuckLake type, so the script registers a DuckDB runner that
  attaches the catalog.

## Before you begin

- Install Node.js 24 or later.
- Install Dogsled in a new, empty folder with `npm install @bobsled-inc/dogsled`.
  The `lake-models.mjs` script imports Dogsled's public modules, so it needs Dogsled
  installed in the project folder or a parent folder.

The commands in this README use `dogsled`. If you installed Dogsled only in a
project folder, run them as `npx dogsled`.

## Run the example

In a source checkout, `pnpm e2e:golden-path-quickstart` runs the same steps in a
temporary folder. To run them yourself, follow these steps:

1. In the folder where you installed Dogsled, create a project and change to its
   folder:

   ```bash
   dogsled init my-project
   cd my-project
   ```

1. Copy the following files and folders from this example into the project:
   `data/`, `integrations/`, `resources/`, `sources/`, `models/`, `extractor.yml`,
   `model-spec.yml`, and `lake-models.mjs`.

1. Validate the file integration, and then extract each CSV file and load it into
   the `bronze` schema:

   ```bash
   dogsled extract validate local_files
   for resource in customers products orders; do
     dogsled extract run --integration local_files "$resource" \
       | dogsled load run --dest ducklake \
           --ducklake-catalog-url ducklake:.dogsled/lake/catalog.ducklake \
           --target-schema bronze
   done
   ```

   Each extraction reads 25 records. A DuckLake load needs the explicit catalog URL.
   DuckLake downloads its open-source DuckDB extension the first time that you use
   it.

1. Validate the model, and then run it with the script:

   ```bash
   dogsled model validate --integration local_lake
   node lake-models.mjs
   ```

   The script prints `{"ok":true}` after the `order_summary` model runs.

1. Count the rows in the model's table, and then check the project:

   ```bash
   dogsled query "LOAD ducklake; ATTACH 'ducklake:.dogsled/lake/catalog.ducklake' AS lake; SELECT count(*) FROM lake.bronze.order_summary" --db-path query.duckdb
   dogsled doctor --json
   ```

   The `order_summary` table has 25 rows. The automated check also confirms that
   `bronze.orders` has 25 rows, that their `amount` values total 3,250, and that
   every row has a `_dogsled_loaded_at` value.

## API source in the automated check

The automated check also serves 100 fictional posts from a test API on the loopback
interface. It extracts and loads the posts into the same DuckLake catalog and
queries them with `dogsled source-query`. The test API stands in for the public
JSONPlaceholder API, so CI doesn't depend on a third-party service. For the complete
API integration, resource, and source configuration, see `showcase.mjs`.

## What's next

- [Get started](../../docs/getting-started.md): build the same kind of project step
  by step with a DuckDB file.
- [Load data](../../docs/guides/load-data.md): load into DuckLake, DuckDB, and
  warehouses.
- [Build models](../../docs/guides/build-models.md): add views, incremental models,
  seeds, and tests.
