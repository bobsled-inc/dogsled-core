# Run pipelines

A pipeline names a source, the resources to extract, and one or more destinations. This
guide shows how to declare pipelines and destinations in `dogsled.yml`, check them with
`dogsled runner validate`, and run one with `dogsled runner run`.

Dogsled Core has no scheduler of its own. To run pipelines on a schedule, call
`dogsled runner run` from cron, from a CI job such as a GitHub Actions workflow step, or
from your orchestrator. For a complete workflow and how to keep incremental state
between runs, see [Run Dogsled in production](run-in-production.md).

## Before you begin

Complete [Get started](../getting-started.md). The examples use its `shop` project.

## Declare destinations and a pipeline

To declare a pipeline that loads the `orders` resource into DuckDB and also writes it to
JSON Lines files, follow these steps:

1. Add a `destinations` map and a `pipelines` map to the end of `dogsled.yml`, the file
   that `dogsled init` created:

   ```yaml
   destinations:
     warehouse:
       type: duckdb
       db_path: .dogsled/dogsled.duckdb
       schema: raw
     archive:
       type: local
       format: jsonl

   pipelines:
     shop_files:
       schedule: daily
       source: local_files
       destinations: [warehouse, archive]
       resources: [orders]
   ```

1. Check the configuration:

   ```bash
   dogsled runner validate
   ```

   The output is similar to the following:

   ```text
   ℹ Pipelines (1):
   ℹ shop_files: daily -> 0 6 * * *
   ✓ Configuration is valid
   ```

`source` names an integration from your project or from the
[integration library](use-library-integrations.md). Use `destination: warehouse` for one
destination, or `destinations: [...]` to load the same extraction into several.

## Run a pipeline

To run the pipeline and check both destinations, run the following commands:

```bash
dogsled runner run shop_files --quiet
dogsled query "SELECT count(*) AS orders FROM raw.shop_files__orders" --db-path .dogsled/dogsled.duckdb
ls output/orders
```

The output is similar to the following:

```text
...
orders
5
orders-0.jsonl
```

Dogsled names each table after the pipeline and the stream, such as
`shop_files__orders`, unless you set `table_prefix`. With several destinations, Dogsled
extracts once to a capture file, loads every destination from that file, and saves API
and warehouse cursors only after all of them succeed. It doesn't save the list of files
that a file resource reads, so the next run reads those files again.

`runner run` also takes `--full-refresh` to ignore saved cursors, `--resource` to run
some of the pipeline's resources, and `--json` for machine-readable logs.

## Pipeline fields

The following table describes the fields of an extract pipeline. For every field, see
[Project files](../reference/project-files.md#pipelines).

| Field                              | Description                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| `schedule`                         | Required. When an orchestrator runs the pipeline.                                                |
| `source`                           | Required. The integration to extract from.                                                       |
| `destination` or `destinations`    | Required. One destination name, or a list of names to load the same extraction into.             |
| `resources`                        | Required. Resource names, or objects that override settings for one resource.                    |
| `inputs`                           | Values for the resources' `input` parameters.                                                    |
| `enabled`                          | `false` leaves the pipeline out of the manifest for an orchestrator. `runner run` still runs it. |
| `load_strategy`, `schema_behavior` | Override the destination's settings for this pipeline.                                           |
| `table_prefix`                     | Table name prefix. Defaults to the pipeline name followed by `__`.                               |
| `via`                              | The transport to use, for integrations that offer more than one.                                 |

A destination, a pipeline, and a resource entry can each set `load_strategy` and
`schema_behavior`. The pipeline's value wins over the destination's, and the resource
entry's value wins over both.

`schedule` accepts the following values, and `runner validate` prints the cron
expression for each one:

- `hourly`, `daily`, `weekly`, or `monthly`. `daily` runs at 06:00, `weekly` on Mondays
  at 06:00, and `monthly` on the first day of the month at 06:00.
- An interval, such as `every 4h` or `every 30m`.
- A time of day, such as `daily at 2pm` or `daily at 14:30`.
- An offset, such as `15 past hourly` or `15 past every 2h`.
- A five-field cron expression, such as `0 3 * * 1`.
- `manual`, for a pipeline that runs only when you start it.

## Destination types

Destinations in `dogsled.yml` accept the following `type` values: `duckdb`, `bigquery`,
`snowflake`, `postgres`, `mysql`, `databricks`, `clickhouse`, `turbopuffer`, `local`,
`gcs`, and `s3`. The `dogsled_managed` type runs only in Dogsled Cloud; for more
information, see [Dogsled Cloud and Dogsled Core](dogsled-cloud.md). To load into
DuckLake, SQLite, or another destination that only `load run` supports, pipe
`extract run` into `load run` instead. For the fields of each type, see
[Project files](../reference/project-files.md#destinations).

Put secrets in environment variables, and list each variable's name in the destination's
`auth_env_vars`:

```yaml
destinations:
  postgres_raw:
    type: postgres
    host: db.example.com
    database: analytics
    username: loader
    password: $PG_PASSWORD
    auth_env_vars: [PG_PASSWORD]
```

`runner validate` doesn't check these names. `runner run` refuses an undeclared name
when it starts, with exit code `2`.

## Models and entity-graph pipelines

A pipeline with `type: models` describes models to build on a schedule, and
`type: entity-graph` does the same for entity resolution:

```yaml
pipelines:
  nightly_models:
    type: models
    connection: warehouse
    models: '*'
    schedule: daily
```

These pipelines are instructions for an orchestrator, such as Dogsled Cloud.
`runner validate` checks them. `runner run` doesn't run them: it exits with code `2` and
prints the command that does the same work, such as
`dogsled model run --integration warehouse` for this pipeline, or
`dogsled entity-graph build` for an entity-graph pipeline.

## Split configuration across files

`dogsled.yml` is optional. Any YAML file with `type: pipeline_config` contributes
destinations and pipelines, so a large project can keep each domain's pipelines next to
its integrations. Dogsled merges the files by pipeline and destination name; a duplicate
name is an error. To read only one file, pass its path with `--config`. To run commands
from another directory, pass `--project-root` with the project's path.

`defaults` sets a run `timeout` (default `4h`) and a `retry` policy for an orchestrator
to apply. `retry` takes `attempts` (default `3`) and `backoff`: `exponential` (default),
`linear`, or `fixed`. `runner run` doesn't apply either setting.

## Check before you write

Each of the following commands catches a different kind of problem without writing to
your destination. Run the narrowest one first. In the table, `INTEGRATION` is the name
of an integration.

| Command                                        | Catches                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------- |
| `dogsled extract validate INTEGRATION`         | YAML shape, resource wiring, and environment variable references |
| `dogsled extract verify INTEGRATION --mock`    | Response mapping and pagination, against fixture responses       |
| `dogsled extract scaffold-test INTEGRATION`    | Credentials, with one record for each resource from the live API |
| `dogsled load check` with destination flags    | Destination connection and permissions                           |
| `dogsled runner validate`                      | Pipelines, destinations, and the files that they reference       |
| `dogsled model validate`, `dogsled model test` | Model structure, references, and the SQL for model tests         |

## Move an existing job

You don't have to replace a working job in one step. To move a job to Dogsled, follow
these steps:

1. Write the integration and resources for the job's source, and load them into a
   separate DuckDB file, schema, or `--table-prefix`, so that nothing touches the old
   tables.
1. Compare row counts, columns, keys, and a sample of rows with the old job's output,
   and keep its tests and checks running.
1. For the first real run, use `--full-refresh` into new tables instead of copying the
   old job's cursor.
1. Pause the old job, run Dogsled, and check the data. Keep the old job ready to turn
   back on until the new one has completed several scheduled runs without errors.

## What's next

- [Run Dogsled in production](run-in-production.md): schedule runs, store credentials,
  and keep state.
- [Load data](load-data.md): destinations, load strategies, and checks.
- [Build models](build-models.md): build models on the loaded tables.
- [Project files](../reference/project-files.md): every field of `dogsled.yml`.
