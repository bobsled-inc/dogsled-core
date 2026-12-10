# Load data

`dogsled load run` reads Dogsled protocol messages from standard input and writes each
stream to a table or to files. This guide shows how to load into common destinations,
how load strategies work, and how to check the data before and after you load it.

## Before you begin

- Complete [Get started](../getting-started.md). The examples use its `shop` project.
- To load the same records several times, save one extraction to a file:

  ```bash
  dogsled extract run --integration local_files orders --quiet > orders.jsonl
  ```

## Destinations

The `--dest` flag chooses the destination. The following table lists each value, what
it writes to, and the driver that it needs:

| `--dest`                | Writes to                                                         | Driver to install                      |
| ----------------------- | ----------------------------------------------------------------- | -------------------------------------- |
| `local` (default)       | Files in `--output-dir`, as `jsonl`, `csv`, `parquet`, or `arrow` | None                                   |
| `duckdb`, `ducklake`    | A local DuckDB file, or a DuckLake catalog                        | None                                   |
| `sqlite`                | A local SQLite file                                               | `better-sqlite3`                       |
| `postgres`, `pgvector`  | PostgreSQL                                                        | None: Dogsled installs `pg`            |
| `snowflake`             | Snowflake                                                         | `snowflake-sdk`                        |
| `bigquery`              | BigQuery                                                          | `@google-cloud/bigquery`               |
| `mysql`                 | MySQL                                                             | `mysql2`                               |
| `mssql`\*               | SQL Server                                                        | `tedious`                              |
| `databricks`            | Databricks SQL                                                    | `@databricks/sql`                      |
| `clickhouse`            | ClickHouse                                                        | `@clickhouse/client`                   |
| `gcs`, `s3`             | Files in a bucket                                                 | None: Dogsled installs both clients    |
| `elasticsearch`         | Elasticsearch                                                     | None                                   |
| `chroma`, `turbopuffer` | Vector stores                                                     | `chromadb`, `@turbopuffer/turbopuffer` |

\* `load run` can't load into SQL Server. For more information, see
[Destinations](../reference/connectors.md#destinations) in Connectors.

For every destination's flags, see
[`dogsled load run`](../reference/cli.md#dogsled-load-run) in the CLI reference. For the
driver versions that Dogsled supports, see
[Drivers](../reference/compatibility.md#drivers) in Compatibility and support.

### Install a warehouse driver

Dogsled doesn't install most warehouse drivers. Install the driver for your destination
in the same project as Dogsled, or globally if you installed Dogsled globally. For
example, to install the Snowflake driver, run the following command:

```bash
npm install 'snowflake-sdk@>=3.4.0'
```

PostgreSQL needs no extra step: Dogsled installs `pg`, and if your project already has
`pg` 8.4 or a later 8.x release, Dogsled uses that copy.

For the drivers that have a security minimum, Dogsled checks the installed version
before it connects. It stops with an error if the driver is missing or older than the
minimum. For the minimum versions, see
[Driver security minimums](../dependency-security.md#driver-security-minimums).

For Databricks, install a 2.x driver:

```bash
npm install '@databricks/sql@>=2.0.0 <3'
```

`npm audit` then reports high-severity rows for the driver and its dependencies.
Dogsled's adapters don't reach the affected code. Don't run `npm audit fix --force`: it
installs `@databricks/sql` 1.5.0, which doesn't work with Dogsled. For more
information, see [What `npm audit` shows](../dependency-security.md#what-npm-audit-shows).

## Load into DuckDB or DuckLake

To load the saved extraction into a DuckDB file, run the following command:

```bash
dogsled load run --dest duckdb --db-path warehouse.duckdb --target-schema raw < orders.jsonl
```

The output is similar to the following:

```text
[loader] orders: strategy=full_refresh
[loader] orders: loaded 5 rows stream=orders batchId=1 rowsAffected=5 loadMs=4
{"_v":1,"type":"STATE","stream":"orders","value":{"record_count":5,"last_run_at":"2026-11-30T17:32:53.572Z"}}
```

[DuckLake](https://ducklake.select/) keeps table metadata in a catalog and the data in
Parquet files. To load into DuckLake, pass the catalog URL. To query the result, attach
the catalog in DuckDB. The following commands do both:

```bash
dogsled load run --dest ducklake --ducklake-catalog-url ducklake:lake.ducklake \
  --target-schema raw < orders.jsonl
dogsled query "LOAD ducklake; ATTACH 'ducklake:lake.ducklake' AS lake; SELECT count(*) AS orders FROM lake.raw.orders" \
  --db-path query.duckdb
```

The output is similar to the following:

```text
...
[loader] orders: loaded 5 rows stream=orders batchId=1 rowsAffected=5 loadMs=20
...
orders
5
```

DuckDB downloads its DuckLake extension the first time that you use it. Without
`--ducklake-data-path`, DuckLake writes the Parquet files to a folder next to the
catalog, here `lake.ducklake.files`.

## Load into PostgreSQL

Pass the connection details as flags. For a secret, pass the name of an environment
variable in single quotes, such as `'$PG_PASSWORD'`. Dogsled reads the value itself, so
the password doesn't appear in your shell history or in the process list.

To check the connection and load the extraction, follow these steps:

1. Read the password into an environment variable without showing it on the screen:

   ```bash
   read -rs PG_PASSWORD
   export PG_PASSWORD
   ```

1. Check the connection. `load check` connects and creates the schema only if it's missing, so a role that can't create schemas works when the schema exists:

   ```bash
   dogsled load check --dest postgres --postgres-host db.example.com --postgres-port 5432 \
     --postgres-database analytics --postgres-schema raw --postgres-user loader \
     --postgres-password '$PG_PASSWORD'
   ```

   The output is similar to the following:

   ```text
   ✓ Postgres: connected to db.example.com:5432/analytics
   ```

1. Load the extraction:

   ```bash
   dogsled load run --dest postgres --postgres-host db.example.com --postgres-port 5432 \
     --postgres-database analytics --postgres-schema raw --postgres-user loader \
     --postgres-password '$PG_PASSWORD' < orders.jsonl
   ```

   The output is similar to the following:

   ```text
   [loader] orders: strategy=full_refresh
   [loader] orders: loaded 5 rows
   ...
   ```

To connect with TLS, add `--postgres-ssl` to both commands.

### Load vector columns into PostgreSQL

A vector column needs the pgvector extension. A run with vector columns in its plan creates the
extension at the start when the database has none and the role may create it. Without a plan, the
loader does the same when it first makes or changes a table that has a vector column. If the role
may not create it, the run stops and says what an administrator has to run in that database, and
whether the server offers the extension; a run with a plan stops before it makes any table.

Some hosted services install the extension in a schema of its own, such as `extensions`, that the
role's search path doesn't include. The loader reads that schema from `pg_catalog.pg_extension` and
writes the type with it, for example `"extensions".vector(1536)`, in every statement that creates,
adds, rebuilds or casts a vector column, and in staging tables. The role needs `USAGE` on that
schema. A table that already has a vector column of the same length isn't taken for a type change,
whichever way the catalog spells its schema.

A load with the `merge` strategy inserts rows with new keys and updates a row with an existing
key only when the new row's `_time_extracted` isn't older than the table row's: an equal time
updates the row, a table row without a time is updated, and a new row without a time updates only a
table row that has none. Of several rows with one key in one load, the one with the latest time
loads.

## Load into Snowflake

Snowflake accepts password, key-pair, OAuth token, token command, and workload identity
authentication. To load with a key pair, run the following command:

```bash
dogsled load run --dest snowflake \
  --sf-account ACCOUNT --sf-username USERNAME --sf-role ROLE \
  --sf-private-key-path ./snowflake_key.p8 \
  --sf-warehouse WAREHOUSE --sf-database DATABASE --target-schema SCHEMA \
  < orders.jsonl
```

Replace the following:

- `ACCOUNT`: your Snowflake account identifier.
- `USERNAME`: the Snowflake user that loads the data.
- `ROLE`: a role that can create and write tables in the schema.
- `WAREHOUSE`: the warehouse that runs the load.
- `DATABASE` and `SCHEMA`: where Dogsled creates the tables.

The output is similar to the following:

```text
[loader] orders: strategy=full_refresh
...
{"_v":1,"type":"STATE","stream":"orders","value":{"record_count":5,"last_run_at":"2026-11-30T17:32:53.572Z"}}
```

Dogsled uploads the rows to a Snowflake stage and loads them with `COPY INTO`. The
Snowflake driver writes its own connection messages to standard error.

## Load into BigQuery

BigQuery uses the service account key file that you pass with `--key-filename`. Without
that flag, it uses Application Default Credentials. To load the extraction and query the
result, run the following commands:

```bash
dogsled load run --dest bigquery --project-id PROJECT_ID --dataset-id DATASET_ID \
  --location US < orders.jsonl
dogsled query "SELECT customer, SUM(amount) AS total FROM orders GROUP BY customer ORDER BY total DESC" \
  --dest bigquery --project-id PROJECT_ID --dataset-id DATASET_ID --location US
```

Replace the following:

- `PROJECT_ID`: your Google Cloud project ID.
- `DATASET_ID`: the BigQuery dataset for the tables.

The output is similar to the following:

```text
[loader] orders: strategy=full_refresh
...
customer	total
linus	300
ada	162.75
grace	95.75
```

## Load strategies

Each stream has a load strategy. The following table describes the strategies:

| Strategy       | What it does                                                                             |
| -------------- | ---------------------------------------------------------------------------------------- |
| `append`       | Inserts every record.                                                                    |
| `merge`        | Updates rows whose primary key already exists and inserts the rest. Needs a primary key. |
| `full_refresh` | Replaces the table with this run's records.                                              |

The extractor sets each stream's strategy in its `SCHEMA` message. It uses the first of
the following rules that applies to the resource:

1. `extract.table.load_strategy`, if the resource sets it.
1. `full_refresh`, when you run the extraction with `--full-refresh`.
1. `append`, for a file resource with `replication.method: incremental_append`.
1. For a resource with `extract.incremental`, `merge` if it has a primary key, and
   `append` if it doesn't.
1. `full_refresh` in every other case.

To override the strategy for one run, pass `--load-strategy` to `load run`. To override
it for one stream, pass `--stream-load-strategy`, such as `orders:append`. It wins over
both `--load-strategy` and the `SCHEMA` message.

When the source has new columns, the loader adds them to the table. To change that,
pass `--schema-behavior`, or `--stream-schema-behavior` for one stream, with one of the
following values:

- `evolve` (default): adds new columns and widens compatible column types.
- `strict`: fails when a column is added, removed, or changes type.
- `freeze`: leaves the table's columns as they are.

Every loaded table also gets the `_time_extracted` and `_dogsled_loaded_at` columns.

The following flags also change how the loader writes tables:

- `--table-prefix` adds a prefix to every table name, for example `stripe__`.
- `--stream-table` sets the table name for one stream, such as `orders:shop_orders`.
  The name replaces the prefix and the stream name.
- `--dry-run` prints each stream's strategy, keys, and cursor without loading anything.

For example, to preview how the loader handles the saved extraction, run the following
command:

```bash
dogsled load run --dest duckdb --db-path warehouse.duckdb --dry-run < orders.jsonl
```

The output is similar to the following:

```text
Stream               Strategy        Keys                 Cursor          Partition          Cluster
orders               full_refresh    ["order_id"]         —               _time_extracted    ["order_id"]
```

## Staged loads

Use staged loads to defer file uploads and warehouse append or full-refresh
writes until you publish them. Give each load a new or empty private directory
with `--staged-dir`.

```bash
dogsled load run --staged-dir /tmp/orders-staged --dest postgres ... < orders.jsonl
dogsled load publish --staged-dir /tmp/orders-staged --dest postgres ...
```

- Files wait in the private folder and upload at publish, to the same keys and with
  the same bytes as a load without staging.
- Appended and fully refreshed rows wait in a staging table per stream and run, named
  `_dogsled_stg_<date>_<hash>_<table>`, beside the target. Publication guarantees
  depend on the destination. PostgreSQL moves a table's rows in one transaction.
  Readers see the previous table contents until the transaction commits. A
  PostgreSQL staging table is `UNLOGGED`, which a crash empties without dropping it, so
  publish refuses a staging table that holds another number of rows than the run
  staged, and a table that holds extra rows from a rerun of one attempt. It holds only
  the columns the loader writes, so a target column with a default, an identity or a
  generation expression loads as it does without staging.
- `merge` streams and file copies write directly. Keep each stream's load strategy fixed for the attempt.
- `dogsled load discard` drops the staging instead, and removes the manifest, so a
  later `publish` finds nothing to publish. It marks the manifest incomplete first, so a
  discard that stops part way blocks a later `publish` too. If the pipeline
  reports a failed discard, wait for the load process to exit. Retry `load discard`
  with the destination's reported `--staged-dir` and the same destination options.
  Each destination has its own staging directory inside the pipeline's recovery directory.

`publish` and `discard` take the destination flags of the run. Staged loads support
`local`, `gcs`, `s3`, `postgres`, `bigquery`, `snowflake`, `databricks` and
`clickhouse`, and refuse other destinations. A staged load stops staging before its
files or buffered rows would leave less than
8 GiB of free disk (`--staged-disk-reserve`), or when its publish estimate exceeds the
time left before `--staged-deadline`. The loader estimates time during staging. Use
fenced publish to control when new units start. A role that may not create tables loads
straight into the target with a warning. A later staged load into the same schema drops
staging tables more than three days old.

Each warehouse publishes its own way. A publish that fails after it sent its commit
reads the staging table again, and an empty one counts as published, so the run is not
loaded twice. A failed drop of the staging table after the commit is logged and does
not fail the publish. BigQuery and Snowflake leave an empty table, which expires or falls
to a later sweep; Databricks and ClickHouse can leave published rows in it. A leftover
usually goes with the sweep of a later staged load, which drops staging tables more than
three days old, and the next run of the same attempt would drop it and make it again
(below). A replace of a
drifted Snowflake target is the exception (below). If the warehouse cannot say whether a
publish committed, and staging still holds rows or cannot be read, the publish fails, and
the next run may load the same rows again. BigQuery requests cancellation when a job
continues past the wait. If the loader cannot confirm how the job ended or observe
staging drained, the failure includes the job ID and location for reconciliation. Check
the job before retrying or discarding staging. The pipeline retains its recovery directory
when a publish outcome is unknown. The loader works that wait out when it starts to wait:
the time left then before `--staged-deadline`, less ten minutes, and never under ten
minutes; with no deadline it is thirty minutes. A table whose job fails late in the run
gets only the time that is left.

- **BigQuery.** The staging table takes the stream's columns but no partitions, so a
  staging load never meets the limit of 4,000 changed partitions per job, and it
  expires after three days. Publish within that time: a later publish finds no staging
  table, reads it as published, and reports the rows the run staged. Publish runs one transaction that
  truncates the target for a full refresh, inserts the staged rows and empties staging.
  Each try sends the script under one job ID, so a resend after a lost reply meets the
  same job, and BigQuery runs it once. The loader looks the job up in the location of the
  staging table, and requests cancellation if a script still runs after that wait. If the
  loader cannot confirm the job stopped or observe that staging was drained, it reports
  the job ID and location; check the job before retrying or discarding staging. The
  transaction also does nothing when staging is already empty. Publish counts staging
  first and refuses a count that is not the run's. A backfill that spans more than 3,999
  days is inserted in date slices inside that transaction. A transaction that a
  concurrent update cancelled is tried again after a minute.
- **Snowflake.** The staging table is `TRANSIENT`. Each table publishes on a connection
  of its own, in one transaction. The transaction rolls back its target write if
  another publisher drained the staging rows first. A full refresh uses `INSERT OVERWRITE`, which keeps
  the target's grants and table type. When the target's schema changed, a full refresh
  replaces the target at publish with `CREATE OR REPLACE ... COPY GRANTS`, not when the
  run starts, and a failed drop of staging after that replace fails the publish, because
  the replace leaves staging full. Publish counts staging first and refuses a count that
  is not the run's. A `COPY` that the loader sends again after a lost reply finds its file
  loaded already, or purged, and counts no rows, so the run's count is short and publish
  refuses the table until a discard and a rerun. A staged load refuses `--reconcile-schema`,
  which changes the target before publish.
- **Databricks.** The staging table is made `LIKE` the target. A full refresh
  publishes with one `INSERT OVERWRITE`. An append stamps its rows with one publish
  time and inserts with `INSERT INTO ... REPLACE WHERE` that time, so a retry replaces
  the rows an earlier try inserted. REPLACE slices are deleted in the same commit. On a
  table wider than Delta's 32 indexed columns, that check reads `_dogsled_loaded_at`
  from every file. The insert reads the target, so a Delta write conflict with another
  writer is tried again with the same publish time. If the statement fails after it may
  have committed, as a lost reply does, publish counts the rows of its publish time in
  the target and finishes only when it finds exactly the rows it staged. Publish counts
  staging first, moves nothing from an empty table, and refuses a count that is not the
  run's, because a publish never empties staging and a batch that a resent insert loaded
  twice would otherwise publish twice. A new run that finds its staging table already
  there, left by an earlier try of the same attempt, drops it and makes it again, so it
  starts from nothing and publishes under a publish time of its own. A repeat of an
  attempt whose publish had already committed appends its rows again, as it does in the
  other warehouses. A schema that
  `system.information_schema` does not list, such as one in `hive_metastore`, loads
  directly: there, a missing staging table could not be told from a published one.
- **ClickHouse.** The staging table is made `AS` the target. An append moves each
  staged partition into the target with `MOVE PARTITION`; a full refresh swaps the
  tables with `EXCHANGE TABLES` on Atomic and Shared databases, and elsewhere replaces
  each partition. Moved rows keep the staging load time in `_dogsled_loaded_at`. The
  swap is sent once, because a second one would swap the tables back; after an error, a
  marker comment on the target shows whether it happened, and it stays until the old
  table is dropped, so a rerun does not swap back. A move that fails after it may have run
  is settled by reading staging: an append has moved everything when staging is empty.
  Dropping staging after the last move only logs when it fails. Publish counts staging
  first. A full refresh of a `MergeTree` or `SharedMergeTree` table needs the run's
  count. Every other table refuses only more than the run's: a rerun of an append finds
  fewer once some partitions moved, and the engines that merge rows
  (`ReplacingMergeTree`, `SummingMergeTree`, `AggregatingMergeTree`, the collapsing ones)
  collapse them as they arrive, so their staging can hold fewer rows than the run staged.
  A batch that a resent insert loaded twice can pass the count there, and publish doubled
  sums, as a direct load would. A full refresh whose staged rows collapse to zero
  replaces the target with an empty result. An append with no rows moves nothing.
  A new run that finds its
  staging table already there, left
  by an earlier try of the same attempt, drops it and makes it again. It first gives the
  target its own comment back if a swap marker on it names that table, even when the table
  is already gone. Publish is not one
  transaction: REPLACE slices are deleted before their new rows move in, and partitions
  appear one at a time, so readers can see a slice missing, or old and new partitions
  together, until publish ends. A move that fails on a later partition (a lock timeout,
  back-pressure from inserts, or `max_parts_to_move`) leaves the earlier partitions
  published, and the next run loads them again. Publish statements wait up to ten minutes
  for a reply, less when `--staged-deadline` is nearer, so a slow move is not given up
  while the server still works on it. The wait is set once, when publish starts, from the
  time then left. A target loads directly, with a warning, when it feeds a
  materialized view (moved parts fire no view), is replicated, has an engine other than
  a `MergeTree` one, or when the user lacks a privilege that publish needs on the target
  or on the staging table: `SELECT`, `INSERT`, `CREATE TABLE`, `DROP TABLE`,
  `ALTER DELETE`, `ALTER MOVE PARTITION`, `ALTER MODIFY COMMENT`, `ALTER ADD COLUMN` and
  `ALTER MODIFY COLUMN` (the last two give staging a column that the target gains during
  the run). Staging checks them with `CHECK GRANT` before it creates anything.

Applications that run whole pipelines can stage them with the `staged` option of
`runProjectPipeline`, which returns a handle to publish or discard. The extractor's
state, a PostgreSQL `change_tracking` slot included, then moves only when publish
saves it, for every kind of source. If credentials expire before publication, pass
renewed values through the `env` option of `publish` or `discard`. A staged run that
stops for disk or time reports `STAGING_DISK_FULL` or `STAGING_DEADLINE` in
`result.errors`. Staged data remains unpublished and direct writes may remain.
With several destinations, the run also stops
when the capture of the extracted rows would leave less than 8 GiB free. A file
resource that reads rows or documents stops taking new files before either limit, when
the next file would likely pass the reserve. The run then succeeds with what it staged,
and the next run continues with the remaining files. The estimate learns from the files
the run has read, so the first file, or a file that grows much more than earlier files,
can still stop the run. A run whose load replaces a table never stops early: a full
refresh, or a `full_refresh` load strategy on the resource, pipeline, or a destination.
One such load strategy turns the early stop off for every resource of the pipeline.
`staged` takes
`diskReserveBytes` to change that reserve for every loader and for the capture, for
example to fit a machine whose temp folder is small. A reserve of 0 turns off the buffer
and capture checks. On the command line, `8GB` means 8e9 bytes, not 8 GiB.

## Check loaded data

`dogsled load assert` runs SQL checks against a DuckDB or BigQuery destination, and
exits with code `2` if any check fails.

To check the loaded orders, follow these steps:

1. Create `checks.yml`. Each expectation takes `equals`, `min`, or `max`:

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

1. Run the checks:

   ```bash
   dogsled load assert --checks checks.yml --db-path warehouse.duckdb
   ```

   The output is similar to the following:

   ```text
   Load assertions passed: 2/2
   ok all orders loaded
   ok no negative amounts
   ```

   A failed check prints `fail`, the check's name, and the reason, such as
   `n expected <= 3; received 5`.

## Extract and load in one command

`dogsled pipeline` runs `extract run` and `load run` together, takes the same
destination flags, and saves incremental state. A pipe of the two commands saves state
only if you add `--advance-state` to `extract run`. To extract and load the orders in
one command, run the following:

```bash
dogsled pipeline --integration local_files --resource orders --log-format pretty \
  --dest duckdb --db-path pipeline.duckdb --target-schema raw
```

The output is similar to the following:

```text
[INFO] Starting extraction: local_files/orders
...
orders: 5 records, 0 API calls
...
orders: loaded 5 rows
...
{"_v":1,"type":"PIPELINE_SUMMARY","integration":"local_files","elapsed_seconds":0.5,...}
```

The last line is a `PIPELINE_SUMMARY` message with the records extracted and rows loaded
for each stream.

To declare destinations once and reuse them, or to load one extraction into several
destinations, use `dogsled.yml`. For more information, see
[Run pipelines](run-pipelines.md).

## What's next

- [Run pipelines](run-pipelines.md): declare destinations and pipelines in `dogsled.yml`.
- [Build models](build-models.md): build SQL models on the loaded tables.
- [Connectors](../reference/connectors.md): every destination and its flags.
- [Protocol](../reference/protocol.md): the messages that `load run` reads.
