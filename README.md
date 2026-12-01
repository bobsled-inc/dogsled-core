<p align="center">
  <img src="apps/explorer/public/dogsled-logo.png" alt="Dogsled logo" width="72" height="72">
</p>

<h1 align="center">Dogsled Core</h1>

<p align="center">
  <strong>An open-source data engineering toolkit for you and your coding agent.</strong>
</p>

<p align="center">
  <a href="https://github.com/bobsled-inc/dogsled-core/actions/workflows/ci.yml"><img src="https://github.com/bobsled-inc/dogsled-core/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="https://www.npmjs.com/package/@bobsled-inc/dogsled"><img src="https://img.shields.io/npm/v/@bobsled-inc/dogsled.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
</p>

<p align="center">
  <a href="docs/getting-started.md">Get started</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="examples/README.md">Examples</a> ·
  <a href="docs/reference/cli.md">CLI reference</a> ·
  <a href="https://github.com/bobsled-inc/dogsled-core/releases">Releases</a>
</p>

Dogsled Core takes you from data to answers that people and coding agents can trust.
You build SQL models on the tables you already have, query APIs as tables when you
need them, resolve records into entities, and describe what every table and metric
means. When you need a scheduled copy of the data, Dogsled Core also extracts from
APIs, files, databases, and Model Context Protocol (MCP) servers, and loads into
DuckDB or your warehouse.

A Dogsled project is a folder of YAML and Markdown files in your repository. The files
define your models, sources, pipelines, metrics, relationships, verified queries, and
the instructions that coding agents follow. Because the project is code, every change
is reviewed like code, and your coding agent can read, change, validate, and run the
project with the same command-line interface (CLI) that you use. Dogsled Core runs on
your machine or in your CI system. It doesn't need a hosted account, and it doesn't
send telemetry to the maintainers.

Dogsled Core is pre-1.0: under `0.x` versions, a release with a breaking change
increases the minor version. CI tests it on Node.js 24 and Linux. For more information,
see [Compatibility and support](docs/reference/compatibility.md).

## Capabilities

The following table summarizes what Dogsled Core does and where each capability is
documented:

| Capability           | What you can do                                                                                                                                                                      | Learn more                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Model                | Build SQL models with views, tables, incremental models, seeds, tests, and lineage on the warehouses that you already use.                                                           | [Build models](docs/guides/build-models.md)               |
| Query                | Query DuckDB and BigQuery tables and API-backed sources with SQL, and run verified queries by name with typed parameters.                                                            | [Query data](docs/guides/query-data.md)                   |
| Semantic model       | Keep descriptions, AI context, metrics, relationships, and verified queries with the models, and exchange them in the [Apache Ossie (incubating)](https://ossie.apache.org/) format. | [Semantic model](docs/guides/semantic-model.md)           |
| Extract              | Read from 83 library integrations, REST APIs, files and documents, databases and warehouses, and MCP servers.                                                                        | [Extract data](docs/README.md#extract-data)               |
| Load                 | Write to DuckDB, DuckLake, PostgreSQL, Snowflake, BigQuery, Databricks, ClickHouse, MySQL, SQLite, vector and search stores, or files.                                               | [Load data](docs/guides/load-data.md)                     |
| Entity graph         | Resolve records from several sources into customers, companies, or other entities, and serve them through SQL, a typed SDK, an HTTP API, or an MCP server.                           | [Entity graph](docs/guides/entity-graph.md)               |
| Agentic models       | Send prepared rows to an AI executor, validate the rows that it returns, and store them as a table. A failed run can resume where it stopped.                                        | [Agentic models](docs/guides/agentic-models.md)           |
| Coding agent support | Give agents a Project guide and Project Skills, and automate the CLI with `--json` output and stable exit codes.                                                                     | [Project guide and skills](docs/guides/project-skills.md) |
| Production runs      | Schedule pipelines from GitHub Actions, systemd, or a container, and keep incremental state between runs.                                                                            | [Run in production](docs/guides/run-in-production.md)     |
| Dogsled Explorer     | Browse integrations, models, and pipelines in a local web app that runs from a source checkout.                                                                                      | [Explorer](docs/guides/explorer.md)                       |

Ordinary extraction, loading, and SQL modeling don't need an AI provider. A coding
agent that edits project files and an AI executor that processes rows are separate,
optional uses of AI.

## How it works

A project starts from the questions that you want to answer, not from copying data.
Models and their meaning sit on top of sources, and each source points at data where
it already lives:

```mermaid
flowchart LR
    T["Tables already in your warehouse"] --> S["Sources"]
    A["APIs, fetched when a query needs them"] --> S
    P["Pipelines, when you need a scheduled copy"] --> S
    S --> M["SQL models and their semantic definitions"]
    M --> Q["Queries from people, tools, and coding agents"]
```

Dogsled extracts and loads only when it has to:

- A model can read warehouse tables that another tool already loads.
- An API-backed source has a mode. The `lazy` mode fetches the API the first time a
  query needs it and reuses the rows, `live` fetches on every query, and `extract`
  reads a table that a pipeline keeps up to date.
- A pipeline runs a full extract and load when you need a scheduled copy.

The following model groups orders by customer and keeps its meaning next to its SQL
expressions. It reads the `warehouse.orders` source from the
[Get started](docs/getting-started.md) tutorial:

```yaml
spec_version: '0.2'
type: model
name: customer_revenue
description: Order count and total amount per customer.
ai_context:
  instructions: Use this model for questions about customer spend. Amounts are in US dollars.
grain: [customer]
source: { ref: warehouse.orders }
columns:
  - { name: customer, expr: customer, primary_key: true }
  - { name: order_count, expr: count(*) }
  - { name: total_amount, expr: sum(amount), description: Sum of order amounts. }
group_by: [customer]
materialization: { type: table }
```

Dogsled validates the model, compiles it to SQL for the configured database, and runs
it. People and coding agents read the descriptions and `ai_context` to decide which
model answers a question. For more information, see [Concepts](docs/concepts.md) and
[Architecture](docs/architecture.md).

## When to use Dogsled Core

- **Answer questions from the data you have.** Build models on warehouse tables that
  you already load, or on APIs that Dogsled fetches when a query needs them. Copy data
  only when you need a copy.
- **Keep transformations and business definitions together.** SQL expressions, metric
  definitions, and instructions for interpreting the data live in the same repository
  and go through the same review.
- **Work on data projects with a coding agent.** The agent gets the project files, the
  data context, and the validation commands that it needs to change a pipeline or a
  model safely.
- **Join the same customer across systems.** Resolve records from your CRM, billing,
  and support tools into one entity graph that you can query with SQL, a typed SDK, or
  an MCP server.
- **Use AI as a step in a pipeline.** Send rows to an AI executor, validate what comes
  back, and store the results as a table.

You can use modeling and extraction separately or together. For example, build models
on warehouse tables that another tool loads, and add a Dogsled pipeline later if you
need one. Dogsled Core has no built-in scheduler: run it from your terminal, your CI
system, cron, or an existing orchestrator.

## Quickstart

Dogsled Core requires Node.js 24 or later and npm. To install Dogsled in a new folder,
create a project, and check it, run the following commands:

```bash
mkdir dogsled-quickstart
cd dogsled-quickstart
npm init -y > /dev/null
npm install @bobsled-inc/dogsled
npx dogsled init shop --duckdb
cd shop
npx dogsled doctor
```

To load sample data, build a model, and query it, continue with
[Get started](docs/getting-started.md#add-some-data). The tutorial takes about 10
minutes and needs no account, API key, or warehouse. At the end, the
`customer_revenue` model returns the following result:

| customer | order_count | total_amount |
| -------- | ----------- | ------------ |
| linus    | 1           | 300          |
| ada      | 2           | 162.75       |
| grace    | 2           | 95.75        |

Installing Dogsled in each project keeps the Dogsled version and any warehouse drivers
with that project. Warehouse drivers are optional. For more information, see
[Install a warehouse driver](docs/guides/load-data.md#install-a-warehouse-driver).

## Security and privacy

Dogsled Core runs in your environment and connects to the sources, destinations, and
providers that you configure. It has no hosted control plane, and it doesn't send
telemetry to the maintainers. Project files reference credentials through
environment variables instead of storing them. Optional AI and embedding features send
selected data to AI providers and can incur charges from them. Some features also
download DuckDB extensions or local MCP server packages the first time that they run.
For more information, see
[Run-time downloads](docs/security-and-data-handling.md#run-time-downloads).

Releases are built and published from CI with npm trusted publishing and provenance.
Each GitHub release includes a CycloneDX software bill of materials (SBOM).

- [Security and data handling](docs/security-and-data-handling.md): data flows,
  credentials, network access, and supply-chain controls.
- [Security policy](SECURITY.md): supported versions and how to report a
  vulnerability privately.
- [Privacy](PRIVACY.md): what data can leave your environment, local state, and
  retention.

## Work with a coding agent

The [Dogsled Core plugin for Claude Code and Codex](plugins/dogsled-core/README.md)
gives your coding agent the Built-in Skills. After you install the plugin, open your
project folder in the agent and ask:

> Use dogsled-get-started to install Dogsled and set up my project.

The `dogsled-get-started` skill checks for Node.js 24 or later and installs Dogsled in
your project if needed. It then helps you add connections, sources, pipelines, and
models, validates the setup, and runs a first useful query.

### Guided tutorials

Two guided tutorials teach the same six capabilities: connect to a source, build an
extract-and-load pipeline, build semantic models, query your data, query across
sources, and try an agentic transformation. Choose the story that you prefer:

- **[TV Night](docs/guides/tv-night.md): "What should I watch next?"** Load shows from
  a public API, add Wikipedia context, and recommend what to watch. An optional
  chapter teaches entity resolution.
- **[Retail](docs/guides/retail.md): "Which products need attention?"** Combine sales
  and stock exports from a fictional home-goods retailer with customer reviews from a
  local API, and then use AI to classify support conversations. All data is synthetic.

To start a tutorial, open Claude Code or Codex in your project folder and ask for it
by name:

> Use the dogsled-tutorials skill for TV Night.

The agent creates a local HTML page that shows chapter progress, working files, model
lineage, and data previews, and it pauses for your choices. Public data needs no API
key. The optional AI chapter uses your own provider account and asks for consent
before it makes any calls. If the skill isn't available in your agent, ask the agent
to read and follow the output of `npx dogsled onboarding guide`.

## Documentation

- [Get started](docs/getting-started.md): load a CSV file and a public API into DuckDB
  and build your first model.
- [Concepts](docs/concepts.md) and [Architecture](docs/architecture.md): how a project
  fits together and how Dogsled is built.
- [Guides](docs/README.md#guides): extract, load, model, query, and run in production.
- [Reference](docs/README.md#reference): CLI, project files, connectors, environment
  variables, the protocol, and [compatibility](docs/reference/compatibility.md).
- [Examples](examples/README.md): runnable projects with fictional data.

## Community and support

- Ask questions, share ideas, and request connectors in
  [GitHub Discussions](https://github.com/bobsled-inc/dogsled-core/discussions).
- Report a reproducible bug in a
  [GitHub issue](https://github.com/bobsled-inc/dogsled-core/issues/new/choose).
- Report a vulnerability privately, as described in the [security policy](SECURITY.md).
- For supported versions, platforms, and warehouses, see
  [Compatibility and support](docs/reference/compatibility.md).
- For other ways to reach the maintainers, see [Support](SUPPORT.md).

## Contributing

Outside code contributions are limited to small fixes, and every commit needs a
Developer Certificate of Origin (DCO) sign-off. For the contribution policy,
development setup, and checks, see [Contributing to Dogsled](CONTRIBUTING.md). Everyone
who takes part in the project follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Dogsled Core is licensed under the [Apache License 2.0](LICENSE). For the policy on
the Dogsled name and logo, see [Trademarks](TRADEMARKS.md).
