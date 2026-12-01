# Concepts

This page explains the parts of a Dogsled project and how they connect. Read it after
[Get started](getting-started.md), or before you design your first project. For how
the software itself is built, see [Architecture](architecture.md). For short
definitions of each term, see the [Glossary](reference/glossary.md).

A Dogsled project is a folder of YAML and Markdown files. The `dogsled` command reads
those files and does three kinds of work: it builds **models** on tables that already
exist in your warehouse, and, when you need a copy of the data, it **extracts** records
from sources and **loads** them into a destination, where models can read them. The
following diagram shows how data moves through a project:

```mermaid
flowchart LR
    R["Integration and resources"] -->|extract| P["Protocol messages"]
    P -->|load| D["Destination tables"]
    D --> S["Sources"]
    S --> M["Models"]
    M --> V["Tables and views"]
```

An integration and its resources describe what to read. Extraction turns them into
protocol messages, and loading writes those messages to destination tables. Sources
declare the tables that models read, whether Dogsled or another tool loaded them, and
models build new tables and views from sources and from other models.

## Project files

Every file declares what it is with a top-level `type` field, or gets its type from the
folder that it's in. The following table lists the folders in a project:

| Folder                               | `type`                         | What it describes                                                                       |
| ------------------------------------ | ------------------------------ | --------------------------------------------------------------------------------------- |
| `integrations/`                      | `integration` or `source`      | How to connect to an API, database, file store, or Model Context Protocol (MCP) server. |
| `resources/<integration>/`           | `resource`                     | One thing to read from an integration, which becomes one table.                         |
| `sources/`                           | `source`                       | A table that models read, or an API resource that queries read on demand.               |
| `models/`                            | `model`                        | A table or view built from sources and other models.                                    |
| `seeds/`                             | `seed`                         | A small CSV file loaded as a table.                                                     |
| `metrics/`, `relationships/`, `vqs/` | `metric`, `relationship`, `vq` | Meaning: aggregates, joins, and verified queries.                                       |
| `actions/`, `syncs/`                 | `action`, `sync`               | Writing to other systems.                                                               |
| `targets/`                           | `target`                       | A Snowflake or BigQuery destination for `load run --load-file`.                         |
| `entity-graph/`                      | `resolution` and others        | Entity resolution specifications.                                                       |
| `skills/`                            | Markdown                       | Instructions for coding agents.                                                         |

Some files have fixed names:

- `dogsled.yml`: pipelines, destinations, and AI model roles.
- `extractor.yml` and `model-spec.yml`: settings for a folder of integrations or
  models.
- `extract-intents.yml`: plans for paid APIs.
- `AGENTS.md`: the Project guide.
- `.dogsled/config.yml`: local settings.

A file's `name` field is its identity, so you can organize files in nested folders. For
every file and field, see the [project files reference](reference/project-files.md).

## Integrations and resources

An **integration** holds what every request to one system shares: the base URL or
connection, authentication, retries, and rate limits. These files never contain
secrets. Instead, they reference environment variables, such as
`${{ env.STRIPE_API_KEY }}`.

A **resource** describes one endpoint, table, file pattern, or MCP tool. It says how to
call it, how to paginate, which fields to keep and their types, the primary key, and
how to read only what changed by using incremental cursors.

Dogsled ships 83 [library integrations](reference/connectors.md#library-integrations)
with their resources. Your own files override them by name. For more information, see
[Use library integrations](guides/use-library-integrations.md).

## The protocol

The `dogsled extract run` command writes newline-delimited JSON messages to standard
output:

- `SCHEMA`: the columns and keys of a stream.
- `RECORD`: one row.
- `STATE`: where the extraction stopped.
- `BATCH`: a pointer to a file of records.
- `REPLACE`: a replacement for a slice of a stream's rows.
- `FILE`: one file to copy unchanged.

Logs and metrics go to standard error. The `dogsled load run` command reads the same
messages, so you can connect the two commands with a pipe, and `dogsled embed` can sit
between them. For more information, see the [protocol reference](reference/protocol.md).

## Destinations and load strategies

A **destination** is where `load run` writes: DuckDB, DuckLake, SQLite, PostgreSQL,
Snowflake, BigQuery, MySQL, Databricks, ClickHouse, a vector or search store, or files
that are local, in Amazon S3, or in Google Cloud Storage. Each stream becomes a table
and is loaded with one of the following strategies:

- `append`: add the new rows.
- `merge`: insert new rows and update existing rows that have the same primary key.
- `full_refresh`: replace the table.

For more information, see [Load data](guides/load-data.md).

## State

Incremental resources remember the highest cursor value that they've seen, by default
in `.extractor/state.json`, so that the next run asks only for changes.
`dogsled extract run` saves state only when you pass `--advance-state`, and
`dogsled pipeline` and `dogsled runner run` save it for you. When Dogsled saves each
cursor depends on the number of destinations:

- With one destination, the extractor saves each resource's cursor when that resource's
  extraction finishes, even if the load that follows fails. The same applies when you
  pipe `extract run --advance-state` into `load run`. There are two exceptions: a
  resource that copies files saves its state only after the loader writes every file,
  and file sources in a run with an embed stage save theirs only after every stage
  succeeds.
- With several destinations, Dogsled saves API and warehouse cursors only after every
  destination loads. It doesn't save the list of files that a file resource reads, so
  the next run reads those files again. A resource that copies files can't run with
  several destinations.

For how to keep state between runs on servers and in CI, see
[Keep state between runs](guides/run-in-production.md#keep-state-between-runs).

## Pipelines

A **pipeline** in `dogsled.yml` names a source integration, its resources, and one or
more destinations. To run a pipeline, use `dogsled runner run PIPELINE_NAME`. Dogsled
Core doesn't include a scheduler: the `schedule` field is information for whatever
system starts your jobs. For more information, see
[Run pipelines](guides/run-pipelines.md).

## Sources and models

A **source** declares a table that already exists in a warehouse, through a model
integration that says which warehouse and schema to use. A **model** is a YAML file
with a source, columns written as SQL expressions, and a materialization, such as a
view, a table, or an incremental table. Dogsled compiles models to the SQL dialect of
the warehouse, orders them by their references, and runs them. For more information,
see [Build models](guides/build-models.md).

An **agentic model** (`model_kind: agentic`) sends prepared rows to an AI executor and
stores the typed results. For more information, see
[Agentic models](guides/agentic-models.md).

### The meanings of "source"

The word _source_ has several meanings in a project, depending on where it appears. A
file in `sources/` declares a table that models read, `source_type` in an integration
names the kind of system, and pipelines, models, and database resources each have a
`source` field of their own. For every meaning, see
[Source](reference/glossary.md#source) in the glossary.

## The semantic model

A project's semantic model is the context around its models: the `description` and
`ai_context` fields on sources, models, columns, metrics, and relationships, plus
metrics, relationships, verified queries, and entities. It lives in the same YAML files
as the models and in the `metrics/`, `relationships/`, and `vqs/` folders; there's no
separate semantic model file. For more information, see
[Semantic model](guides/semantic-model.md).

## The entity graph

The entity graph resolves records from several sources into entities with stable IDs.
It serves those entities through SQL, a generated TypeScript SDK, an HTTP API, or an
MCP server. For more information, see [Entity graph](guides/entity-graph.md).

## Guidance for coding agents

A project's root `AGENTS.md` file, the Project guide, explains the project's data to
coding agents. Files named `skills/SKILL_NAME/SKILL.md` teach agents specific tasks.
Dogsled validates both and links skills to the folders where Codex and Claude Code look
for them. For more information, see [Project guide and skills](guides/project-skills.md).

## Output and exit codes

In a terminal, most commands print text. The `--json` flag, and on many commands the
`--yaml` flag, print machine-readable output instead. Many commands, such as `doctor`,
`init`, and `query`, also switch to JSON when standard output isn't a terminal or when
the `CI` environment variable is `1` or `true`. Extraction logs on standard error are
JSON Lines unless you pass `--log-format pretty`.

Most commands use the following exit codes:

| Exit code | Meaning            |
| --------- | ------------------ |
| `0`       | Success            |
| `1`       | Runtime failure    |
| `2`       | Validation failure |
| `3`       | Drift was detected |

If you automate Dogsled from a script or a coding agent, note the following:

- Some inspection commands under `dogsled extract` and `dogsled mcp`, such as
  `extract validate` and `mcp list-tools`, take `--format json` instead of `--json`.
  Without that option, they don't print JSON to standard output, even when standard
  output isn't a terminal.
- A usage error, such as an unknown option, exits with `1`, except in `dogsled model run`
  and `dogsled embed`, which exit with `2`.
- Errors aren't always JSON. Usage errors and many other errors go to standard error as
  plain text, even with `--json`, and some commands, such as `dogsled vq`, write errors
  as JSON to standard output. Check the exit code before you parse the output.
- `dogsled extract validate` exits with `2`, and prints no `--format json` report, when a
  file can't load, such as a file with a YAML syntax error or a resource file that
  doesn't match the resource schema. Problems in files that load, such as an invalid
  integration file or an undeclared environment variable, exit with `1` and appear in
  the report. With `--strict` or `--semantic-check=strict`, a finding that's otherwise a
  warning exits with `2`, and the report still lists it.
- `dogsled runner run` can exit with `143` when a load fails. For more information, see
  [Handle failures and alerts](guides/run-in-production.md#handle-failures-and-alerts).
- `DOGSLED_OUTPUT_FORMAT`, set to `json` or `text`, overrides the automatic choice of
  format. For more information, see
  [Environment variables](reference/environment-variables.md#output).

## What's next

- [Architecture](architecture.md): how the packages fit together and how data moves.
- [Build models](guides/build-models.md): materializations, seeds, tests, and lineage.
- [Run pipelines](guides/run-pipelines.md): declare and run pipelines in `dogsled.yml`.
- [Project files](reference/project-files.md): every file and field.
