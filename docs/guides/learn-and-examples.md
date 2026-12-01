# Tutorial and examples

Dogsled includes an interactive tutorial that runs in your terminal, and example
projects with fictional data. This page shows how to run the tutorial and where to find
the examples.

## Run the interactive tutorial

`dogsled learn` is a step-by-step tutorial in your terminal. It has 150 lessons in 19
sections, from the command-line basics through extraction, loading, models, verified
queries, entity resolution, and extraction from Model Context Protocol (MCP) servers.
Each lesson explains one step; when the step has a command, the tutorial runs it and
shows the result.

The tutorial uses sample data from this repository, so it runs from a source checkout.
You need [Node.js](https://nodejs.org/) 24 or later, [pnpm](https://pnpm.io/), and Git.
To clone the repository, build it, and start the tutorial, run the following commands:

```bash
git clone https://github.com/bobsled-inc/dogsled-core.git
cd dogsled-core
pnpm run setup
node packages/dogsled/bin/cli.mjs learn --cli "node $PWD/packages/dogsled/bin/cli.mjs"
```

`--cli` tells the tutorial how to run `dogsled`. Leave it out if `dogsled` is on your
`PATH`, or set the `DOGSLED_CLI` environment variable instead. The command also takes the
following options:

- `--list` shows every section and your progress.
- `--section` jumps to the first section whose name contains the text that you pass,
  such as `--section "Model Spec"`. `--goto` jumps to a lesson number, such as
  `--goto 25`.
- `--auto` moves to the next lesson after each lesson that succeeds, without waiting for
  you.
- `--reset` clears your progress.

The tutorial saves your progress in `.dogsled/tutor-lab/` at the root of the repository.
Most sections need no credentials. Sections that call live services, such as Linear or a
cloud warehouse, list the environment variables that they need. The tutorial skips those
lessons when the variables aren't set.

## Explore the example projects

The [`examples/`](../../examples/README.md) folder contains runnable projects with
fictional data. Each one has a README that walks through it, and most have an automated
check that CI runs. To run the check for one example, or the checks for all of them, run
one of the following commands from the repository root:

```bash
pnpm e2e:golden-path-quickstart
pnpm e2e
```

The npm package also includes four example projects, two of which are the guided
tutorials [TV Night](tv-night.md) and [Retail](retail.md). To list them and copy one
into a new folder, run the following commands:

```bash
dogsled examples list
dogsled examples init s3-documents-ingestion
```

The output of `dogsled examples list` is similar to the following:

```text
  demo (github, linear, notion, slack, warehouse)
  retail (local_files, retail_api, warehouse)
  s3-documents-ingestion (gcs_documents, s3_documents)
  tv-night

Scaffold with: dogsled examples init <name>
```

`examples init` copies the project into a folder with the example's name. To choose
another folder, pass `--dir`.

## What's next

- [TV Night](tv-night.md): a guided tutorial with a coding agent and public TV data.
- [Retail](retail.md): a guided tutorial with synthetic retail data.
- [Get started](../getting-started.md): build a project from the beginning.
