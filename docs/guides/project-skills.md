# Project guide and skills

Coding agents, such as Claude Code and Codex, work better in a project when they know
what the data means and how to use it. This guide shows how to give them that
knowledge in a Project guide and Project Skills, and how to make the skills visible to
them.

A Dogsled project carries that knowledge in two kinds of Markdown files:

- The **Project guide**, a root `AGENTS.md` file: what the data means, which tables to
  query, vocabulary, and conventions.
- **Project Skills**, files under `skills/NAME/SKILL.md`: instructions for one task,
  with references to the models, resources, actions, and pipelines that the task uses.

Dogsled validates both, links skills into the folders where coding agents look for
them, and reports problems in `dogsled doctor`. It never runs a skill, and neither
file grants access to anything.

A coding agent edits the files in your project. It isn't the AI executor that
processes rows in an agentic model. For more information about AI executors, see
[Executors](agentic-models.md#executors).

## Before you begin

Complete [Build models](build-models.md). The examples continue its `shop` project.

## Write a Project guide

To give coding agents a guide to the `shop` data, create `AGENTS.md` in the project
folder:

```markdown
---
description: What the shop data means and how to query it.
---

# Shop analytics

## About this data

Fictional orders from a small online shop, loaded from CSV files.

## Queryable data

- `analytics.customer_revenue`: order count and total amount per customer.
- `analytics.daily_revenue`: revenue per order day.

## Conventions

- Amounts are in US dollars. Timestamps are UTC.
```

The front matter is optional, and Dogsled uses its `description` for discovery. The
suggested headings are About this data, Queryable data, Vocabulary, Conventions, and
Caveats. Write only facts that the project supports, and never include credentials or
private data. The file must be valid UTF-8 and at most 32 KiB.

## Write a skill

To add a skill for revenue questions, create `skills/revenue-questions/SKILL.md`:

```markdown
---
name: revenue-questions
description: Answer questions about revenue per customer or per day.
triggers:
  - revenue by customer
  - daily revenue
references:
  - kind: model
    name: customer_revenue
  - kind: model
    name: daily_revenue
---

# Revenue questions

Use `customer_revenue` for totals per customer and `daily_revenue` for trends.
Both count revenue before refunds.
```

The front matter takes the following fields:

- `name` (required): lower-case kebab-case, up to 64 characters. Two skills can't
  share a name.
- `description` (required): up to 1024 characters.
- `triggers`: up to 20 short phrases that help an agent pick the skill.
- `references`: up to 100 links to a `model`, `resource`, `action`, or `pipeline` in
  the same project. Dogsled checks that each one exists.
- `license`, `compatibility`, `metadata`, and `allowed-tools`. The `allowed-tools`
  field only describes tools, and it grants nothing.

A skill folder can also contain scripts, references, and other files. Dogsled lists
them with their hashes but never runs them. A Markdown file elsewhere in the project
becomes a skill when its front matter has `type: skill`.

## Validate and inspect

To validate the Project guide and the skills, and then list the skills, run the
following commands:

```bash
dogsled skill validate
dogsled skill list
```

The output is similar to the following:

```text
✓ 1 Project Skill valid.
✓ Project guide AGENTS.md valid.
Name               Description                                              Hash                                                              Path
...
revenue-questions  Answer questions about revenue per customer or per day.  17f0bb761e46f5c10d119a4590e89603dbd91f4a87958711cbda7660145faca5  skills/revenue-questions/SKILL.md
```

To print one skill in full, run `dogsled skill show revenue-questions`. Validation
errors, such as a reference to a model that doesn't exist, exit with code 2. To
validate skills in a repository whose root `AGENTS.md` isn't a Project guide, pass
`--no-guide`.

## Make skills visible to coding agents

To link the skills into the folders where Codex and Claude Code look for them, run
`dogsled skill configure`:

```bash
dogsled skill configure
```

The output is similar to the following:

```text
codex   revenue-questions  link  created  .agents/skills/revenue-questions
claude  revenue-questions  link  created  .claude/skills/revenue-questions
```

The command creates a relative link to each skill in `.agents/skills/` for Codex and
in `.claude/skills/` for Claude Code. Commit the links. The command never replaces a
file or folder that it didn't create, and running it again changes nothing. Where
symbolic links aren't available, pass `--copy` to create managed copies instead, and
run `dogsled skill sync` after you change or remove a skill to refresh them.
`dogsled doctor` reports invalid skills and missing or stale links.

## Load skills from code

The `@bobsled-inc/dogsled/project-skills` export loads, validates, and hashes the
Project guide and the skills for a host application. It provides the
`loadProjectSkills`, `getProjectSkill`, `loadProjectGuide`, `validateProjectSkills`,
and `buildProjectSkillsManifest` functions.

## What's next

- [Semantic model](semantic-model.md): add the metrics, relationships, and verified
  queries that skills can point coding agents to.
- [Agentic models](agentic-models.md): process rows with an AI executor.
- [Dogsled Core plugin](../../plugins/dogsled-core/README.md): Built-in Skills that
  teach coding agents to use Dogsled.
