# Dogsled Explorer

Dogsled Explorer is a local web app for exploring, configuring, and demonstrating the
[Dogsled](../../README.md) toolkit. You can browse integrations and model packages,
build pipelines, run `dogsled` commands, preview local data, and work through the
entity graph demo. This page describes the app for contributors. For how to start
Explorer and what each page does, see the [Explorer guide](../../docs/guides/explorer.md).

Explorer runs from a source checkout of this repository and isn't part of the npm
package. It listens only on a loopback address and has no sign-in, so don't expose it
to a network.

## Before you begin

Install the following tools:

- Node.js 24 or later.
- pnpm.
- Optional: the `claude` command-line tool, which only the Agent page needs.

## Run Explorer from source

To install dependencies, build every package, and start Explorer, run the following
commands from the repository root:

```bash
# From the monorepo root
pnpm run setup          # Install deps + build all packages
pnpm --filter @bobsled-inc/explorer dev   # Prefers http://127.0.0.1:3333
```

Explorer reads integration and model data from the workspace packages. It needs no
database, cloud service, or API key.

The dev server listens on `127.0.0.1` and prefers port 3333. If that port is in use,
it starts on the next open port and prints the address. It refuses a hostname that
isn't a loopback address. To choose a port, pass it after `--`:

```bash
pnpm --filter @bobsled-inc/explorer dev -- --port 4000
```

## Pages

The sidebar groups the pages into Explore, Operate, Entity graph, and demo sections.
When you add a page, add a section for it here.

### Dashboard (`/`)

The dashboard is the launchpad. It shows counts from the catalogs, quick actions that
open Integrations, Learn, the pipeline builder, Terminal, and Data, Dogsled's
capabilities, the integrations by category, the nine load destinations, and popular
integrations.

### Integrations (`/integrations`)

This page lists the integration library, with search by name or tag, a category
filter, a type filter for API, database, and Model Context Protocol (MCP) integrations,
and badges on integrations that have a model package.

### Integration detail (`/integrations/[name]`)

This page shows one integration: its authentication setup, transport, model package
link, and a card for each resource with its endpoint or MCP tool, inputs, output
fields, pagination, incremental cursor, and badges. `/integrations/[name]/setup` shows
the integration's setup guide.

### Models (`/models`)

This page lists the prebuilt model packages. Each card shows a package's description,
its counts of sources, staging models, and marts, and its tags.

### Model detail (`/models/[name]`)

This page shows one model package, with Overview, Sources, Staging, Marts, Lineage,
and Files tabs, and a link to the integration that feeds it.

### Modeling (`/modeling`)

This page is a guide to the model file format and `model-spec.yml`.

### Learn (`/learn`, `/learn/[module]`)

These pages hold lessons about Dogsled concepts, with commands to run and SQL to
inspect.

### Guides (`/journeys`, `/journeys/[id]`)

These pages hold guided product tours that connect the pages into one workflow, with
steps, page links, and command previews.

### Pipeline builder (`/pipelines/new`)

This page is a six-step wizard that configures an extract and load pipeline:

1. **Preset:** SaaS Analytics, Customer Ops, Revenue Ops, Product Delivery, or Custom.
1. **Sources:** the integrations, prefilled from the preset.
1. **Resources:** the resources of each integration.
1. **Destination:** DuckDB, BigQuery, Snowflake, PostgreSQL, ClickHouse, Turbopuffer,
   local files, S3, or GCS, with the settings for each.
1. **Schedule:** hourly, every 4 hours, daily, weekly, or a custom value.
1. **Review:** the generated `dogsled.yml`, with links to the export page and the
   terminal.

### Export (`/pipelines/new/export`)

This page shows the pipeline as a `dogsled.yml` file or as CLI commands. When you open
it from the pipeline builder, it shows that configuration; otherwise it shows a demo
configuration. Its terminal action runs every selected integration in sequence.

### Connections (`/operate/connections`)

This page holds destination connections that the pipeline builder can reuse. Explorer
keeps their settings in the browser's local storage and their secrets in session
storage, so secrets last only for the browser session.

### Data (`/operate/data`)

This page previews local DuckDB files. It has a configurable database path,
**Show tables** and **Table sizes** queries, a SQL editor that runs with Ctrl+Enter,
and a results table. `/data` redirects here.

### Terminal (`/terminal`)

This page runs `dogsled` commands and streams their output with Server-Sent Events. It
has eight quick commands, colors log lines by level, formats `METRIC` messages, keeps
a command history that the up and down arrows recall, and can stop a command. Its
**History** tab lists earlier runs, re-runs them, and opens the DuckDB file that a run
wrote; `/runs` opens this tab. Explorer adds the `dogsled` prefix, so you type, for
example, `integrations list --type api`.

### Agent (`/agent`)

This page is a chat assistant for questions about Dogsled. It runs your local `claude`
command-line tool, which must be on your `PATH`; to install it, run
`npm install -g @anthropic-ai/claude-code`. Explorer builds the assistant's system
prompt from the integration and model catalogs the first time it's needed and reuses
it until the server restarts.

### Entity graph (`/entity-graph`)

The entity graph demo has four views:

- `/entity-graph`: the overview, with saved specs and recent runs.
- `/entity-graph/design`: write the entity, inputs, standardization, blocking,
  scoring, thresholds, and review YAML.
- `/entity-graph/resolve`: run the demo pipeline, work through the review queue, and
  browse clusters. `/entity-graph/resolve/clusters/[id]` shows one cluster.
- `/entity-graph/data`: query the entity graph tables.

### Demos (`/demo/shop`, `/demo/entity-resolution-sdk`)

These pages hold a demo shop project, with its data, models, lineage, metrics,
verified queries, and relationships, and a demo of entity resolution across sources
with the typed SDK.

### Setup wizard (`/setup`)

This page sets up a pipeline through a chat. It calls `dogsled setup describe` and
`dogsled setup recommend` when the CLI is available and falls back to built-in
presets otherwise. You describe a goal, get a preset, choose a destination and a
schedule, and review a summary with next steps.

### Docs (`/docs`)

This page has in-app help for Explorer's pages, its API routes, and common `dogsled`
commands.

## Architecture

Explorer is a Next.js 15 app. It reads integration and model data from workspace
packages and runs `dogsled` CLI subprocesses for commands. The following diagram shows
what the app calls:

```mermaid
flowchart LR
    B["Browser"] --> A["Next.js app"]
    A --> I["@bobsled-inc/integrations<br/>YAML catalog"]
    A --> M["@bobsled-inc/models<br/>model packages"]
    A --> D["dogsled CLI subprocess<br/>commands, queries, setup"]
    A --> C["claude CLI subprocess<br/>agent chat"]
```

The app reads the integration catalog and the model packages from the workspace
packages. It runs the `dogsled` CLI for commands, queries, and setup, and the `claude`
CLI for the agent chat.

### API routes

The following table lists the API routes:

| Route                             | Method  | Purpose                                                      |
| --------------------------------- | ------- | ------------------------------------------------------------ |
| `/api/integrations`               | GET     | List integrations with search, category, and type filters    |
| `/api/integrations/[name]`        | GET     | Integration detail with all resources and model package link |
| `/api/models`                     | GET     | List model packages                                          |
| `/api/models/[name]`              | GET     | Model package detail and integration link                    |
| `/api/command`                    | POST    | Run an allowed `dogsled` command and stream the output       |
| `/api/query`                      | POST    | Run SQL against a local DuckDB file                          |
| `/api/connections/test`           | POST    | Test a destination connection                                |
| `/api/pipelines/validate`         | POST    | Validate a pipeline configuration from the builder           |
| `/api/setup/describe`             | GET     | Setup catalog from the `dogsled` CLI                         |
| `/api/setup/recommend`            | POST    | Recommend a pipeline for a goal                              |
| `/api/agent`                      | POST    | Chat with the Claude Code agent and stream the reply         |
| `/api/learn/credentials`          | GET     | Credentials that a lesson needs                              |
| `/api/learn/entity-graph/table`   | GET     | Read an entity graph table for a lesson                      |
| `/api/entity-graph/specs`         | GET     | List the entity graph demo specs                             |
| `/api/entity-graph/specs/[name]`  | GET/PUT | Read or update an entity graph YAML spec                     |
| `/api/entity-graph/run`           | POST    | Seed and run the demo entity graph pipeline, and stream it   |
| `/api/entity-graph/runs`          | GET     | Read recent entity graph runs                                |
| `/api/entity-graph/workspace`     | GET     | Report whether the entity graph workspace is ready           |
| `/api/entity-graph/queue`         | GET     | Load the live review queue                                   |
| `/api/entity-graph/clusters`      | GET     | Summarize resolved clusters                                  |
| `/api/entity-graph/clusters/[id]` | GET     | Load one cluster's detail view                               |
| `/api/entity-graph/decide`        | POST    | Save a review decision through the entity graph              |
| `/api/entity-graph/agent-review`  | POST    | Run the bounded agent review flow                            |
| `/api/entity-graph/assistant`     | POST    | Chat with the entity graph assistant                         |
| `/api/entity-graph/insights`      | GET     | Load entity graph insight cards                              |
| `/api/entity-graph/query`         | POST    | Run a query against the entity graph tables                  |

### Design decisions

Explorer follows these design decisions:

- **No database:** All data comes from the YAML specs in the repository or from
  `dogsled` CLI subprocesses.
- **Server-Sent Events:** Command runs and agent chat stream their results.
- **Warm caches:** The integration and model libraries cache parsed YAML until the
  server restarts. To pick up edited YAML, restart the server.
- **Command allowlist:** The API runs only allowed `dogsled` subcommands.
- **Catalog-based system prompt:** The agent's system prompt comes from the catalog
  data, built once per server process.
- **Sequential terminal batches:** Explorer can stream several `dogsled` commands one
  after another for pipelines with several sources.

## Development

To develop Explorer, run the following commands from the repository root. Build the
workspace packages first in a fresh worktree.

```bash
pnpm --filter @bobsled-inc/explorer dev        # Dev server with hot reload, prefers 3333
pnpm --filter @bobsled-inc/explorer build      # Production build
pnpm --filter @bobsled-inc/explorer typecheck   # Type checking
pnpm --filter @bobsled-inc/explorer lint        # Linting
pnpm --filter @bobsled-inc/explorer test:unit   # Unit tests
```

## Related documentation

- [Explorer](../../docs/guides/explorer.md): start Explorer and use each page.
- [Set up a project and check its health](../../docs/guides/setup-and-doctor.md): the
  commands behind the setup wizard.
