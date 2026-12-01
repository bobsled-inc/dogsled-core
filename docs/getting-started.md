# Get started

In this tutorial, you install Dogsled Core and load a CSV file into a local DuckDB
database. You then build a SQL model on the loaded table and add a second source from
a public API. The tutorial takes about 10 minutes. You don't need an account, an API
key, or a data warehouse.

To have a coding agent set up a project with your own data instead, use the
`dogsled-get-started` skill from the
[Dogsled Core plugin](../plugins/dogsled-core/README.md). For a guided lesson with a
coding agent, see [TV Night](guides/tv-night.md) or [Retail](guides/retail.md).

## Before you begin

Install [Node.js](https://nodejs.org/) 24 or later, which includes npm. To check your
version, run `node --version`.

The commands in this tutorial are for a POSIX shell, such as bash or zsh, on macOS or
Linux.

## Install Dogsled

To create a folder and install the `@bobsled-inc/dogsled` package in it, run the
following commands:

```bash
mkdir dogsled-quickstart
cd dogsled-quickstart
npm init -y > /dev/null
npm install @bobsled-inc/dogsled
npx dogsled --version
```

Dogsled installs in the folder's `node_modules` directory, so you run it with
`npx dogsled`. Installing Dogsled in each project keeps the Dogsled version and any
warehouse drivers with that project. Warehouse drivers are optional: you install them
later, only for the warehouses that you use. For more information, see
[Install a warehouse driver](guides/load-data.md#install-a-warehouse-driver).

Run `npx dogsled` in the `dogsled-quickstart` folder or in a folder inside it, as this
tutorial does. Elsewhere, npx resolves `dogsled` to an unrelated npm package with the same name. To
make npx use only a local installation, run `npx --no-install dogsled`.

To install Dogsled globally instead, run `npm install -g @bobsled-inc/dogsled`, and
then run `dogsled` without `npx`. If you install Dogsled globally, install warehouse
drivers globally too.

> [!NOTE]
> `npm install` can report moderate-severity advisories in an indirect dependency.
> [What `npm audit` shows](dependency-security.md#what-npm-audit-shows) lists the
> results of the latest audit and explains why Dogsled doesn't reach the affected code.

## Create a project

Create a project named `shop` and change to its folder:

```bash
npx dogsled init shop --duckdb
cd shop
```

The `init` command creates the following files and folders:

- `dogsled.yml`: project settings, such as pipelines, destinations, and AI model roles.
- `.dogsled/`: local settings and data.
- `integrations/` and `sources/`: empty folders for the files that you add next.
- `README.md` and `.gitignore`: a short project description and Git ignore rules.

The `--duckdb` flag sets the default destination in `.dogsled/config.yml` to a single
DuckDB file, `.dogsled/dogsled.duckdb`, instead of a [DuckLake](https://ducklake.select/)
catalog. `dogsled source-query` stores API-backed sources that use `mode: lazy` in that
destination. `dogsled load run` and `dogsled query` don't read the setting, so this
tutorial passes the file to them with `--db-path`.

## Add some data

Create a file named `data/orders.csv` that contains five sample orders:

```csv
order_id,customer,amount,ordered_at
1,ada,120.50,2026-01-03
2,grace,80.00,2026-01-04
3,ada,42.25,2026-01-09
4,linus,300.00,2026-02-01
5,grace,15.75,2026-02-11
```

## Describe the source

Dogsled reads data through an _integration_, which describes how to connect to a
system, and one or more _resources_, which describe what to read. The built-in `local`
source type reads files from a folder.

To describe the CSV file, follow these steps:

1. Create `integrations/local_files.yml`:

   ```yaml
   spec_version: '1'
   type: integration
   name: local_files
   source_type: local
   connection:
     base_directory: data
   auth:
     type: none
   ```

1. Create `resources/local_files/orders.yml`. The `replication.method` field says how
   to read the source, here the whole file on every run, and
   `extract.table.load_strategy` says how the loader writes the table, here by
   replacing it:

   ```yaml
   spec_version: '1'
   type: resource
   name: orders
   integration: local_files
   source:
     path: orders.csv
     format: csv
     options:
       header: true
   replication:
     method: full_refresh
   extract:
     table:
       primary_key: [order_id]
       load_strategy: full_refresh
   output:
     order_id: { type: integer }
     customer: { type: string }
     amount: { type: number }
     ordered_at: { type: timestamp }
   ```

1. Validate both files:

   ```bash
   npx dogsled extract validate local_files
   ```

## Extract and load

The `dogsled extract run` command reads a resource and writes records to standard
output. The `dogsled load run` command reads those records and writes them to a
destination.

1. To extract the orders and load them into DuckDB, pipe one command into the other:

   ```bash
   npx dogsled extract run --integration local_files orders --log-format pretty \
     | npx dogsled load run --dest duckdb --db-path .dogsled/dogsled.duckdb --target-schema raw
   ```

   The output is similar to the following:

   ```text
   ℹ Starting extraction: local_files/orders
   ...
   ℹ Extraction complete: 5 total records
   [loader] orders: strategy=full_refresh
   [loader] orders: loaded 5 rows stream=orders batchId=1 rowsAffected=5 loadMs=3
   {"_v":1,"type":"STATE","stream":"orders","value":{"record_count":5,"last_run_at":"2026-10-21T23:04:43.579Z"}}
   ```

   Extraction logs go to standard error. They're JSON Lines unless you pass
   `--log-format pretty`. The last line is a `STATE` message, which the loader passes
   to standard output so that a scheduler can store where the extraction stopped.
   For a description of every message type, see the
   [protocol reference](reference/protocol.md).

1. Query the new `raw.orders` table:

   ```bash
   npx dogsled query "SELECT order_id, customer, amount FROM raw.orders ORDER BY order_id" \
     --db-path .dogsled/dogsled.duckdb
   ```

   The output is similar to the following:

   ```text
   order_id	customer	amount
   1	ada	120.5
   2	grace	80
   3	ada	42.25
   4	linus	300
   5	grace	15.75
   ```

Dogsled adds two columns to every loaded table: `_time_extracted` and
`_dogsled_loaded_at`.

## Build a model

A _model_ is a YAML file that Dogsled compiles to SQL for your warehouse. Models read
from _sources_, which are tables that already exist in the warehouse. To build a
model, you tell Dogsled which database to run in, which table to read, and what to
compute.

To build a model of revenue per customer, follow these steps:

1. Create `integrations/warehouse.yml`. This integration points models at the DuckDB
   file and writes their output to an `analytics` schema. DuckDB needs no credentials,
   so the integration names the database file in `auth.path`:

   ```yaml
   spec_version: '1'
   type: integration
   name: warehouse
   source_type: duckdb
   connection:
     schema: analytics
   auth:
     type: file
     path: .dogsled/dogsled.duckdb
   ```

1. Create `sources/orders.yml`. Each kind of file has its own format version, so
   sources and models use `spec_version: '0.2'`, while integrations and resources use
   `'1'`:

   ```yaml
   spec_version: '0.2'
   type: source
   name: orders
   source_type: warehouse_table
   connection: warehouse
   table: raw.orders
   schema:
     columns:
       - { name: order_id, type: INTEGER }
       - { name: customer, type: VARCHAR }
       - { name: amount, type: DOUBLE }
       - { name: ordered_at, type: TIMESTAMP }
   ```

1. Create `models/customer_revenue.yml`. A model refers to a source as
   `CONNECTION.NAME`, the source's `connection` and `name`, so this model reads
   `warehouse.orders`:

   ```yaml
   spec_version: '0.2'
   type: model
   name: customer_revenue
   description: Order count and total amount per customer.
   grain: [customer]
   source:
     ref: warehouse.orders
   columns:
     - name: customer
       expr: customer
       primary_key: true
     - name: order_count
       expr: count(*)
     - name: total_amount
       expr: sum(amount)
   group_by: [customer]
   materialization:
     type: table
   ```

1. Validate the model:

   ```bash
   npx dogsled model validate --integration warehouse
   ```

   The output is similar to the following:

   ```text
   ✓ customer_revenue (3 columns)

   Validated 1 model(s): 1 passed
   ```

1. Review the SQL that Dogsled compiles the model to:

   ```bash
   npx dogsled model compile --integration warehouse
   ```

   The output is similar to the following:

   ```text
   -- Grain: customer
   -- Trust: bronze
   -- Refs: warehouse.orders
   CREATE OR REPLACE TABLE "analytics"."customer_revenue" AS (
   SELECT customer AS customer, COUNT(*) AS order_count, SUM(amount) AS total_amount FROM raw.orders GROUP BY customer
   );

   ✔ Compiled 1 model(s).
   ```

1. Run the model:

   ```bash
   npx dogsled model run --integration warehouse
   ```

   The output is similar to the following:

   ```text
   ℹ Ensuring schema exists: CREATE SCHEMA IF NOT EXISTS "analytics"
   ℹ Executing customer_revenue...
   ✓ customer_revenue: executed.
   ✓ Executed 1 model operation(s).
   ```

1. Query the model:

   ```bash
   npx dogsled query "SELECT * FROM analytics.customer_revenue ORDER BY total_amount DESC" \
     --db-path .dogsled/dogsled.duckdb
   ```

   The output is similar to the following:

   ```text
   customer	order_count	total_amount
   linus	1	300
   ada	2	162.75
   grace	2	95.75
   ```

## Add a public API

API sources use the same integration and resource files as local files. This example
reads users from [JSONPlaceholder](https://jsonplaceholder.typicode.com), a free test
API that serves fictional data and needs no authentication.

To add the API as a second source, follow these steps:

1. Create `integrations/jsonplaceholder.yml`. File integrations, such as
   `local_files`, use `connection`, and API integrations use `transport`, which holds
   the base URL and the authentication:

   ```yaml
   spec_version: '1'
   type: integration
   name: jsonplaceholder
   transport:
     type: http
     base_url: https://jsonplaceholder.typicode.com
     auth:
       type: none
   ```

1. Create `resources/jsonplaceholder/users.yml`. The `input` field lists the
   parameters that the resource accepts, which are none in this case. Each `path` is
   a JSONPath expression into one item of the response:

   ```yaml
   spec_version: '1'
   type: resource
   name: users
   description: Fictional users from the JSONPlaceholder test API.
   integration: jsonplaceholder
   input: {}
   api:
     endpoint: /users
     method: GET
   output:
     id: { type: integer, path: $.id }
     name: { type: string, path: $.name }
     email: { type: string, path: $.email }
     city: { type: string, path: $.address.city }
   extract:
     record_path: $
     table:
       primary_key: [id]
   ```

1. Validate the files, extract and load the users, and query the result:

   ```bash
   npx dogsled extract validate jsonplaceholder
   npx dogsled extract run --integration jsonplaceholder users --quiet \
     | npx dogsled load run --dest duckdb --db-path .dogsled/dogsled.duckdb --target-schema raw
   npx dogsled query "SELECT id, name, city FROM raw.users ORDER BY id LIMIT 3" \
     --db-path .dogsled/dogsled.duckdb
   ```

   The output is similar to the following:

   ```text
   [loader] users: loaded 10 rows stream=users batchId=1 rowsAffected=10 loadMs=6
   ...
   id	name	city
   1	Leanne Graham	Gwenborough
   2	Ervin Howell	Wisokyburgh
   3	Clementine Bauch	McKenziehaven
   ```

## Check the project

The `dogsled doctor` command checks that every project file parses, and it checks
`dogsled.yml`, models, Project Skills, and the Project guide. The
`dogsled extract validate` command, which you ran earlier, checks integration and
resource fields. To check the project, run `dogsled doctor`:

```bash
npx dogsled doctor
```

The output is similar to the following:

```text
OK platform.models.default_embedding_v1: amazon-bedrock/amazon.titan-embed-text-v2:0 resolved
OK mcp.unfiltered_in_production: fail-closed MCP default is in effect.
OK sdk.stale: No generated SDK headers found; skipping stale-SDK check.
OK project.files: 8 project files recognized
OK project.models.references: Model source references resolve
OK project.skills: No Project Skills configured
OK project.guide: No Project guide configured
```

The first line is about `default_embedding_v1`, an example AI model role that
`dogsled init` adds to `dogsled.yml`. `doctor` checks the role's configuration without
calling the provider.

## What you built

Your project now contains the following files:

```text
shop/
  dogsled.yml                       project settings
  .dogsled/dogsled.duckdb           the local warehouse
  data/orders.csv                   the CSV source data
  integrations/local_files.yml      file integration
  integrations/jsonplaceholder.yml  HTTP integration
  integrations/warehouse.yml        where models run
  resources/local_files/orders.yml
  resources/jsonplaceholder/users.yml
  sources/orders.yml                a warehouse table that models can read
  models/customer_revenue.yml       a SQL model
```

Dogsled itself is installed one level up, in `dogsled-quickstart`. Its `package.json`
records the Dogsled version range, and `package-lock.json` records the exact version
that npm installed.

## What's next

- [Concepts](concepts.md): learn how integrations, resources, sources, and models fit
  together.
- [Extract from an API](guides/extract-from-an-api.md): add authentication,
  pagination, and incremental loads.
- [Use library integrations](guides/use-library-integrations.md): start from one of 83
  ready-made integrations.
- [Build models](guides/build-models.md): add views, incremental models, seeds, and
  tests.
- [Run pipelines](guides/run-pipelines.md): declare extract and load steps in
  `dogsled.yml`.
