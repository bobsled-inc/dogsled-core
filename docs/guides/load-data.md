# Load data

`dogsled load run` reads Dogsled protocol messages from standard input and writes
each stream to a table, or to files. This page shows how to load into the common
destinations, how the load strategies work, and how to check a destination before
you load.

The examples use the `shop` project from [Get started](../getting-started.md).
Save one extraction to a file so that you can load it several times:

```bash
dogsled extract run --integration local_files orders --quiet > orders.jsonl
```

## Destinations

| `--dest`                | Writes to                                                        | Driver to install                             |
| ----------------------- | ---------------------------------------------------------------- | --------------------------------------------- |
| `local` (default)       | Files in `--output-dir`, as `jsonl`, `csv`, `parquet` or `arrow` | None                                          |
| `duckdb`, `ducklake`    | A local DuckDB file, or a DuckLake catalog                       | None                                          |
| `sqlite`                | A local SQLite file                                              | `better-sqlite3`                              |
| `postgres`, `pgvector`  | PostgreSQL                                                       | None: `pg` is installed with Dogsled          |
| `snowflake`             | Snowflake                                                        | `snowflake-sdk`                               |
| `bigquery`              | BigQuery                                                         | `@google-cloud/bigquery`                      |
| `mysql`                 | MySQL or MariaDB                                                 | `mysql2`                                      |
| `mssql`                 | SQL Server                                                       | `tedious`                                     |
| `databricks`            | Databricks SQL                                                   | `@databricks/sql`                             |
| `clickhouse`            | ClickHouse                                                       | `@clickhouse/client`                          |
| `gcs`, `s3`             | Files in a bucket                                                | None: both clients are installed with Dogsled |
| `elasticsearch`         | Elasticsearch                                                    | None                                          |
| `chroma`, `turbopuffer` | Vector stores                                                    | `chromadb`, `@turbopuffer/turbopuffer`        |

The [connector reference](../reference/connectors.md#destinations) lists every
destination's flags.

### Install a warehouse driver

Warehouse drivers are optional. Install the ones you need in the same project as
Dogsled, for example the Snowflake driver:

```bash
npm install 'snowflake-sdk@>=3.4.0'
```

PostgreSQL needs no extra step: Dogsled installs `pg`, and if your project already
has `pg` 8.4 or a later 8.x release, Dogsled uses that copy.

Dogsled checks the installed driver version before it connects and stops with a
clear error if the driver is missing or too old. The minimum versions are listed in
[Installed dependency security](../dependency-security.md#driver-security-minimums).

For Databricks, install a 2.x driver: `npm install '@databricks/sql@>=2.0.0 <3'`.
`npm audit` then shows high-severity rows for the driver. Dogsled's adapters do not
reach that code, and the fix npm suggests, `@databricks/sql` 1.5.0, does not work with
Dogsled. Do not run `npm audit fix --force`. See
[What `npm audit` shows](../dependency-security.md#what-npm-audit-shows).

## DuckDB and DuckLake

```bash
dogsled load run --dest duckdb --db-path warehouse.duckdb --target-schema raw < orders.jsonl
```

```text
[loader] orders: strategy=full_refresh
[loader] orders: loaded 5 rows stream=orders batchId=1 rowsAffected=5 loadMs=3
```

[DuckLake](https://ducklake.select/) keeps table metadata in a catalog and the data
in Parquet files. Loading needs the catalog URL. To query, attach the catalog in
DuckDB:

```bash
dogsled load run --dest ducklake --ducklake-catalog-url ducklake:lake.ducklake \
  --target-schema raw < orders.jsonl
dogsled query "LOAD ducklake; ATTACH 'ducklake:lake.ducklake' AS lake; SELECT count(*) AS orders FROM lake.raw.orders" \
  --db-path query.duckdb
```

```text
[loader] orders: loaded 5 rows
...
orders
5
```

DuckDB downloads its DuckLake extension the first time you use it.

## PostgreSQL

Pass connection details as flags. Pass secrets as an environment variable
reference in single quotes, `'$PG_PASSWORD'`, so that Dogsled reads the value
itself and the password never appears in your shell history or the process list:

```bash
export PG_PASSWORD=<password>
dogsled load check --dest postgres --postgres-host db.example.com --postgres-port 5432 \
  --postgres-database analytics --postgres-schema raw --postgres-user loader \
  --postgres-password '$PG_PASSWORD'
dogsled load run --dest postgres --postgres-host db.example.com --postgres-port 5432 \
  --postgres-database analytics --postgres-schema raw --postgres-user loader \
  --postgres-password '$PG_PASSWORD' < orders.jsonl
```

```text
✓ Postgres: connected to db.example.com:5432/analytics
[loader] orders: strategy=full_refresh
[loader] orders: loaded 5 rows
```

Add `--postgres-ssl` for TLS. `load check` connects and creates the schema if it
is missing, so run it before the first load.

## Snowflake

Snowflake supports password, key-pair, OAuth token, token command and workload
identity authentication. With a key pair:

```bash
dogsled load run --dest snowflake \
  --sf-account <account> --sf-username <user> --sf-role <role> \
  --sf-private-key-path ./snowflake_key.p8 \
  --sf-warehouse <warehouse> --sf-database <database> --target-schema <schema> \
  < orders.jsonl
```

```text
[loader] orders: strategy=full_refresh
...
{"_v":1,"type":"STATE","stream":"orders","value":{"record_count":5,
```

Dogsled stages the rows and loads them with `COPY INTO`. The Snowflake driver logs
its own connection messages to standard error.

## BigQuery

BigQuery uses a service-account key file with `--key-filename`, or Application
Default Credentials when you leave it out:

```bash
dogsled load run --dest bigquery --project-id <project> --dataset-id <dataset> \
  --location US < orders.jsonl
dogsled query "SELECT customer, SUM(amount) AS total FROM orders GROUP BY customer ORDER BY total DESC" \
  --dest bigquery --project-id <project> --dataset-id <dataset> --location US
```

```text
[loader] orders: strategy=full_refresh
...
customer	total
linus	300
ada	162.75
grace	95.75
```

## Load strategies

Each stream has a load strategy. The extractor sets it in the stream's `SCHEMA`
message, from the resource's `extract.table.load_strategy`, or from its incremental
settings and primary key. A file Resource with `replication.method: incremental_append`
uses `append`:

| Strategy       | What it does                                                                             |
| -------------- | ---------------------------------------------------------------------------------------- |
| `append`       | Inserts every record.                                                                    |
| `merge`        | Updates rows whose primary key already exists and inserts the rest. Needs a primary key. |
| `full_refresh` | Replaces the table with this run's records.                                              |

Override it for one run with `--load-strategy`, or for one stream with
`--stream-load-strategy orders:append`.

New columns in the source are added to the table. `--schema-behavior` (or
`--stream-schema-behavior`) changes that: `evolve` (the default) adds columns,
`strict` fails when the schema changed, and `freeze` keeps the table as it is.
Every loaded table also gets `_time_extracted` and `_dogsled_loaded_at` columns.

Other useful flags: `--table-prefix` (for example `stripe__`), `--stream-table
stream:table` to rename one table, and `--dry-run` to print the strategy for each
stream without writing.

## Staged loads

A load writes as it goes, so a run that fails partway leaves files and rows behind,
and a full refresh that fails leaves a half-empty table. With `--staged-dir`, a load
writes only to staging, and nothing reaches a reader until you publish it:

```bash
dogsled load run --staged-dir /tmp/orders-staged --dest postgres ... < orders.jsonl
dogsled load publish --staged-dir /tmp/orders-staged --dest postgres ...
```

- Files wait in the private folder and upload at publish, to the same keys and with
  the same bytes as a load without staging.
- Appended and fully refreshed rows wait in a staging table per stream and run, named
  `_dogsled_stg_<date>_<hash>_<table>`, beside the target. Publish moves each table's
  rows into the target in one transaction, so a full refresh switches at once and its
  readers see the old rows until then. Running publish again changes nothing.
- `merge` streams and file copies load as they always have.
- `dogsled load discard` drops the staging instead.

`publish` and `discard` take the destination flags of the run. Staged loads support
`local`, `gcs`, `s3`, `postgres`, `bigquery`, `snowflake`, `databricks` and
`clickhouse`, and refuse other destinations. A staged load
stops, with nothing published, before its files would leave less than 8 GB of free
disk (`--staged-disk-reserve`), or once publishing could not finish before
`--staged-deadline`. A role that may not create tables loads straight into the target,
with a warning. A later staged load into the same schema drops staging tables more
than three days old.

Each warehouse publishes its own way:

- **BigQuery.** The staging table takes the stream's columns but no partitions, so a
  staging load never meets the limit of 4,000 changed partitions per job, and it
  expires after three days. Publish runs one transaction that truncates the target for
  a full refresh, inserts the staged rows and empties staging. A backfill that spans
  more than 3,999 days is inserted in date slices inside that transaction. A
  transaction that a concurrent update cancelled is tried again after a minute.
- **Snowflake.** The staging table is `TRANSIENT`. Each table publishes on a connection
  of its own, in one transaction. A full refresh uses `INSERT OVERWRITE`, which keeps
  the target's grants and table type. When the target's schema changed, a full refresh
  replaces the target at publish with `CREATE OR REPLACE ... COPY GRANTS`, not when the
  run starts. A staged load refuses `--reconcile-schema`, which changes the target
  before publish.
- **Databricks.** The staging table is made `LIKE` the target. A full refresh
  publishes with one `INSERT OVERWRITE`. An append stamps its rows with one publish
  time and inserts with `INSERT INTO ... REPLACE WHERE` that time, so a retry replaces
  the rows an earlier try inserted. REPLACE slices are deleted in the same commit. On a
  table wider than Delta's 32 indexed columns, that check reads `_dogsled_loaded_at`
  from every file.
- **ClickHouse.** The staging table is made `AS` the target. An append moves each
  staged partition into the target with `MOVE PARTITION`; a full refresh swaps the
  tables with `EXCHANGE TABLES` on Atomic and Shared databases, and elsewhere replaces
  each partition. Moved rows keep the staging load time in `_dogsled_loaded_at`. These
  moves fire no materialized view, so a target that feeds one, or a replicated target,
  loads directly with a warning.

Applications that run whole pipelines can stage them with the `staged` option of
`runProjectPipeline`, which returns a handle to publish or discard. The extractor's
state, a PostgreSQL `change_tracking` slot included, then moves only when publish
saves it. Short-lived tokens can expire before publish: pass `env` to `publish` or
`discard` with renewed credentials, and Dogsled plans each loader's environment from
it as it planned the run's.

## Check loaded data

`dogsled load assert` runs SQL checks against a DuckDB or BigQuery destination and
exits with code 1 if any check fails.

Create `checks.yml`:

```yaml
checks:
  - name: all orders loaded
    sql: SELECT count(*) AS n FROM raw.orders
    expect:
      n: { equals: 5 }
  - name: no negative amounts
    sql: SELECT min(amount) AS lowest FROM raw.orders
    expect:
      lowest: { min: 0 }
```

```bash
dogsled load assert --checks checks.yml --db-path warehouse.duckdb
```

```text
ok all orders loaded
ok no negative amounts
```

Each expectation takes `equals`, `min` or `max`.

## Extract and load in one command

`dogsled pipeline` runs `extract run` and `load run` together and saves the
incremental state when the extraction succeeds. It takes the same destination
flags, and ends with a JSON summary of the run:

```bash
dogsled pipeline --integration local_files --resource orders --log-format pretty \
  --dest duckdb --db-path pipeline.duckdb --target-schema raw
```

```text
orders: 5 records, 0 API calls
...
{"_v":1,"type":"PIPELINE_SUMMARY","integration":"local_files","elapsed_seconds":
```

To describe destinations once and reuse them, and to load one extraction into
several destinations, use `dogsled.yml`: see [Run pipelines](run-pipelines.md).
