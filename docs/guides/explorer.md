# Dogsled Explorer

Dogsled Explorer is a local web app for browsing what Dogsled can do: the integration
library, prebuilt model packages, a pipeline builder that exports `dogsled.yml`, a
terminal that runs `dogsled` commands, previews of local DuckDB files, and the entity
graph. This page shows how to start Explorer and what each of its pages does.

Explorer isn't part of the npm package; it runs from a source checkout of this
repository. It listens only on a loopback address, `127.0.0.1` by default.

> [!WARNING]
> Explorer has no sign-in, and its terminal runs `dogsled` commands on your machine.
> Don't expose it to a network.

## Before you begin

Install [Node.js](https://nodejs.org/) 24 or later, [pnpm](https://pnpm.io/), and Git.

## Start Explorer

To clone the repository, install its dependencies, build its packages, and start
Explorer, run the following commands:

```bash
git clone https://github.com/bobsled-inc/dogsled-core.git
cd dogsled-core
pnpm run setup
pnpm --filter @bobsled-inc/explorer dev
```

The output is similar to the following:

```text
...
- Local:        http://127.0.0.1:3333
```

Open <http://127.0.0.1:3333>. If port 3333 is in use, Explorer starts on the next free
port and prints its address. To choose a port, pass it after `--`:

```bash
pnpm --filter @bobsled-inc/explorer dev -- --port 4000
```

## Pages

The following table lists Explorer's pages:

| Page                                  | What it shows                                                                                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                                   | The dashboard: counts of integrations, resources, and model packages, and links to common tasks.                                                    |
| `/integrations`, `/integrations/NAME` | The integration library, and each integration's resources, fields, and authentication setup.                                                        |
| `/models`, `/models/PACKAGE`          | Prebuilt model packages with their staging models, marts, and metrics.                                                                              |
| `/modeling`                           | A guide to the model file format and `model-spec.yml`.                                                                                              |
| `/learn`                              | Lessons about Dogsled concepts, with commands to run and SQL to inspect.                                                                            |
| `/journeys`                           | Guided tours that connect the pages into one workflow.                                                                                              |
| `/pipelines/new`                      | A step-by-step pipeline builder. `/pipelines/new/export` shows the resulting files.                                                                 |
| `/operate/connections`                | Destination connections that the pipeline builder can reuse. Explorer keeps their settings in your browser, and their secrets only for the session. |
| `/operate/data`                       | Previews of tables in local DuckDB files. `/data` redirects here.                                                                                   |
| `/terminal`                           | Runs `dogsled` commands and keeps a run history, which `/runs` opens.                                                                               |
| `/agent`                              | A chat assistant that answers questions about Dogsled. It runs the `claude` command-line tool, which must be installed on your machine.             |
| `/entity-graph`                       | The entity graph overview, with design, resolve, and data views.                                                                                    |
| `/demo/shop`                          | A demo shop project: its data, models, lineage, metrics, verified queries, and relationships.                                                       |
| `/demo/entity-resolution-sdk`         | A demo of entity resolution across sources with the typed SDK.                                                                                      |
| `/setup`                              | The setup wizard. For more information, see [Set up a project and check its health](setup-and-doctor.md).                                           |
| `/docs`                               | Built-in help for Explorer's pages and common `dogsled` commands.                                                                                   |

## What's next

- [Set up a project and check its health](setup-and-doctor.md): the commands behind the
  setup wizard.
- [Run pipelines](run-pipelines.md): run the pipelines that the pipeline builder exports.
- [Tutorial and examples](learn-and-examples.md): the terminal tutorial and example
  projects.
