# Dogsled Core documentation

Dogsled Core is an open-source data engineering toolkit for you and your coding agent.
This documentation covers installing Dogsled, building a project, and running it in
production. If you're new to Dogsled, start with [Get started](getting-started.md).

The guides and reference pages write commands as `dogsled`. If you installed Dogsled in
a project folder, as Get started does, run them as `npx dogsled` in that folder or in a
folder inside it. Elsewhere, npx resolves `dogsled` to an unrelated npm package with the same name. To
make npx use only a local installation, run `npx --no-install dogsled`.

## Start here

- [Get started](getting-started.md): install Dogsled, load a CSV file and a public API
  into DuckDB, and build your first model.
- [Concepts](concepts.md): integrations, resources, the protocol, destinations, state,
  pipelines, sources, and models.
- [Architecture](architecture.md): how Dogsled is built and how data moves through it.
- Guided tutorials with a coding agent: [TV Night](guides/tv-night.md) and
  [Retail](guides/retail.md).
- [Tutorial and examples](guides/learn-and-examples.md): the `dogsled learn` tutorial and
  the example projects.
- [Examples](../examples/README.md): runnable projects with fictional data.

## Guides

The guides describe how to complete one task each. Most of them build on the `shop`
project from Get started.

### Model and query

- [Build models](guides/build-models.md): SQL models, materializations, seeds, tests,
  and lineage.
- [Query data](guides/query-data.md): SQL, API-backed sources, and verified queries.
- [Semantic model](guides/semantic-model.md): descriptions and AI context, metrics,
  relationships, verified queries, and Apache Ossie (incubating).
- [Customer ontologies](guides/customer-ontologies.md): describe business concepts
  and map them to your semantic model.
- [Entity graph](guides/entity-graph.md): resolve records into entities and serve
  them.
- [Agentic models](guides/agentic-models.md): typed results from an AI executor, with
  resumable runs.
- [Embeddings and AI providers](guides/embeddings-and-ai.md): AI model roles, provider
  checks, and embeddings.

### Extract data

- [Extract from an API](guides/extract-from-an-api.md): authentication, pagination,
  and incremental loads for a REST API.
- [Use library integrations](guides/use-library-integrations.md): run, customize, or
  generate one of the ready-made integrations.
- [Extract from files](guides/extract-from-files.md): CSV, JSON Lines, Parquet,
  documents, and copies of any file, locally or in cloud storage.
- [Extract from databases](guides/extract-from-databases.md): PostgreSQL, MySQL,
  Snowflake, BigQuery, and other databases.
- [Extract from MCP servers](guides/extract-from-mcp.md): call Model Context Protocol
  (MCP) tools as resources.
- [Extract from paid APIs](guides/billable-extracts.md): plans and cost estimates for
  APIs that charge per request.

### Load and run

- [Load data](guides/load-data.md): destinations, load strategies, and checks.
- [Run pipelines](guides/run-pipelines.md): declare pipelines in `dogsled.yml`, fan
  out to several destinations, and schedule runs.
- [Run in production](guides/run-in-production.md): GitHub Actions, systemd, and
  containers; credentials; incremental state; and alerts.
- [Set up a project and check its health](guides/setup-and-doctor.md): the `setup` and
  `doctor` commands.

### Work with agents and other systems

- [Project guide and skills](guides/project-skills.md): the `AGENTS.md` Project guide
  and Project Skills.
- [Send data to other systems](guides/syncs-and-actions.md): actions and syncs.
- [Dogsled Explorer](guides/explorer.md): the local web app.
- [Dogsled Cloud and Dogsled Core](guides/dogsled-cloud.md): project fields that only
  Dogsled Cloud reads.

## Reference

- [CLI reference](reference/cli.md): every command and flag.
- [Project files](reference/project-files.md): each kind of project file and its main
  fields.
- [Model Spec reference](../packages/model-spec/README.md): the complete field reference
  for sources, models, columns, and seeds.
- [Connectors](reference/connectors.md): integrations, source types, destinations, and
  warehouses.
- [Compatibility and support](reference/compatibility.md): runtimes, supported
  warehouses by capability, versioning, and support.
- [Environment variables](reference/environment-variables.md): variables that change
  how Dogsled runs.
- [Protocol](reference/protocol.md): the messages between extraction and loading.
- [Host-supplied embeddings](reference/host-embeddings.md): the endpoint that a host
  application provides for `provider: host`.
- [Vector column labels](reference/vector-column-labels.md): how a host application
  gives each vector column one exact embedding model.
- [Vector column moves](reference/vector-column-moves.md): how a host application moves a
  labelled vector column to another embedding model.
- [Glossary](reference/glossary.md): Dogsled terms and where each is explained.

### In-depth guides and reference

The following pages cover individual subsystems in more detail than the guides. They're
written for operators, integrators, and coding agents.

- Models:
  [profile a table](../packages/model-spec/docs/profiler-quickstart.md),
  [model profiler user guide](../packages/model-spec/docs/profiler-user-guide.md),
  [materializations reference](../packages/model-spec/docs/materializations-reference.md),
  [data tests and contracts](reference/advanced/data-tests-and-contracts.md),
  [trace model lineage](../packages/model-spec/docs/lineage-quickstart.md), and
  [model lineage](reference/advanced/lineage-guide.md).
- Agentic models:
  [agentic model fields](reference/advanced/agentic-model-reference.md),
  [operating agentic models](reference/advanced/agentic-model-operations.md), and
  [classify rows with Jev](../packages/model-spec/docs/jev-classification.md).
- Semantic interchange:
  [import and export Ossie semantic models](../packages/model-spec/docs/ossie-interchange.md)
  and [migrate a raw Ossie document](../packages/model-spec/docs/ossie.md).
- Extraction:
  [incremental cursors](../packages/extractor/docs/incremental-cursors-reference.md) and
  [extract a private CSV file from Vercel Blob](../packages/extractor/docs/private-vercel-blob-csv.md).
- Publishing across warehouses:
  [cookbook](reference/advanced/cross-warehouse-cookbook.md),
  [data flow and residency](reference/advanced/cross-warehouse-data-flow.md), and
  [limitations](reference/advanced/cross-warehouse-limitations.md).
- Entity graph:
  [authoring](reference/advanced/entity-graph-authoring-guide.md),
  [workflow diagrams](reference/advanced/entity-graph-workflow-diagrams.md),
  [stable entity IDs](reference/advanced/entity-graph-stable-entity-ids.md),
  [column lineage](reference/advanced/entity-graph-lineage-guide.md),
  [external reviewers](reference/advanced/entity-graph-reviewer-contract.md),
  [mention extraction](reference/advanced/mention-extraction.md),
  [relationship extraction](reference/advanced/relationship-extraction.md),
  [typed SDK generation](reference/advanced/sdk-codegen.md),
  [MCP document reads](reference/advanced/mcp-read-source.md), and
  [Claude Code routines](reference/advanced/claude-code-routines-entity-graph.md).
- Staging: [private Blob CSV to Snowflake](reference/advanced/private-blob-snowflake-staging.md).
- Upgrades: [bundler-safe project validation](migrations/2026-08-28-bundler-safe-project-validation.md), [pipeline manifest version 8](migrations/2026-12-10-pipeline-manifest-version-8.md).

### Programmatic APIs

To embed Dogsled in a host application, see the following pages:

- [Library API](../packages/dogsled/docs/library-api.md): the main entry points that
  the `@bobsled-inc/dogsled` package exports.
- [Source query API](../packages/dogsled/docs/source-query-programmatic-api.md): query
  API-backed sources from code.
- [Model Spec programmatic API](../packages/model-spec/docs/programmatic-api.md):
  compile, run, validate, and test models from code.

The [programmatic edit API](../packages/model-spec/docs/programmatic-edit-api.md) makes
targeted edits to model YAML files. It's part of the `@bobsled-inc/model-spec` workspace
package, and the published `@bobsled-inc/dogsled` package doesn't export it.

## Security and privacy

- [Security and data handling](security-and-data-handling.md): data flows,
  credentials, network access, and supply-chain controls.
- [Security policy](../SECURITY.md): supported versions and how to report a
  vulnerability.
- [Privacy](../PRIVACY.md): what data can leave your environment, local state, and
  retention.
- [Installed dependency security](dependency-security.md): what `npm audit` reports and
  how the maintainers review advisories.

## Project

- [Contributing](../CONTRIBUTING.md): the contribution policy, development setup, and
  checks.
- [Documentation style guide](documentation-style.md): how to write and change these
  pages.
- [Cutting a release](releases.md): versioning and package publication.
- [Privacy guard](privacy-guard.md): the check that keeps private data out of the
  repository.
- [Support](../SUPPORT.md), [Code of Conduct](../CODE_OF_CONDUCT.md),
  [Changelog](../CHANGELOG.md), and [Trademarks](../TRADEMARKS.md).
