# Architecture

This page explains how Dogsled Core is built: its design principles, its packages, how
data and models move through it, where it keeps state, and where you can extend it.
It's for engineers and architects who want to understand the system before they read
the guides. For the parts of a project, such as integrations, sources, and models, see
[Concepts](concepts.md).

## Design principles

The following principles shape Dogsled Core:

- **A project is a folder of versioned files.** Integrations, resources, sources,
  models, pipelines, and instructions for coding agents are YAML and Markdown files,
  usually in a Git repository, so changes go through the same review as code. Dogsled
  finds each file by its `type` field or by the folder that it's in.
- **One package provides the command line and the library.** The
  `@bobsled-inc/dogsled` npm package installs the `dogsled` command and exports the
  same engine for host applications. It runs on your machine, in CI, or under an
  orchestrator, and it doesn't need a hosted service.
- **Stages exchange a line protocol.** Extraction, embedding, and loading pass
  newline-delimited JSON messages. Data messages, such as `SCHEMA`, `RECORD`, and
  `STATE`, go to standard output, and control messages, such as `LOG` and `METRIC`, go
  to standard error. Each stage is a separate command, so you can pipe the stages
  together, save an extraction to a file and load it later, or add an embedding stage
  between them.
- **Programs and coding agents can read the output.** Most commands print
  machine-readable output with the `--json` flag, and many switch to JSON on their own
  when standard output isn't a terminal or the `CI` environment variable is `1` or
  `true`. Most commands use four exit codes: `0` for success, `1` for a runtime
  failure, `2` for a validation failure, and `3` for detected drift. For the
  exceptions, see [Output and exit codes](concepts.md#output-and-exit-codes).
- **Drivers load only when a command needs them.** Dogsled imports a warehouse driver
  or an AI provider's SDK when a command first uses it. DuckDB and the clients for
  PostgreSQL, Amazon S3, and Google Cloud Storage install with Dogsled. Drivers for
  other warehouses and vector stores, such as `snowflake-sdk`, are optional: you
  install only the ones that your project uses.

## System overview

The following diagram shows how the `dogsled` command line connects a project's files
to the systems that it reads from and writes to:

```mermaid
flowchart LR
    F["Project files"] --> C["dogsled command line and library"]
    C --> SUB
    subgraph SUB["Subsystems"]
        X["Extract"]
        L["Load"]
        M["Model"]
        Q["Query"]
        G["Entity graph"]
        A["Embeddings and AI"]
    end
    S["Source systems: APIs, files, databases, MCP servers"] --> X
    S -.->|"API-backed sources"| Q
    X -->|"Protocol messages"| L
    L --> D["Destinations: warehouses, databases, files, vector stores"]
    M -->|"SQL"| D
    Q -->|"SQL"| D
    G -->|"SQL"| D
    A --> P["AI providers"]
```

The `dogsled` command line reads the project files and runs six subsystems:

- **Extract** reads APIs, files, databases, and Model Context Protocol (MCP) servers,
  and writes protocol messages.
- **Load** reads protocol messages and writes them to destinations: warehouses,
  databases, files, and vector stores.
- **Model** compiles models to SQL and runs the SQL in a warehouse.
- **Query** runs SQL against loaded tables, and fetches API-backed sources from their
  APIs when a query needs them.
- **Entity graph** resolves records into entities with SQL that runs in a warehouse.
- **Embeddings and AI** call AI providers, for example to embed text while loading or
  to find entity mentions in documents. Agentic models reach a provider through an AI
  executor.

You can use these subsystems separately. For example, a project can build models on
tables that another tool loads, with no extraction at all.

## Components

Dogsled Core is built from the TypeScript packages in the `packages/` folder. Only
`@bobsled-inc/dogsled` is published to npm. It holds the `dogsled` command line and
the library exports, implements commands such as `init`, `doctor`, `runner`,
`pipeline`, `source-query`, `vq`, `act`, `sync`, and `mcp serve`, and starts the
commands of the other packages. The other packages are private:
`@bobsled-inc/dogsled` embeds them through `bundleDependencies`, so you install a
single package.

The following table lists the embedded packages:

| Package                                                                   | Responsibility                                                                                                                                                                                                                   | Main commands                                            |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| [`@bobsled-inc/extractor`](../packages/extractor/README.md)               | Reads APIs, databases, files, documents, and MCP servers, and writes protocol messages.                                                                                                                                          | `extract`, and the `mcp` commands other than `mcp serve` |
| [`@bobsled-inc/loader`](../packages/loader/README.md)                     | Reads protocol messages and writes them to destinations. It also runs SQL against DuckDB and BigQuery.                                                                                                                           | `load`, `query`                                          |
| [`@bobsled-inc/embedder`](../packages/embedder/README.md)                 | Adds vector columns to protocol streams.                                                                                                                                                                                         | `embed`                                                  |
| [`@bobsled-inc/model-spec`](../packages/model-spec/README.md)             | Reads sources, models, seeds, and semantic definitions, orders models by their references, compiles them to SQL for each dialect, and runs them, including agentic models. It also converts Apache Ossie (incubating) documents. | `model`                                                  |
| [`@bobsled-inc/entity-graph`](../packages/entity-graph/README.md)         | Resolves records into entities, and handles review, survivorship, and the entity HTTP API.                                                                                                                                       | `entity-graph`, `activate`                               |
| [`@bobsled-inc/sdk-codegen`](../packages/sdk-codegen/README.md)           | Generates typed SDKs from the entity graph.                                                                                                                                                                                      | `sdk`                                                    |
| [`@bobsled-inc/integrations`](../packages/integrations/README.md)         | The library integrations and their actions, as YAML.                                                                                                                                                                             | `integrations`                                           |
| [`@bobsled-inc/models`](../packages/models/README.md)                     | Prebuilt model packages for library integrations.                                                                                                                                                                                | `model models`                                           |
| [`@bobsled-inc/ai`](../packages/ai/README.md)                             | Resolves AI model roles to providers, enforces cost budgets, and makes structured-generation and embedding calls.                                                                                                                | `ai test`, `embed`                                       |
| [`@bobsled-inc/skills`](../packages/skills/README.md)                     | The Built-in Skills catalog, and the parsers for Project Skills and the Project guide.                                                                                                                                           | `skill`, `onboarding`                                    |
| [`@bobsled-inc/document-parsers`](../packages/document-parsers/README.md) | Parses PDF, DOCX, PPTX, HTML, Markdown, text, and email documents into text chunks with stable IDs.                                                                                                                              | Used by `extract`                                        |
| [`@bobsled-inc/api-resource`](../packages/api-resource/README.md)         | Validates an API resource's inputs and builds its first HTTP request, without network access.                                                                                                                                    | Used by `extract`                                        |
| [`@bobsled-inc/connections`](../packages/connections/README.md)           | Integration schemas, resolution of environment variable references, and a SQL runner for each warehouse.                                                                                                                         | Used by `extract`, `load`, `model`, and `entity-graph`   |
| [`@bobsled-inc/project-index`](../packages/project-index/README.md)       | Finds project files and classifies each one by its `type` field or folder. Every loader of project files reads from this index.                                                                                                  | Used by every package that reads project files           |
| [`@bobsled-inc/protocol`](../packages/protocol/README.md)                 | Protocol message types, exit codes, the shared error type, and configuration contracts. It depends on no other Dogsled package.                                                                                                  | Used by most packages                                    |

The `dogsled` command starts each command in one of two ways:

- The `extract`, `load`, `embed`, `model`, and `entity-graph` command groups, the
  `query` and `activate` commands, and the `mcp` commands other than `mcp serve` run
  the command line of the package that owns them in a child Node.js process. The
  separate process keeps native drivers, such as DuckDB's, out of the main process.
  `dogsled model run` starts a child process from the `@bobsled-inc/dogsled` package
  instead, which adds support for API-backed sources and for models that read from
  several warehouses.
- Other commands, such as `init`, `doctor`, `runner`, `pipeline`, `vq`, `sync`, and
  `skill`, run in the `dogsled` process and import the packages that they need.
  `dogsled pipeline` and `dogsled runner run` start the extract stage, an optional
  embed stage, and the load stage as child processes and connect them with pipes.

Two parts of the repository aren't in the npm package.
[Dogsled Explorer](guides/explorer.md), a local web app in `apps/explorer`, runs from a
source checkout. The [Dogsled Core plugin](../plugins/dogsled-core/README.md) installs
the Built-in Skills in Claude Code and Codex, and it's released separately from the
command line.

## The data path

When you need a copy of the data, extraction and loading move it from a source system
to a destination. Each stage is a separate process that reads or writes protocol
messages:

1. `dogsled extract run` reads resources through their integration and writes
   `SCHEMA`, `RECORD`, and `STATE` messages to standard output. With `--batch`, it
   writes the records to files and sends `BATCH` messages that point to them instead.
1. `dogsled embed`, when you use it, reads those messages, adds a vector column for
   each field that you configure, and passes the other messages through.
1. `dogsled load run` reads the messages from standard input and writes each stream to
   a table or to files with the stream's load strategy. It then passes the `STATE`
   messages to standard output so that a scheduler can store them.

You can connect the stages with shell pipes, or let Dogsled connect them:

- `dogsled pipeline` runs an extraction, an optional embedding stage, and a load from
  command-line flags.
- `dogsled runner run` reads a named pipeline from `dogsled.yml` and runs it through
  the same code. A pipeline's `embed` block adds the embedding stage.

With several destinations, Dogsled runs one extraction into a temporary capture file,
loads each destination from that file, and saves API and warehouse cursors only after
every destination succeeds. It doesn't save the list of files that a file resource
reads, so the next run reads those files again. Dogsled has no scheduler: cron, a CI workflow, or an
orchestrator starts each run. For more information, see
[Run pipelines](guides/run-pipelines.md).

## The modeling path

Models don't depend on extraction. A source declares a table that already exists in a
warehouse, whether Dogsled or another tool loaded it, and a model reads sources and
other models through `source.ref`. When you run `dogsled model run`, Dogsled does the
following:

1. Reads the model integrations, sources, and models from the project files.
1. Orders the models by their references, so that each model runs after the models
   that it reads.
1. Compiles each model to SQL in the dialect of its model integration.
1. Runs the SQL in the warehouse and records each built model in the model state file.

`dogsled model compile` prints the SQL without running it. Models run on DuckDB,
PostgreSQL, Snowflake, BigQuery, Databricks, and ClickHouse, the warehouses that a
model integration can name. The SQL compiler also has MySQL, Redshift, and pgvector
dialects, which `dogsled model seed load` and the entity graph commands accept through
`--dialect`.

The model state file records each build. With it, an incremental model merges new
rows into its existing table, and a run stops with exit code `3` when a model's columns
or materialization changed in a way that Dogsled doesn't apply on its own. Without it,
Dogsled treats every model as new. A model can also join sources from different
warehouses: its `execution.engine` field names the integration that runs the join, and
Dogsled copies the other inputs there first. For more information, see
[Build models](guides/build-models.md).

### API-backed sources

A source can point at an API resource instead of a table, with
`source_type: api_resource`. Its `mode` decides when Dogsled calls the API:

- `live` fetches the API on every query and keeps nothing.
- `lazy` fetches the API the first time that a query needs the rows, stores them, and
  reuses them on later queries. Set `max_age` to fetch rows again after they reach
  that age.
- `extract` never calls the API. It reads the table that a pipeline loaded.

`dogsled source-query` runs SQL over these sources and stores `lazy` rows in the
destination that `.dogsled/config.yml` names: DuckDB, DuckLake, Snowflake, or
BigQuery. When `dogsled model run` builds a model that reads a `live` or `lazy`
source, it first fetches the rows into the DuckDB file that the model integration
uses. For more information, see
[Query data](guides/query-data.md#query-an-api-as-a-table).

### Agentic models

An agentic model (`model_kind: agentic`) is part of the same dependency graph. It
reads rows that SQL models prepared, splits them into assignments, and sends each
assignment to an AI executor. Dogsled checks every returned row against the columns
that the model declares, saves checkpoints so that a failed run can resume, and
publishes the accepted rows as a table that later SQL models can read. For more
information, see [Agentic models](guides/agentic-models.md).

## Semantic model and entity graph

The semantic model and the entity graph sit on top of the modeling path and read the
same project files and sources.

The semantic model has no separate file or service. Descriptions, `ai_context`, and
synonyms live in the source and model files, and metrics, relationships, and verified
queries live in their own files. Dogsled reads them with the models:

- `dogsled model validate` checks that each metric and relationship refers to models
  and columns that exist.
- `dogsled model compile --output DIR --include-metadata` writes the metrics,
  relationships, entity relationships, and verified queries as JSON files for other
  tools. Dogsled doesn't compute metrics itself.
- `dogsled model ossie export` and `dogsled model ossie import` exchange the semantic
  model with other tools in the Apache Ossie (incubating) format.
- `dogsled vq` runs a verified query by name and checks each parameter against its
  type.
- Coding agents read the same files directly.

The entity graph resolves records into entities. A resolution file under
`entity-graph/` names its inputs as sources, such as `warehouse.crm_contacts`, and
declares how to clean fields, find and score candidate pairs, and merge matches.
`dogsled entity-graph build` compiles these rules to SQL, runs the SQL through a SQL
runner module, and writes the entity tables to a schema that you choose. Applications
and agents read the entities in the following ways:

- With SQL, from the entity tables.
- With a typed TypeScript SDK that `dogsled sdk generate` writes into your project.
  The SDK doesn't connect to a database: your application supplies the code that runs
  its requests.
- From `dogsled entity-graph serve`, an HTTP API that's read-only by default and
  listens on 127.0.0.1.
- From `dogsled mcp serve`, which gives an MCP client tools to search, read, match,
  and explain entities over standard input and output.

`dogsled activate` sends entity records to other systems through actions. For more
information, see [Semantic model](guides/semantic-model.md) and
[Entity graph](guides/entity-graph.md).

## State

Dogsled saves state so that each run can continue where the last one stopped. By
default, it keeps most state in files in the project folder. The following table lists
each kind of state:

| State                     | Default location                                                                                                                        | What it holds                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Extraction cursors        | `.extractor/state.json`. The `state_dir` field in `extractor.yml` moves it.                                                             | The highest cursor value of each incremental stream, and the files that each file resource has read. |
| Model state               | `.dogsled/model-spec/run-state.json`                                                                                                    | Each model that `model run` built, with its materialization, columns, and last run time.             |
| Agentic model checkpoints | Local files in `.dogsled/model-spec/`, unless the `checkpoint_store` field in `model-spec.yml` names a warehouse or DuckDB integration. | The progress and accepted results of each agentic run.                                               |
| Sync checkpoints          | `.dogsled/sync-state/`, one folder for each sync                                                                                        | The cursor, a receipt for each row, and the rows that failed.                                        |
| OAuth refresh tokens      | `auth-state.json`, next to the extraction state file                                                                                    | Refresh tokens that a provider issues in place of the ones that Dogsled used.                        |

`dogsled extract run` saves extraction state only with `--advance-state`, and
`dogsled pipeline` and `dogsled runner run` save it for you. With one destination, the
extractor saves each resource's cursor when that resource's extraction finishes, even
if the load that follows fails, so a failed load can leave the saved cursor ahead of
the loaded data. There are two exceptions: a resource that copies files saves its state
only after the loader writes every file, and file sources in a run with an embed stage
save theirs only after every stage succeeds. With several destinations, Dogsled saves
API and warehouse cursors only after every destination loads. It doesn't save the list
of files that a file resource reads, so the next run reads those files again.

A new CI runner or container starts without these files. In production, copy the
extraction, model, and sync state to and from storage that outlives each run, mount
the state folders from such storage, or keep the extraction cursors in an HTTPS state
backend that you run, which `DOGSLED_STATE_BACKEND` names. Never cache, upload, or
commit `auth-state.json`, because it contains a credential. For more information, see
[Run in production](guides/run-in-production.md#keep-state-between-runs).

## Extension points

You can extend Dogsled in the following places:

- **Integrations and resources.** Describe a REST or GraphQL API, a file store, a
  database, or an MCP server in YAML. A new API or MCP server needs no code.
  `dogsled extract generate` drafts an integration from an OpenAPI document, and
  `dogsled extract mcp discover` drafts resources from an MCP server's tools. For more
  information, see [Extract from an API](guides/extract-from-an-api.md) and
  [Extract from MCP servers](guides/extract-from-mcp.md).
- **Library integrations and model packages.** You can run a library integration
  without copying any files. `dogsled integrations init` copies one into your project,
  where a file with the same name replaces the library file, and
  `dogsled model models install` copies a prebuilt model package. For more
  information, see [Use library integrations](guides/use-library-integrations.md).
- **Host applications.** The `@bobsled-inc/dogsled` package exports library entry
  points, such as `/pipeline` to run pipelines, `/manifest` to generate a pipeline
  manifest for an orchestrator, `/resources` and `/actions` for reads and writes
  during a request, `/model-spec/project` to run models, and `/agentic` to run agentic
  models with an executor that the host supplies. A host can also supply the embedding
  model (`provider: host`), and an orchestrator can add its own keys that start with
  `x-` or `dogsled_`. For more information, see the
  [library API notes](../packages/dogsled/docs/library-api.md) and
  [Dogsled Cloud and Dogsled Core](guides/dogsled-cloud.md).
- **AI executors.** An agentic model sends its assignments to an executor: a
  JavaScript module that exports `executeAgent(request)`, passed with
  `--agent-executor`, or the built-in `typesafe` executor for classification, which
  sends its requests to TypeSafe at `api.typesafe.ai`. Dogsled reaches an AI provider
  for an agentic model only through its executor. For more information, see
  [Agentic models](guides/agentic-models.md#executors).
- **SQL runner modules.** Commands such as `dogsled model seed load`,
  `dogsled model expect run`, and `dogsled entity-graph build` take `--runner`, the
  path to a small JavaScript module that runs SQL in your warehouse. For more
  information, see [Build models](guides/build-models.md#seeds).
- **Project guide and Project Skills.** A root `AGENTS.md` file and the skill files
  under `skills/` give coding agents instructions for the project. Dogsled validates
  them and links the skills into the folders where Codex and Claude Code look for
  them. It never runs a skill, and neither kind of file grants access to anything. For
  more information, see [Project guide and skills](guides/project-skills.md).

## Security boundaries

Dogsled runs in your environment, connects to the systems that you configure, and sends
no telemetry to the maintainers. Some features also download DuckDB extensions or local
MCP server packages at run time. Project files name credentials as environment
variables, extraction refuses plain-HTTP APIs and private addresses by default, and the
components that accept requests listen on loopback addresses unless you allow more.
Code that you supply, such as an AI executor or a SQL runner module, runs inside the
Dogsled process. For the data flows, credential rules, network controls, run-time
downloads, and supply-chain controls, see
[Security and data handling](security-and-data-handling.md).

## What's next

- [Concepts](concepts.md): the parts of a project and how they connect.
- [Protocol](reference/protocol.md): the messages that the stages exchange.
- [Run in production](guides/run-in-production.md): schedule runs and keep state
  between them.
- [Glossary](reference/glossary.md): short definitions of Dogsled terms.
