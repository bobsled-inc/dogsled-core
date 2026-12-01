# Glossary

This page defines the terms that the Dogsled Core documentation uses. The terms are in
alphabetical order, and each entry links to the page that explains the term in full.

## Action

An action is one call to another system, such as an API request or a webhook, declared
in a `type: action` file with typed inputs. The `dogsled act` command lists, previews,
and calls actions, and syncs and entity activation call them too.

For more information, see
[Send data to other systems](../guides/syncs-and-actions.md#actions).

## Agentic model

An agentic model is a model with `model_kind: agentic`. It sends rows that SQL models
prepared to an AI executor, checks each returned row against the columns that it
declares, and stores the accepted rows as a table. A failed run can resume from its
checkpoints.

For more information, see [Agentic models](../guides/agentic-models.md).

## AI executor

An AI executor processes the assignments of an agentic model. It can be a JavaScript
module that exports `executeAgent(request)`, the built-in `typesafe` executor for
classification, which sends its requests to TypeSafe at `api.typesafe.ai`, or a
function that a host application supplies. Dogsled reaches an AI provider for an
agentic model only through its executor.

For more information, see [Agentic models](../guides/agentic-models.md#executors).

## AI model role

An AI model role is a named connection to an AI model, declared under
`platform.models` in `dogsled.yml`. A role names a provider, a model, and, for paid
providers, the environment variable that holds the key. Agentic models and entity graph
steps refer to a role by name, and `dogsled doctor` and `dogsled ai test` check roles.

For more information, see
[Embeddings and AI providers](../guides/embeddings-and-ai.md#declare-model-roles).

## Apache Ossie

Apache Ossie (incubating) is a vendor-neutral interchange format for semantic models.
`dogsled model ossie export` writes a project's sources, models, metrics, and
relationships to an Ossie document, and `dogsled model ossie import` turns an Ossie
document into Dogsled files.

For more information, see
[Semantic model](../guides/semantic-model.md#exchange-models-with-apache-ossie).

## API-backed source

An API-backed source is a source with `source_type: api_resource`, which lets queries
and models read an API resource as a table. Its `mode` decides when Dogsled calls the
API: `live` calls it on every query, `lazy` calls it the first time that a query needs
the rows and then reuses them, and `extract` never calls it and reads a table that a
pipeline loaded.

For more information, see
[Query data](../guides/query-data.md#query-an-api-as-a-table).

## Batch

A `BATCH` message is a protocol message that points to files of records instead of
carrying the records itself. `dogsled extract run --batch` writes batch files, in JSON
Lines or Parquet, for large extractions.

For more information, see the [protocol reference](protocol.md).

## Built-in Skills

Built-in Skills are instructions for coding agents that ship with Dogsled Core, such as
`dogsled-get-started`. The Dogsled Core plugin installs them in Claude Code and Codex.
They're separate from Project Skills, which belong to one project.

For more information, see the
[Dogsled Core plugin](../../plugins/dogsled-core/README.md).

## Coding agent

A coding agent is a tool, such as Claude Code or Codex, that reads and edits project
files and runs `dogsled` commands. A coding agent is separate from an AI executor,
which processes rows for an agentic model.

For more information, see [Project guide and skills](../guides/project-skills.md).

## Cursor

A cursor is the value that an incremental resource remembers between runs, such as the
highest `updated_at` that it has read, so that the next run asks the source only for
changes. Dogsled saves extraction cursors in the extraction state file. A sync keeps
its own cursor over the rows that it has sent.

For more information, see
[Run in production](../guides/run-in-production.md#extraction-cursors).

## Destination

A destination is where `dogsled load run` writes each stream: a table in a database or
warehouse, files that are local or in Amazon S3 or Google Cloud Storage, or a vector or
search store. The `destinations` section of `dogsled.yml` names destinations for
pipelines.

For more information, see [Load data](../guides/load-data.md).

## Dogsled Cloud

Dogsled Cloud is the hosted product built on Dogsled Core, where a project is called a
Blueprint. It runs the same project files and adds a web app, an AI assistant,
scheduling, background agents, access control, and audit. Dogsled Core validates the
fields that only Dogsled Cloud uses, such as `dogsled_managed` destinations, and
refuses to run anything that depends on them.

For more information, see [Dogsled Cloud and Dogsled Core](../guides/dogsled-cloud.md).

## Dogsled Core

Dogsled Core is the open-source project in this repository, licensed under Apache-2.0.
It provides the `dogsled` command line and library, published to npm as
`@bobsled-inc/dogsled`, and runs on your machine or in your CI system without a hosted
account.

For more information, see [Architecture](../architecture.md).

## Dogsled Explorer

Dogsled Explorer is a local web app for browsing the integration library, model
packages, pipelines, data in local DuckDB files, and the entity graph. It runs from a
source checkout, isn't part of the npm package, and listens only on a loopback address,
`127.0.0.1` by default.

For more information, see [Explorer](../guides/explorer.md).

## Embedding

An embedding is a vector of numbers that represents a piece of text.
`dogsled embed` runs between extraction and loading and adds a vector column for each
field that you configure. By default, the column has the field's name with an
`_embedding` suffix.

For more information, see
[Embeddings and AI providers](../guides/embeddings-and-ai.md#embed-records-while-loading).

## Entity

An entity is one real-world thing, such as a customer or a company, that the entity
graph resolves from records in several sources. Each entity has a profile and an
`entity_id` that stays the same across rebuilds. When entities merge, the oldest
`entity_id` survives, and the other IDs become aliases of it.

For more information, see [Entity graph](../guides/entity-graph.md).

## Entity graph

The entity graph resolves records from several sources into entities. It finds
candidate pairs, scores them, merges confident matches, queues uncertain ones for
review, and builds a profile for each entity. You read the results with SQL, a
generated TypeScript SDK, an HTTP API, or a Model Context Protocol (MCP) server.

For more information, see [Entity graph](../guides/entity-graph.md).

## Extraction

Extraction is reading records from a source system. `dogsled extract run` reads one or
more resources through their integration and writes protocol messages to standard
output.

For more information, see [Concepts](../concepts.md).

## Grain

A model's grain is the set of columns that identifies one of its rows, declared in the
model's `grain` field. Every model declares a grain.

For more information, see [Build models](../guides/build-models.md#sources-and-models).

## Incremental model

An incremental model has `materialization.type: incremental`. Each run updates its
table with the `merge`, `delete_insert`, or `append` strategy instead of rebuilding it.
Dogsled uses the model state file to tell the first run, which creates the table, from
later runs.

For more information, see [Build models](../guides/build-models.md#materializations).

## Integration

An integration is a file that describes how to connect to one system: its base URL or
connection details, authentication, retries, and rate limits. Extraction reads through
an integration, and models run through a model integration, whose `source_type` names
the warehouse. An integration refers to credentials by environment variable name and
never contains them.

For more information, see [Concepts](../concepts.md).

## Library integration

A library integration is a ready-made integration, with its resources, that ships with
Dogsled. You can run it without copying any files, or copy it into your project with
`dogsled integrations init`. A project file with the same name replaces the library
file.

For more information, see
[Use library integrations](../guides/use-library-integrations.md).

## Load strategy

A load strategy says how `dogsled load run` writes a stream: `append` inserts every
record, `merge` updates rows whose primary key already exists and inserts the rest, and
`full_refresh` replaces the table. The extractor sets each stream's strategy in its
`SCHEMA` message, and destinations, pipelines, resources, and command-line flags can
override it.

For more information, see [Load data](../guides/load-data.md#load-strategies).

## Materialization

A model's materialization says how Dogsled builds the model in the warehouse. Its
`materialization.type` is `view`, `table`, `incremental`, `ephemeral` (inlined into the
models that use it), `snapshot`, `dynamic_table` (Snowflake only), or `materialized_view` (Snowflake,
BigQuery, PostgreSQL, and Databricks).

For more information, see [Build models](../guides/build-models.md#materializations).

## Metric

A metric is a named aggregate over a model, declared in a `type: metric` file with an
`expression` such as `SUM(total_amount)`. Dogsled validates metrics and exports them
for other tools, but it doesn't compute them. The `METRIC` protocol message is
unrelated: it carries extraction counters on standard error.

For more information, see [Semantic model](../guides/semantic-model.md#metrics).

## Model

A model is a YAML file (`type: model`) that describes a table or view: what it reads,
its columns as SQL expressions, and its materialization. Dogsled compiles models to the
SQL dialect of the warehouse and runs them in the order of their references. A model
isn't an AI model, which an AI model role names.

For more information, see [Build models](../guides/build-models.md).

## Model Context Protocol (MCP)

The Model Context Protocol (MCP) is a protocol that servers use to offer tools to
clients such as AI applications. Dogsled can call an MCP server's tools as resources,
and `dogsled mcp serve` offers entity graph tools to MCP clients.

For more information, see [Extract from MCP servers](../guides/extract-from-mcp.md).

## Pipeline

A pipeline is a named entry under `pipelines` in `dogsled.yml`. An extract pipeline
names a source integration, its resources, and one or more destinations, and
`dogsled runner run` runs it. Pipelines with `type: models` or `type: entity-graph`
describe work for an orchestrator, which Dogsled Core validates but doesn't run.

For more information, see [Run pipelines](../guides/run-pipelines.md).

## Project guide

The Project guide is the `AGENTS.md` file at the root of a Dogsled project. It tells
coding agents what the data means, which tables to query, and which conventions to
follow. Dogsled validates it, and it grants no access to anything.

For more information, see [Project guide and skills](../guides/project-skills.md).

## Project Skills

Project Skills are Markdown files under `skills/`, one folder for each skill, that
teach coding agents one task in a project and can reference its models, resources,
actions, and pipelines. `dogsled skill validate` checks them, and
`dogsled skill configure` links them into the folders where Codex and Claude Code look
for skills.

For more information, see [Project guide and skills](../guides/project-skills.md).

## Protocol

The protocol is the newline-delimited JSON that connects extraction, embedding, and
loading. Data messages, such as `SCHEMA`, `RECORD`, `STATE`, and `BATCH`, go to
standard output, and control messages, such as `LOG` and `METRIC`, go to standard
error.

For more information, see the [protocol reference](protocol.md).

## Relationship

A relationship is a `type: relationship` file that says how two models join: the join
columns and a relationship type, such as `many_to_one`. Relationships are part of the
semantic model. The entity graph has its own relationships, between entities.

For more information, see [Semantic model](../guides/semantic-model.md#relationships).

## Resource

A resource is one thing to read from an integration: an API endpoint, a database
table, a file pattern, or an MCP tool. It describes how to call it, how to paginate,
which fields to keep and their types, and how to read only what changed. The loader
writes each stream that a resource produces to its own table.

For more information, see [Concepts](../concepts.md).

## Runner

The word _runner_ has two meanings:

- The `dogsled runner` command group checks the pipelines in `dogsled.yml` and runs one
  of them.
- A SQL runner module is a JavaScript file, passed with `--runner`, that runs SQL in
  your warehouse for commands such as `dogsled model seed load` and
  `dogsled entity-graph build`.

For more information, see [Run pipelines](../guides/run-pipelines.md) and
[Build models](../guides/build-models.md#seeds).

## Seed

A seed is a small CSV file that Dogsled loads as a table, such as a mapping or a
reference list, declared in a `type: seed` file. `dogsled model seed load` compiles the
seed to SQL and runs it through a SQL runner module.

For more information, see [Build models](../guides/build-models.md#seeds).

## Semantic model

A project's semantic model is what its data means: descriptions and `ai_context`, plus
metrics, relationships, verified queries, and entities. It isn't a separate file: it
lives in the source and model files and in the `metrics/`, `relationships/`, and
`vqs/` folders.

For more information, see [Semantic model](../guides/semantic-model.md).

## Source

The word _source_ has several meanings, depending on where it appears:

- A file in `sources/` (`type: source`, `spec_version: '0.2'`) declares a table that
  models read, or an API resource that queries read on demand.
- A `type: source` file with `spec_version: '2'` is an integration that lists one or
  more transports, such as HTTP and MCP connections.
- The `source_type` field of an integration names the kind of system, such as `api`,
  `local`, or `postgres`.
- The `source` field of a pipeline names the integration that the pipeline extracts
  from.
- The `source` field of a model names what the model reads, such as
  `warehouse.orders`.
- The `extract.source` field of a database resource names the table or SQL query to
  read.

For more information, see [Concepts](../concepts.md).

## Source type

The `source_type` field of an integration names the kind of system, such as `api`,
`local`, `s3`, `postgres`, or `snowflake`. In a model integration, it names the
warehouse that runs the models. In a file in `sources/`, `source_type` is
`warehouse_table` or `api_resource`.

For more information, see the [connector reference](connectors.md#source-types).

## Spec version

The `spec_version` field gives the format version of a project file. Each kind of file
has its own version: for example, integrations and resources use `'1'`, and sources
and models use `'0.2'`.

For more information, see the [project files reference](project-files.md).

## State

State is what Dogsled saves so that the next run continues where the last one stopped:
extraction cursors in `.extractor/state.json`, model state in
`.dogsled/model-spec/run-state.json`, agentic model checkpoints, and sync checkpoints.
A `STATE` protocol message reports where an extraction stopped.

For more information, see
[Run in production](../guides/run-in-production.md#keep-state-between-runs).

## Stream

A stream is a named sequence of records in the protocol, such as the records that one
resource produces. Each data message names its stream, and the loader writes each
stream to its own table or folder of files.

For more information, see the [protocol reference](protocol.md).

## Sync

A sync is a `type: sync` file that reads new rows from a table or view in cursor order,
maps each row to an action's inputs, and calls the action. It keeps a checkpoint under
`.dogsled/sync-state/`, and it runs only when you call `dogsled sync run`.

For more information, see
[Send data to other systems](../guides/syncs-and-actions.md#syncs).

## Verified query

A verified query is a `type: vq` file that pairs a question with SQL that's known to
answer it, and declares typed parameters. Coding agents use verified queries as worked
examples, and `dogsled vq` runs one by name.

For more information, see
[Semantic model](../guides/semantic-model.md#verified-queries).
