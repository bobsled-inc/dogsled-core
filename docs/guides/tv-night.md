# TV Night guided tutorial

In this tutorial, a coding agent guides you through a small data project that answers
"What should I watch next?" You connect to the TVmaze API, build an extract, transform,
and load (ETL) pipeline and semantic models, add Wikipedia context, and compare a
shortlist of shows with evidence for each one.

## Before you begin

- Install Dogsled in a project folder, as described in
  [Install Dogsled](../getting-started.md#install-dogsled).
- Install the Dogsled Core plugin in Claude Code or Codex. The plugin includes the
  `dogsled-tutorials` skill. For more information, see
  [Dogsled Core plugin](../../plugins/dogsled-core/README.md).
- Optional: For the AI chapter, have an account with a supported AI provider. TVmaze,
  Wikidata, and Wikipedia need no API key.

## Start the tutorial

In Claude Code or Codex, open your project folder and ask:

> Use the dogsled-tutorials skill for TV Night.

In Claude Code, you can also run `/dogsled-core:dogsled-tutorials`. The skill handles the
welcome, the setup, the chapter order, and the pauses for you to inspect results. During
setup, your agent runs commands like the following, so you don't need to run them first:

```bash
npx dogsled examples init tv-night
cd tv-night
npx dogsled onboarding render
```

If your agent doesn't have the skill, ask it to read the output of
`npx dogsled onboarding guide` and follow that guide. This fallback needs no plugin and
no local server. Installing the npm package alone doesn't register a skill with your
agent.

## What you build

The project starts empty, with no bundled records or finished models. Your agent helps
you fetch about 250 shows and their episodes from TVmaze, with cast details optional,
and load them into local tables. The tutorial has six chapters:

1. Connect to an API.
1. Build an ETL pipeline.
1. Build semantic models.
1. Query your data.
1. Query across sources.
1. Build an agentic transformation.

An optional exercise then matches your watchlist to TVmaze search results, to show how
Dogsled resolves records across sources.

Each chapter explains a Dogsled capability, shows the actual files and SQL, offers a
small choice, and pauses so that you can inspect the result. Your question is saved in
`data/tv-night/question.json` and shown on the tutorial page. The answer grows with the
chapters: a small catalog becomes a shortlist, and then recommendations with supported
explanations and checked identities. The chapters end with evidence for every show on
the shortlist and a recommendation query. An ended show isn't necessarily a concluded
story.

The query-across-sources chapter joins Wikipedia article rows from the API to your local
tables and shows cache receipts; the ETL chapter only loads data. Before you share
fetched data or adapted text, read the example's
[data licenses](../../packages/dogsled/examples/tv-night/DATA-LICENSES.md).

The agentic transformation chapter calls your AI provider and is optional; the other
chapters don't need it. At the start, your agent explains that the chapter uses tokens
from your own API account, which can incur charges. It asks for your consent and offers
a dollar cap. The chapter normally makes one call for each show on the shortlist, five at
most.

For the full walkthrough, see the
[TV Night README](../../packages/dogsled/examples/tv-night/README.md).

## Track your progress

The tutorial page is a local HTML file that shows your question, chapter progress, answer
history, working YAML and SQL files, model dependencies, and saved data previews. To check
your progress, run `npx dogsled onboarding status`. To refresh the page, run
`npx dogsled onboarding render`.

The page shows timestamped snapshots of each chapter's checks, not live database results.
Rendering doesn't run the checks again: to refresh a snapshot or retry a failed check,
run that chapter's check with `npx dogsled onboarding verify`. Completed checks and your
inspections stay recorded when files or data change. If an API call fails, the tutorial
doesn't fall back to packaged data.

After you inspect a result, tell your agent that you're ready. The agent records your
inspection with `dogsled onboarding review`.

Optional: To explore the data with SQL, start
[DuckDB UI](https://duckdb.org/docs/stable/core_extensions/ui.html) from your tutorial
project folder after you load data:

```bash
duckdb -ui .dogsled/dogsled.duckdb
```

The tutorial doesn't start or manage DuckDB UI. Close that database session before your
agent loads data or builds models, so that DuckDB doesn't lock the file. The page's
previews and the agent's queries are enough to complete the tutorial.

## Inspect the ontology

Chapter 3 also introduces an ontology for `Episode → Show → ProductionStatus`. It
explains why episode counts aren't show counts, and why "Ended" doesn't prove that a
story reaches a conclusion. Its mapping uses the existing warehouse source fields,
including `episodes.show_id` and `shows.id`.

Your agent adapts the
[ontology template](../../packages/dogsled/examples/tv-night/reference/context/tv-night.ontology.yml.txt)
and the
[mapping template](../../packages/dogsled/examples/tv-night/reference/context/tv-night.mapping.yml.txt)
with you in that chapter; the starter project doesn't include them. To inspect and
validate the ontology, run the following commands:

```bash
npx dogsled ontology describe tv_night --concept Episode --yaml
npx dogsled ontology validate --strict
```

These checks read only the definitions, so they need no database and no AI provider.

## How the tutorial engine works

TV Night and [Retail](retail.md) share the `onboarding` engine, which keeps progress,
saved checks, inspection history, and the offline chapter page. A project names its
tutorial in `data/tv-night/manifest.json` with `"tutorial": "tv-night"`. Commands find
the tutorial from that manifest. `--tutorial tv-night`, as in
`dogsled onboarding guide --tutorial tv-night`, selects it explicitly and must match the
project. The engine rejects progress that belongs to another tutorial. A manifest without
a `tutorial` field counts as TV Night, and the engine reads its saved progress without
resetting or rewriting it.

To add a built-in tutorial, implement `TutorialDefinition` and register it in
`packages/dogsled/src/runtime/onboarding/tutorials.ts`. Keep its lessons, SQL checks,
validation, and display settings in its own folder under
`packages/dogsled/src/runtime/onboarding/tutorials/`, and reuse the shared renderer,
browser controls, journal, safe file preview, and CLI reader. A chapter ID starts with a
lowercase letter and has at most 64 lowercase letters, digits, and hyphens. A project
manifest can only select a registered tutorial; it can't load tutorial code.

## What's next

- [Retail](retail.md): a guided tutorial with synthetic retail data.
- [Customer ontologies](customer-ontologies.md): describe business concepts and map them
  to your models.
- [Build models](build-models.md): build models in your own project.
