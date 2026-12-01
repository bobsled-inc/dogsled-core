# Extract from databases

Dogsled reads tables from PostgreSQL, MySQL, Redshift, ClickHouse, Snowflake, BigQuery,
Apache Iceberg, and Delta Lake, and it loads them into any destination that
`dogsled load run` supports. This guide shows how to describe a database and a table,
choose a replication method, and connect to each kind of database.

A database resource has up to three blocks: `extract` says where to read and how to
replicate, `schema` declares the columns, and an optional `load` block holds destination
overrides.

## Before you begin

Install Dogsled. The commands in this guide are written as `dogsled`. If you installed
Dogsled in a project folder, as [Get started](../getting-started.md) does, run them as
`npx dogsled`.

PostgreSQL and Redshift use the `pg` driver, which Dogsled installs, and Snowflake
extraction uses the Snowflake SQL API, so these databases need no extra step. MySQL,
ClickHouse, and BigQuery need a driver that you install in the same project as Dogsled,
or globally if you installed Dogsled globally:

| Database   | Driver package           | Minimum version |
| ---------- | ------------------------ | --------------- |
| MySQL      | `mysql2`                 | 3.22.0          |
| ClickHouse | `@clickhouse/client`     | 1.0.0           |
| BigQuery   | `@google-cloud/bigquery` | 8.1.1           |

For example, to install the MySQL driver, run the following command:

```bash
npm install 'mysql2@>=3.22.0'
```

For more information about driver versions, see
[Driver security minimums](../dependency-security.md#driver-security-minimums).

Iceberg and Delta Lake use the DuckDB engine that Dogsled includes. The first time that
you read one of these tables, DuckDB downloads the extensions that it needs, so that run
needs network access.

## Read a PostgreSQL table

The examples in this section read the following `app.customers` table:

```sql
CREATE TABLE app.customers (id int PRIMARY KEY, name text, plan text, updated_at timestamptz);
```

To extract the table, follow these steps:

1. Create `integrations/app_db.yml`. A database integration names the environment
   variables that hold the host and the credentials:

   ```yaml
   spec_version: '1'
   auth_env_vars: [APP_DB_HOST, APP_DB_PASSWORD, APP_DB_USER]
   type: integration
   name: app_db
   source_type: postgres
   connection:
     host_env: APP_DB_HOST
     port: 5432
     database: shop
   auth:
     type: password
     username_env: APP_DB_USER
     password_env: APP_DB_PASSWORD
   ```

1. Create `resources/app_db/customers.yml`:

   ```yaml
   spec_version: '1'
   type: resource
   name: customers
   extract:
     integration: app_db
     source:
       schema: app
       table: customers
     replication:
       method: incremental_merge
       cursor_field: updated_at
   schema:
     primary_key: [id]
     columns:
       id: { type: integer }
       name: { type: string }
       plan: { type: string }
       updated_at: { type: timestamp }
   ```

1. Set the environment variables, validate the files, extract and load the table, and
   query the result:

   ```bash
   export APP_DB_HOST=db.example.com APP_DB_USER=reader APP_DB_PASSWORD=PASSWORD
   dogsled extract validate app_db
   dogsled extract run --integration app_db customers --advance-state --quiet \
     | dogsled load run --dest duckdb --db-path app.duckdb
   dogsled query "SELECT id, name, plan FROM customers ORDER BY id" --db-path app.duckdb
   ```

   Replace `PASSWORD` with the password of the `reader` user.

   The output is similar to the following:

   ```text
   [loader] customers: strategy=merge
   [loader] customers: loaded 3 rows
   ...
   id	name	plan
   1	Ada Labs	pro
   2	Grace Corp	free
   3	Linus Ltd	pro
   ```

Dogsled refuses to connect to a private or loopback address unless you allow it. This
protects shared environments from configuration that points at internal hosts. To read
from a database on your own computer or private network, set
`DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1`.

To run your own `SELECT` instead of reading a whole table, replace `source.table` with
`source.sql`. `source.table` is always a plain name. To qualify it, set `source.schema`
for PostgreSQL and Redshift, `source.database` and `source.schema` for Snowflake,
`source.dataset` for BigQuery, and `source.database` for MySQL and ClickHouse. A value
that you leave out comes from the integration's connection.

## Replication methods

Set `replication.method` to one of the following values:

| `replication.method` | What each run reads                                  | Needs                                |
| -------------------- | ---------------------------------------------------- | ------------------------------------ |
| `full_refresh`       | The whole table                                      | Nothing                              |
| `incremental_append` | Rows with a cursor value greater than the last run's | `cursor_field`                       |
| `incremental_merge`  | The same rows as `incremental_append`                | `cursor_field`, `schema.primary_key` |
| `change_tracking`    | Changes from the database's change feed              | `replication.change_tracking`        |

The loader merges incremental rows on the primary key when the resource has one, and
appends them when it doesn't. As with APIs, `--advance-state` saves the cursor after a
successful extraction.

The following databases support `change_tracking`, each with its own settings under
`replication.change_tracking`:

- Snowflake: the `CHANGES` clause, with `information: default` or
  `information: append_only`.
- BigQuery: change history, with `type: appends` or `type: changes`.
- PostgreSQL: logical replication, with `slot_name` and `publication_name`.
- Delta Lake: the change data feed, with `type: cdf`.

Redshift, MySQL, ClickHouse, and Iceberg don't support change tracking.

A Snowflake or BigQuery change-tracking resource reads the changes since the last saved
run, so its first run needs `--full-refresh`. That run reads the whole table. With
`--advance-state`, it also saves the time that the next run starts from.

By default, the loader replaces the table on each run of a change-tracking resource that
has no `cursor_field`, so the table holds only that run's changes. To keep earlier rows,
set a load strategy in the resource's `load` block. `append` keeps every change as a
row, and `merge`, which needs `schema.primary_key`, keeps one row for each key:

```yaml
load:
  defaults:
    load_strategy: merge
```

## Snowflake

Create `integrations/sf_source.yml`:

```yaml
spec_version: '1'
auth_env_vars:
  [
    SNOWFLAKE_ACCOUNT,
    SNOWFLAKE_DATABASE,
    SNOWFLAKE_PRIVATE_KEY_PATH,
    SNOWFLAKE_ROLE,
    SNOWFLAKE_USER,
    SNOWFLAKE_WAREHOUSE,
  ]
type: integration
name: sf_source
source_type: snowflake
connection:
  account_identifier: ${{ env.SNOWFLAKE_ACCOUNT }}
  user: ${{ env.SNOWFLAKE_USER }}
  role: ${{ env.SNOWFLAKE_ROLE }}
  warehouse: ${{ env.SNOWFLAKE_WAREHOUSE }}
  database: ${{ env.SNOWFLAKE_DATABASE }}
auth:
  type: rsa_key
  private_key_path: ${{ env.SNOWFLAKE_PRIVATE_KEY_PATH }}
```

Snowflake stores unquoted names in uppercase, and Dogsled matches column names exactly,
so write the names as Snowflake stores them. Create `resources/sf_source/orders.yml`:

```yaml
spec_version: '1'
type: resource
name: orders
extract:
  integration: sf_source
  source:
    schema: PUBLIC
    table: ORDERS
  replication:
    method: full_refresh
schema:
  primary_key: [ORDER_ID]
  columns:
    ORDER_ID: { type: integer }
    CUSTOMER: { type: string }
    AMOUNT: { type: number }
```

To validate the files and load the table into DuckDB, run the following commands:

```bash
dogsled extract validate sf_source
dogsled extract run --integration sf_source orders --quiet \
  | dogsled load run --dest duckdb --db-path sf.duckdb
```

The output is similar to the following:

```text
[loader] orders: strategy=full_refresh
[loader] orders: loaded 5 rows
```

A column that isn't in the table comes through as empty. If every value in a column is
empty, check the case of the column's name.

`auth.type` can also be `pat` (programmatic access token), `oauth`, or
`workload_identity`. `connection.warehouses` names several warehouses that a pipeline
can choose between.

## BigQuery

Create `integrations/bq_source.yml`:

```yaml
spec_version: '1'
type: integration
name: bq_source
source_type: bigquery
connection:
  project_ids: [my-project]
  billing_project_id: my-project
  default_location: US
auth:
  type: adc
```

`auth.type` can be `adc` (Application Default Credentials), `service_account` with
`credentials`, `wif`, or `access_token`. BigQuery resources use `source.dataset` instead
of `source.schema`.

## MySQL, Redshift, and ClickHouse

These databases use the same integration shape as PostgreSQL: `connection.host_env`,
`port`, and `database`, and `auth` of type `password` with `username_env` and
`password_env`.

PostgreSQL, Redshift, MySQL, and ClickHouse integrations take an optional top-level
`ssl` block, next to `connection` and `auth`, with a `mode` and an optional
`ca_cert_env`. Each database accepts the following modes:

- PostgreSQL and Redshift: `disable`, `allow`, `prefer`, `require`, `verify-ca`, or
  `verify-full`.
- MySQL: `disable`, `require`, `verify-ca`, or `verify-identity`.
- ClickHouse: `disable` or `require`.

## Iceberg and Delta Lake

An `iceberg` integration reads from a REST catalog
(`connection: { mode: rest_catalog, catalog_url }`) or directly from storage
(`{ mode: direct, warehouse_path }`). It can take an `auth` block of type `oauth2` or
`token` for the catalog. A `delta` integration reads from `connection.storage_url`.

Both take a `storage` block with Amazon S3 or Google Cloud Storage credentials of type
`aws_credentials`, `aws_iam`, `gcp_hmac`, or `gcp_service_account`. Delta Lake requires
the block, and Iceberg accepts it.

## Connect models to the warehouse

SQL models also connect to the warehouse through an integration, but for some databases,
model integrations use different fields. For example, a PostgreSQL or ClickHouse model
integration takes `auth.user`, and an extraction integration takes `auth.username_env`.
For these databases, keep one integration file for extraction and another for models.
For more information, see [Build models](build-models.md#connect-to-the-warehouse).

## What's next

- [Load data](load-data.md): load the tables into PostgreSQL, Snowflake, BigQuery, or
  another destination.
- [Build models](build-models.md): build SQL models on the loaded tables.
- [Run in production](run-in-production.md): schedule incremental extractions and keep
  their state.
