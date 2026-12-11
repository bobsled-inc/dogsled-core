# @bobsled-inc/loader

The `@bobsled-inc/loader` package reads Dogsled protocol messages from standard input
and loads them into a destination: local files, S3, GCS, DuckDB, DuckLake, SQLite,
PostgreSQL, pgvector, Snowflake, BigQuery, MySQL, SQL Server, Databricks, ClickHouse,
Elasticsearch, Chroma, or Turbopuffer. The SQL Server destination has no `load run`
flags, so only `dogsled load check` can reach it. For more information, see
[Destinations](../../docs/reference/connectors.md#destinations) in Connectors. This page
describes the package for contributors. For a task-based introduction, see
[Load data](../../docs/guides/load-data.md).

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own; you run it through the `dogsled load` commands and `dogsled pipeline`.

## Where it fits

`dogsled extract run` writes protocol messages to standard output, and
`dogsled load run` reads them from standard input. `dogsled pipeline` runs both
steps, and `dogsled.yml` pipelines bind a destination to each extraction. The loader
forwards each `STATE` message to standard output after it flushes the records before
it, so a scheduler can save where the extraction stopped.

## Quick start

The following commands load GitHub issues into DuckDB, query them, and then move the
same pipeline to BigQuery:

```bash
# 1. Local dev — load into DuckDB (strategy auto-resolved from resource config)
dogsled pipeline --integration github --resource issues --dest duckdb --db-path ./dev.duckdb

# 2. Query loaded data
dogsled load query "SELECT COUNT(*) FROM main.issues" --db-path ./dev.duckdb

# 3. Preview strategy resolution before loading
dogsled extract run --integration github | dogsled load run --dest bigquery --dataset-id raw_github --dry-run

# 4. Verify connectivity before production
dogsled load check --dest bigquery --dataset-id raw_github

# 5. Production — same pipeline, different flags
dogsled pipeline --integration github --resource issues --dest bigquery --dataset-id raw_github
```

## Vector columns

The loader stores protocol `vector` columns when the extractor or `dogsled embed`
supplies a `dimension`. The following destinations map vectors to native types:

- `duckdb` and `ducklake`: `FLOAT[N]`
- `bigquery`: repeated `FLOAT64`
- `snowflake`: `VECTOR(FLOAT, N)`
- `postgres` and `pgvector`: `vector(N)`. PostgreSQL needs the `pgvector` extension.
- `clickhouse`: `Array(Float32)`, with an optional `vector_similarity` index from
  `--clickhouse-vector-index`
- `databricks`: `ARRAY<FLOAT>`. Labels need Unity Catalog, and a drop or rename of a vector
  column is refused, because Dogsled doesn't turn on Delta column mapping. Not verified on
  a live Databricks workspace yet.
- `turbopuffer`: `[N]f32` attributes with approximate nearest neighbor (ANN)
  indexing. Namespaces with attributes only are also supported.
- `elasticsearch`: `dense_vector` with explicit `dims`
- `chroma`: collection embeddings, stored from a column named `embedding` or `vector`

The following destinations reject vector columns with a validation error:

- `mysql`
- `sqlite`
- `mssql`

Before the first load of a pipeline that adds embeddings, check that the destination
supports them with `dogsled load check` or a short test run.

## Commands

The following sections describe the `dogsled load` commands. For every option, see
the [CLI reference](../../docs/reference/cli.md).

### The `load run` command

`dogsled load run` reads protocol messages from standard input and writes them to a
destination. The following table lists the most common options:

| Option                                   | Description                                                                                                                                                                                                                                                             | Default                           |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `--dest TYPE`                            | Destination: `local`, `gcs`, `s3`, `duckdb`, `ducklake`, `sqlite`, `bigquery`, `snowflake`, `postgres`, `mysql`, `mssql`, `databricks`, `clickhouse`, `turbopuffer`, `elasticsearch`, `chroma`, or `pgvector` (`mssql` has no connection flags, so it fails validation) | `local`                           |
| `--format FORMAT`                        | Output format for `local`, `gcs`, and `s3`: `jsonl`, `csv`, `parquet`, or `arrow`                                                                                                                                                                                       | Required for file destinations    |
| `--db-path PATH`                         | DuckDB database file path                                                                                                                                                                                                                                               | Required for `duckdb`             |
| `--ducklake-catalog-url URL`             | DuckLake catalog URL                                                                                                                                                                                                                                                    | Required for `ducklake`           |
| `--target-schema NAME`                   | Schema for DuckDB, DuckLake, SQLite, and Snowflake                                                                                                                                                                                                                      | `main`                            |
| `--dataset-id DATASET_ID`                | BigQuery dataset ID                                                                                                                                                                                                                                                     | Required for `bigquery`           |
| `--project-id PROJECT_ID`                | BigQuery project ID                                                                                                                                                                                                                                                     | Detected automatically            |
| `--location LOCATION`                    | BigQuery location                                                                                                                                                                                                                                                       | None                              |
| `--key-filename PATH`                    | BigQuery service account key file                                                                                                                                                                                                                                       | None                              |
| `--load-strategy STRATEGY`               | Strategy for every stream: `append`, `merge`, or `full_refresh`                                                                                                                                                                                                         | From `SCHEMA`                     |
| `--stream-load-strategy <stream:strat>`  | Strategy for one stream (repeatable)                                                                                                                                                                                                                                    | From `--load-strategy`/`SCHEMA`   |
| `--schema-behavior MODE`                 | Schema contract for every stream: `evolve`, `strict`, or `freeze`                                                                                                                                                                                                       | From `SCHEMA`                     |
| `--stream-schema-behavior <stream:mode>` | Schema contract for one stream (repeatable)                                                                                                                                                                                                                             | From `--schema-behavior`/`SCHEMA` |
| `--load-integration NAME`                | Destination integration in `integrations/NAME.yml`; see [Load configuration](#load-configuration)                                                                                                                                                                       | None                              |
| `--load-file PATH`                       | Load file that names an integration; see [Load configuration](#load-configuration)                                                                                                                                                                                      | None                              |
| `--dry-run`                              | Print the strategy table and exit without loading                                                                                                                                                                                                                       | None                              |
| `--buffer-size COUNT`                    | Records buffered before each flush                                                                                                                                                                                                                                      | `10000`                           |

### The `load check` command

`dogsled load check` checks that the loader can connect to a destination before you
run a pipeline:

```bash
dogsled load check --dest duckdb --db-path ./test.duckdb
dogsled load check --dest ducklake --ducklake-catalog-url ducklake:./catalog.db
dogsled load check --dest bigquery --dataset-id my_dataset
dogsled load check --dest gcs --gcs-bucket my-bucket
```

### The `load query` command

`dogsled load query` runs SQL against a DuckDB or BigQuery database. In a terminal it
prints tab-separated text. It prints JSON when standard output isn't a terminal or
when `CI` is `1` or `true`, and YAML when you pass `--yaml`:

```bash
# DuckDB
dogsled load query "SELECT * FROM main.issues LIMIT 10" --db-path ./dev.duckdb

# BigQuery
dogsled load query "SELECT * FROM raw_github.issues LIMIT 10" --dest bigquery --project-id my-project
```

## Load configuration

Instead of passing connection flags, you can name a destination integration. The
loader reads it from `integrations/NAME.yml` in the current directory. Only
Snowflake and BigQuery integrations can be destinations this way; the loader rejects
an API integration before it resolves any credentials.

A warehouse resource can carry load defaults and overrides next to its source
contract:

```yaml
# resources/snowflake_source/orders.yml
spec_version: '1'
type: resource
name: orders

extract:
  integration: snowflake_source
  source:
    table: ORDERS
    database: ANALYTICS
    schema: PUBLIC
  replication:
    method: incremental_merge
    cursor_field: updated_at
    cursor_type: timestamp

load:
  overrides:
    role: LOADER_ROLE
    database: DOGSLED_RAW
  defaults:
    load_strategy: merge
    schema_behavior: evolve

schema:
  primary_key: [order_id]
  columns:
    order_id: { type: integer }
    updated_at: { type: timestamp }
```

The extractor sends `defaults.load_strategy` and `defaults.schema_behavior` in the
stream's `SCHEMA` message. The `dogsled` commands don't apply the block's `overrides`
when they load; to narrow a destination's settings for one load, use a load file. A resource's `load`
block never names the destination integration, and API resources don't accept a
`load` block. For how `extractor.yml` uses `default_load`, see the
[extractor README](../extractor/README.md#destinations).

### Destination selection

A pipe carries only protocol messages, so the standalone loader doesn't read the
extractor's resource YAML. To choose a destination, pass `--load-integration NAME`
to name an integration, or `--load-file PATH` for a load file with the shape in the
next section:

```bash
dogsled extract run --integration snowflake_source orders | \
  dogsled load run --load-file load-orders.yml
```

Project pipelines bind a destination in `dogsled.yml`. For more information, see
[Run pipelines](../../docs/guides/run-pipelines.md).

### Load file shape

A load file names an integration and can narrow its settings:

```yaml
# load-orders.yml
spec_version: '1'
type: target
name: orders_load
integration: snowflake_prod # required -- references integrations/HANDLE.yml
overrides: # optional -- narrow integration defaults for this load
  role: LOADER_ROLE
  database: DOGSLED_RAW
  schema: PUBLIC
defaults: # optional -- per-load behaviour
  load_strategy: merge
  schema_behavior: evolve
  buffer_size: 100000
```

A load file follows these rules:

- A load file inside a project declares `spec_version: '1'`, `type: target`, and
  `name` so that project discovery recognizes it. A file outside the project can
  omit those fields and hold only `integration`, `overrides`, and `defaults`.
- `integration` is required. The loader rejects inline `warehouse`, `connection`, and
  `auth` fields.
- `overrides.role`, `overrides.database`, `overrides.schema`, and
  `overrides.warehouse` replace the integration's value for this load only. Extraction
  with the same integration is unaffected.
- Snowflake `database`, `schema`, `role`, and `warehouse`, and BigQuery `project_id`,
  `dataset`, and `location`, accept `${{ env.NAME }}` templates, and so do the
  overrides. For BigQuery, `overrides.schema` selects the dataset. An unset variable
  fails validation before loading.
- `defaults.load_strategy` applies to every stream, like `--load-strategy`.

When you name an integration or a load file, the loader keeps its connection,
namespace, and authentication. It rejects connection and authentication flags, such
as `--dest`, `--target-schema`, `--dataset-id`, `--sf-account`, and `--sf-password`,
with exit code 2; edit the integration or choose another one instead. Runtime flags,
such as `--table-prefix`, `--load-strategy`, buffer limits, and per-stream overrides,
still apply.

For Snowflake, an existing destination schema needs no database-level
`CREATE SCHEMA` grant. The loader checks the configured schema's metadata first and
creates the schema only when it's absent; ordinary table privileges still apply. For
more information, see
[Snowflake's access-control requirements](https://docs.snowflake.com/en/sql-reference/sql/create-schema#access-control-requirements).

### Snowflake authentication

Authentication lives on the integration, so extraction and loading use the same
settings. Every Snowflake variant needs a username: set `connection.user` on the
integration, for example to `'${{ env.SF_USER }}'`. The older `connection.user_env`
field still works and is deprecated.

**Programmatic access token (PAT):**

```yaml
# integrations/snowflake_prod.yml (recommended — ${{ env.X }} interpolation)
auth:
  type: pat
  token: '${{ env.SF_PAT }}'
# Legacy shape (deprecated, still accepted):
# auth:
#   type: pat
#   token_env: SF_PAT
```

The loader passes a PAT in the Snowflake SDK `password` field and leaves
`authenticator` unset; Snowflake accepts PATs through password authentication.

**RSA key pair:**

```yaml
auth:
  type: rsa_key
  private_key_path: '${{ env.SF_PRIVATE_KEY_PATH }}'
  # Optional — only set when the private key is passphrase-protected.
  private_key_passphrase: '${{ env.SF_PRIVATE_KEY_PASSPHRASE }}'
# Legacy shape (deprecated, still accepted):
# auth:
#   type: rsa_key
#   private_key_path_env: SF_PRIVATE_KEY_PATH
#   private_key_passphrase_env: SF_PRIVATE_KEY_PASSPHRASE
```

`private_key_path` uses `${{ env.X }}` to name an environment variable that holds
the path of the private key file. The YAML never contains the key itself.

**OAuth 2.0 (client credentials grant):**

```yaml
auth:
  type: oauth
  client_id: '${{ env.SF_OAUTH_CLIENT }}'
  client_secret: '${{ env.SF_OAUTH_SECRET }}'
  token_url: https://idp.example.com/oauth/token
# Legacy shape (deprecated, still accepted):
# auth:
#   type: oauth
#   client_id_env: SF_OAUTH_CLIENT
#   client_secret_env: SF_OAUTH_SECRET
#   token_url: https://idp.example.com/oauth/token
```

The loader fetches an access token when it connects and passes it to
`snowflake-sdk` with `authenticator: 'OAUTH'` and `token`. The token URL must use
`https://`, because the client credentials travel in the Basic authentication
header.

**Pre-minted OIDC access token (`dogsled.yml` destination fields):**

- `credentials_access_token` becomes the loader flag `--sf-access-token` and forces
  `authenticator: 'OAUTH'`.
- `credentials_token_command` becomes the loader flag `--sf-token-command`. It takes
  precedence over the static token, and the loader reconnects with a fresh token
  before the old one expires.
- Batches of files check the token and reconnect before each `COPY`, so later files
  in a long load don't reuse an expired session.

**Workload identity (OIDC):**

Workload identity requires `snowflake-sdk` 3.4.0 or later. Pass the pre-minted JWT
through a quoted environment variable reference, such as
`--sf-workload-identity-token '$SNOWFLAKE_WIF_TOKEN'`. The loader stores the resolved
value as `workloadIdentityToken` and passes the following options to `snowflake-sdk`:

```ts
{
  authenticator: 'WORKLOAD_IDENTITY',
  workloadIdentityProvider: 'OIDC',
  token: workloadIdentityToken,
}
```

Before it connects, the loader checks that the value has three JWT segments and that
its Base64URL payload has an `exp` claim that is a safe integer in the future.
Dogsled doesn't verify the signature; Snowflake does. The token is valid for one
Dogsled attempt: the loader doesn't refresh it or reconnect with it, and an expired
token or a closed connection fails the attempt so that the next attempt can supply a
current token. Workload identity can't be combined with OAuth, PAT, or RSA fields.
The loader treats the token as a secret and redacts it from connection errors, logs,
and results.

### Snowflake reserved staging tables

An orchestrator that reserves a Snowflake staging table can pass one
`tableOwnershipMarker` for that stream through `EnsureTableOptions`. The Snowflake
destination stores the marker in the table `COMMENT` when it creates the table, and
checks the exact value before schema changes, full-refresh table replacement,
truncation, or loading. If the table belongs to something else, the load fails
without changing that table.

Reserved staging schemas must already exist. When an ownership marker is present,
the loader never issues `CREATE SCHEMA`; it reports a validation error if the
configured schema is missing. `CREATE TABLE IF NOT EXISTS` with the marker, followed
by a metadata check, makes concurrent table creation safe. A replacement keeps the
marker and existing grants.

The standalone loader accepts the same contract as the repeatable
`--stream-table-ownership-marker STREAM:MARKER` option. Programmatic callers can
set `streamTableOwnershipMarkers` in the Snowflake loader config. The map is keyed by
the input stream name and is resolved after any exact `streamTables` override.

### BigQuery

A BigQuery destination integration looks like the following:

```yaml
# integrations/bigquery_prod.yml
spec_version: '1'
auth_env_vars: [BIGQUERY_SA_JSON]
type: integration
name: bigquery_prod
source_type: bigquery
connection:
  project_id: my-gcp-project
  dataset: raw
  location: us-central1
auth:
  type: service_account # or `adc` for Application Default Credentials
  credentials: '${{ env.BIGQUERY_SA_JSON }}'
  # Legacy shape (deprecated): credentials_env: BIGQUERY_SA_JSON
```

To load into it, name the integration when you run the loader. The integration's
`connection.dataset` sets the dataset; to choose another dataset, use a load file
with `overrides.schema`:

```bash
dogsled extract run --integration github issues | \
  dogsled load run --load-integration bigquery_prod
```

## Load strategies

The extractor resolves the load strategy for each stream from the resource and sends
it in the `SCHEMA` message. The loader uses that strategy for each stream, so normal
runs don't need `--load-strategy`. The following table describes the strategies:

| Strategy       | Behavior                                                                                                               | Resolved automatically when                        |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `append`       | Insert new records                                                                                                     | Incremental resource without primary keys          |
| `merge`        | Upsert by key columns (from SCHEMA `key_properties`)                                                                   | Incremental resource with primary keys             |
| `full_refresh` | Truncate on first flush, then append; Snowflake's default `evolve` behavior can replace a drifted table before loading | Non-incremental resource, or `--full-refresh` flag |

The loader picks each stream's strategy in the following order:

1. `--stream-load-strategy` for that stream.
1. `--load-strategy`, which applies to every stream.
1. The `load_strategy` field of the stream's `SCHEMA` message.
1. `append`.

Schema behavior follows the same order: `--stream-schema-behavior` takes priority
over `--schema-behavior`, which takes priority over the `SCHEMA` message. When none of
them sets a behavior, the loader uses `evolve`.

To preview the resolved strategies without loading, pass `--dry-run`:

```bash
dogsled extract run --integration github | dogsled load run --dest bigquery --dataset-id test --dry-run
```

The output is similar to the following:

```text
Stream               Strategy        Keys                 Cursor          Cluster
issues               merge           ["id"]               updated_at      ["updated_at","id"]
events               append          []                   —               []
users                full_refresh    ["id"]               —               ["id"]
```

`full_refresh` truncates destination rows once, on the first flush. For Snowflake,
the default `schema_behavior: evolve` also inspects the existing table and replaces
it only when it detects drift, keeping grants with `COPY GRANTS` and reapplying
clustering. `strict` fails on drift, and `freeze` leaves the physical schema
unchanged. Other destinations keep their own schema behavior.

## System columns

The loader adds the following columns to every table:

| Column               | Type      | Description                          |
| -------------------- | --------- | ------------------------------------ |
| `_time_extracted`    | TIMESTAMP | When the extractor pulled the record |
| `_dogsled_loaded_at` | TIMESTAMP | When the loader wrote the record     |

## BigQuery table optimization

The loader sets up new BigQuery tables for the queries that pipelines usually run:

- **Partitioning:** New tables are partitioned by `DATE(COLUMN)`, using
  `partition_by` when it's set, otherwise a timestamp `cursor_field`, otherwise
  `_time_extracted`. Partitioning speeds up time-range queries. `MERGE` matches
  existing rows on `key_properties` alone, never on the partition column, because a
  key's partition value can change between loads.
- **Clustering:** The loader derives up to four cluster columns.
- **Existing tables:** The loader updates clustering when it changes, which is safe
  and doesn't destroy data. Partitioning can't change after a table is created.

The following table lists the sources of cluster columns in priority order:

| Priority | Source           | Why                                                                         |
| -------- | ---------------- | --------------------------------------------------------------------------- |
| 1        | `cursor_field`   | Data arrives sorted by this column, so time-range queries read few clusters |
| 2        | `key_properties` | `MERGE` matches on these columns, so joins can skip clusters                |

## BigQuery setup

The following sections describe how to authenticate and prepare a BigQuery
destination.

### Authentication

The loader uses Google Cloud Application Default Credentials. Choose one of the
following options:

```bash
# Option 1: User credentials (local dev)
gcloud auth application-default login

# Option 2: Service account key file
dogsled load run --dest bigquery --key-filename ./sa-key.json --dataset-id raw_github

# Option 3: Workload Identity Federation (CI/CD)
# Set GOOGLE_APPLICATION_CREDENTIALS or configure WIF — no flags needed
```

### Dataset

The loader creates the dataset and the tables on the first load. To create a dataset
yourself, run the following command:

```bash
bq mk --dataset --location=US my-project:raw_github
```

### Full example

The following commands check the connection, preview the strategies, run a
pipeline, and inspect the table:

```bash
# 1. Verify connectivity
dogsled load check --dest bigquery --dataset-id raw_github --project-id my-project

# 2. Preview resolved strategies
dogsled extract run --integration github | dogsled load run --dest bigquery --dataset-id raw_github --dry-run

# 3. Run a pipeline (strategy auto-resolved per stream)
dogsled pipeline --integration github --resource issues \
  --dest bigquery \
  --dataset-id raw_github \
  --project-id my-project

# 4. Verify table optimization
bq show --format=prettyjson raw_github.issues | jq '.timePartitioning, .clustering'

# 5. Override strategy for all streams if needed
dogsled pipeline --integration github --resource issues \
  --dest bigquery \
  --dataset-id raw_github \
  --load-strategy full_refresh
```

If you omit `--project-id`, the loader detects the project from
`gcloud config get-value project` or from the service account key file.

## DuckDB setup

DuckDB needs no cloud credentials, only a file path:

```bash
# Create or append to a local database (strategy auto-resolved per stream)
dogsled pipeline --integration github --resource issues --dest duckdb --db-path ./dev.duckdb

# Query it
dogsled load query "SELECT * FROM main.issues LIMIT 10" --db-path ./dev.duckdb

# Use a custom schema
dogsled pipeline --integration github --resource issues --dest duckdb --db-path ./dev.duckdb --target-schema raw_github
```

## PostgreSQL setup

To load into PostgreSQL, pass the connection flags:

```bash
dogsled load run --dest postgres \
  --postgres-host your-host.example.com \
  --postgres-port 5432 \
  --postgres-database mydb \
  --postgres-user myuser \
  --postgres-password "$DB_PASSWORD" \
  --postgres-ssl
```

Use the same destination for services that are compatible with PostgreSQL. For more
information, see [Connectors](../../docs/reference/connectors.md).

## MySQL setup

To load into MySQL, pass the connection flags:

```bash
dogsled load run --dest mysql \
  --mysql-host your-host.example.com \
  --mysql-port 3306 \
  --mysql-database mydb \
  --mysql-user myuser \
  --mysql-password "$DB_PASSWORD" \
  --mysql-ssl
```

Use the same destination for services that are compatible with MySQL. For more
information, see [Connectors](../../docs/reference/connectors.md).

## ClickHouse setup

To load into ClickHouse, pass the connection flags:

```bash
dogsled load run --dest clickhouse \
  --clickhouse-host your-clickhouse-host.example.com \
  --clickhouse-port 8443 \
  --clickhouse-database analytics \
  --clickhouse-username default \
  --clickhouse-password "$CLICKHOUSE_PASSWORD" \
  --clickhouse-ssl
```

The ClickHouse destination uses the HTTP interface and keeps `MergeTree` tables.
Merge loads use a staging table, a winners table, and synchronous mutations. Set
`--clickhouse-vector-index` only when the server runs ClickHouse 25.8 or later.

## Turbopuffer setup

To load into Turbopuffer, pass the API key and region:

```bash
dogsled load run --dest turbopuffer \
  --turbopuffer-api-key "$TURBOPUFFER_API_KEY" \
  --turbopuffer-region gcp-us-central1
```

Turbopuffer creates one namespace per destination table. Merge loads derive document
IDs from the key columns, and append loads use random UUIDs. A merge is an upsert,
and `full_refresh` deletes the namespace once per run.

## Schema evolution

The loader handles schema changes as follows:

- It adds new columns in `SCHEMA` messages with `ALTER TABLE`.
- A change of column type produces an error that you must resolve yourself.
- It adds the system columns to existing tables on the first load.
- Snowflake `full_refresh` resources with the default `schema_behavior: evolve`
  replace a drifted table before loading and keep its grants; `strict` fails on
  drift, and `freeze` leaves the physical schema unchanged. For other destinations,
  reconcile drift with your own migration tools.

## Protocol

The loader reads the following protocol messages from standard input:

- `SCHEMA`: declares a stream's columns, types, key properties, `load_strategy`, and
  optional `cursor_field`.
- `RECORD`: one data record, buffered to a temporary JSON Lines file.
- `BATCH`: points at batch files that the extractor created, in JSON Lines (the
  default) or Parquet.
- `STATE`: a checkpoint, which the loader forwards to standard output after it
  flushes the records before it.

## Package exports

The package entry, `@bobsled-inc/loader`, exports the building blocks that other
workspace packages use, such as `readProtocol`, `RecordBuffer`, `createDuckDbWriter`,
`createDestination`, `createDefaultDatabaseDestination`, and the
`DatabaseDestConfig` type. The `runLoader` and `runDatabaseLoader` functions in
`src/commands/run.ts` aren't exported from the entry.

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/loader build
pnpm --filter @bobsled-inc/loader typecheck
pnpm --filter @bobsled-inc/loader lint
pnpm --filter @bobsled-inc/loader test
```

## Optional driver versions

Install `mysql2` 3.22.0 or later for MySQL and `snowflake-sdk` 3.4.0 or later for
Snowflake. Dogsled checks the installed driver version before it loads either SDK,
including for connectivity checks. An unsupported version fails before Dogsled opens
a connection; upgrade the driver in the project that runs Dogsled.

For the full list of driver minimums and how to install drivers, see
[Installed dependency security](../../docs/dependency-security.md).

## Related documentation

- [Load data](../../docs/guides/load-data.md): destinations, load strategies, and
  checks.
- [Connectors](../../docs/reference/connectors.md): every destination and the
  warehouses it supports.
- [Protocol](../../docs/reference/protocol.md): the messages that the loader reads.
