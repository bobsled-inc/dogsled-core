# Documentation style guide

This guide describes how to write and maintain Dogsled Core documentation. It applies
to the READMEs, the pages in `docs/`, the example READMEs, and the package READMEs.

Dogsled Core documentation follows the
[Google developer documentation style guide](https://developers.google.com/style).
This page records the decisions that are specific to this project and the rules that
reviewers check most often. If this page doesn't cover a question, follow the Google
guide.

## Voice and tone

- Address the reader as _you_. Use _we_ only for the maintainers, and only when the
  reader needs to know who acts.
- Use the present tense to describe what Dogsled does. Use _will_ only for an event
  that happens later in a procedure.
- Use the active voice and name the actor: "The loader writes one table per stream,"
  not "One table is written per stream."
- Use common contractions, such as _don't_, _isn't_, and _you're_.
- State facts plainly. Don't use _simply_, _just_, _easy_, _please_, or marketing
  language such as _powerful_, _seamless_, or _enterprise-grade_.
- Describe the software as it is. Don't announce plans or write _currently_,
  _soon_, or _in this release_. Plans belong in GitHub issues and discussions.
- Write for a global audience. Avoid idioms, figures of speech, and culture-specific
  references.

## Terms

Use the following terms consistently. For terms not listed here, see the
[Google word list](https://developers.google.com/style/word-list).

| Use                                               | Don't use                      | Notes                                                                            |
| ------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| Dogsled Core, then Dogsled                        | Core (alone), the Dogsled tool | Use _Dogsled Core_ when you contrast the open-source project with Dogsled Cloud. |
| Dogsled Explorer, then Explorer                   | the explorer, Explorer app     | The local web app in `apps/explorer`.                                            |
| Apache Ossie (incubating), then Ossie             | OSI, Ossie format              | The semantic interchange format.                                                 |
| Model Context Protocol (MCP), then MCP            | Model Context Protocol (alone) | Spell out on first use on each page.                                             |
| coding agent                                      | AI agent, assistant            | Claude Code, Codex, and similar tools that edit project files.                   |
| AI executor                                       | agent, LLM                     | The provider or module that processes rows for an agentic model.                 |
| Project guide                                     | project AGENTS file            | The `AGENTS.md` file at the root of a Dogsled project.                           |
| Project Skills, Built-in Skills                   | project skills, bundled skills | Feature names; keep the capitals.                                                |
| verified query                                    | VQ (in prose)                  | Use `vq` only as code, for example the `dogsled vq` command or `type: vq`.       |
| entity graph                                      | Entity Graph, MDM              | Capitalize only at the start of a sentence or heading.                           |
| PostgreSQL                                        | Postgres                       | Use `postgres` only as a literal value, such as `--dest postgres`.               |
| DuckDB, DuckLake, Snowflake, BigQuery, Databricks | duckdb, Big Query              | Use the vendor's spelling in prose and the literal value in code.                |
| JSON Lines                                        | JSONL (in prose)               | Use `jsonl` only as a literal value.                                             |
| standard output, standard error                   | stdout, stderr (in prose)      | Use `stdout` and `stderr` only in code.                                          |
| Node.js, npm, pnpm                                | Node, NPM, PNPM                |                                                                                  |
| sign in, turn on, turn off, allowlist, denylist   | log in, enable, whitelist      | Use _enable_ only when it's the name of a setting or flag.                       |
| for example, such as, that is                     | e.g., i.e., etc.               |                                                                                  |
| later, following, earlier, preceding              | below, above (for position)    |                                                                                  |
| after                                             | once (meaning after)           |                                                                                  |
| through, by using                                 | via                            |                                                                                  |

## Page types

Each page has one job. Choose the page type before you write.

- **Tutorial:** A complete path that a new user follows from start to finish, such as
  [Get started](getting-started.md). Every command and output is shown.
- **How-to guide:** The steps for one task, such as
  [Extract from an API](guides/extract-from-an-api.md). Guides live in `docs/guides/`.
- **Concept:** An explanation of how something works and why, such as
  [Concepts](concepts.md) or [Architecture](architecture.md).
- **Reference:** Complete, scannable facts, such as fields, flags, messages, and
  limits. Reference pages live in `docs/reference/`. Because existing paths can't
  change, `docs/reference/advanced/` holds both in-depth guides and reference pages.

Tutorials and how-to guides use the following structure:

1. A title that starts with a verb, such as _Load data_ or _Run pipelines_. A guide that
   introduces a feature can use the feature name instead, such as _Entity graph_.
1. One or two sentences that say what the reader accomplishes.
1. A **Before you begin** section that lists prerequisites, when there are any.
1. One section for each task, with numbered steps for sequential actions.
1. A **What's next** section with two to five links.

## Headings

- Use sentence case: "Install a warehouse driver," not "Install a Warehouse Driver."
- Start task headings with a bare verb: "Create a project." Use noun phrases for
  concept and reference headings: "Load strategies."
- Use one `#` heading per page. Don't skip heading levels. The root `README.md` is the
  exception: it opens with an HTML block that centers the logo and the title.
- Don't number headings or end them with punctuation.
- Avoid code in headings. When a heading must name a literal value, add a noun:
  "The `dogsled.yml` file."
- Changing a heading's words changes its anchor. Before you reword a heading, search
  the repository for links to its anchor and update them.

## Procedures

- Introduce a procedure with a sentence that states the goal, such as "To add a
  destination, follow these steps:".
- Use a numbered list. Write `1.` for every item so that inserting a step doesn't
  renumber the source.
- Put one action in each step and start the step with an imperative verb.
- Put the goal or location before the action: "To check the project, run
  `dogsled doctor`."
- Mark an optional step with **Optional:** at the start.
- Show the result of a step after the action that produces it.

## Code blocks and commands

- Introduce every code block with a sentence that ends in a colon.
- Specify the language of every fenced block: `bash` for commands, `yaml`, `json`,
  `sql`, or `text` for output.
- Don't include a shell prompt such as `$`, so that readers can copy the block.
- Introduce output with "The output is similar to the following:" and put it in its
  own `text` block. Use `...` on its own line to show omitted output.
- In tutorials that install Dogsled into a project folder, run commands as
  `npx dogsled`. Elsewhere, write `dogsled`; the [documentation home](README.md)
  explains the difference.
- Split long commands with a trailing backslash and indent continuation lines.

### Placeholders

Write placeholders in `UPPER_SNAKE_CASE` and explain them after the code block:

```bash
dogsled runner run PIPELINE_NAME --project-root PROJECT_DIR
```

Replace the following:

- `PIPELINE_NAME`: the name of a pipeline in `dogsled.yml`.
- `PROJECT_DIR`: the path to the Dogsled project.

When a block has one placeholder, write a sentence instead: "Replace `PIPELINE_NAME`
with the name of a pipeline in `dogsled.yml`."

The generated [CLI reference](reference/cli.md) prints usage as the command line
library formats it, with placeholders such as `<name>`. Don't edit that page by hand.

## Links

- Use the title of the target page, or a description of it, as the link text. Don't
  use _here_, _this page_, or a bare URL.
- Introduce a cross-reference with "For more information, see" or "For more
  information about TOPIC, see".
- Use relative links between files in this repository. Use full
  `https://github.com/bobsled-inc/dogsled-core/blob/main/...` URLs only in files that
  render outside GitHub, such as `packages/dogsled/README.md` on npm and text that the
  CLI prints.
- Don't rename or move a documentation file. Code, tests, Built-in Skills, and other
  websites link to these paths.

## Notices

Use GitHub alerts for information that the reader must not miss. Draft the text as a
normal paragraph first; use a notice only if the paragraph would be skipped otherwise.

- `> [!NOTE]`: Useful information that the reader can skip.
- `> [!CAUTION]`: A step that needs care, such as a command that overwrites a table.
- `> [!WARNING]`: An action that can cause data loss or expose credentials.

Don't stack notices or put prerequisites in a notice. Don't use alerts or Mermaid in
`packages/dogsled/README.md`, because npm doesn't render them.

## Lists and tables

- Introduce a list or table with a complete sentence.
- Use a numbered list for steps, a bulleted list for items in any order, and a table
  for items that share three or more attributes.
- Keep list items parallel. Start each item with a capital letter and end it with a
  period if it's a complete sentence.
- Use the serial comma: "APIs, files, and databases."

## Numbers, dates, and units

- Spell out zero through nine in prose. Use numerals for 10 and greater, and for
  versions, sizes, durations, and counts that a reader compares.
- Write dates in prose as "March 3, 2026." Use ISO 8601 (`2026-03-03`) in code,
  file names, and tables of dates.
- Put a space between a number and its unit: "10 MB," "30 seconds."

## Diagrams

Use Mermaid diagrams, which GitHub renders, instead of ASCII art. Follow every
diagram with a sentence or list that explains it, so that readers who can't see the
diagram get the same information.

## Examples and privacy

Use synthetic data in every example. Use reserved domains such as `example.com`,
fictional companies such as Acme, and placeholder credentials that are obviously not
real. Don't include names of real customers or employees, internal hostnames, or links
to private systems. For the checks that enforce this, see [Privacy guard](privacy-guard.md).

## Pages that tests and generators depend on

Some pages are generated or read by tests. Change them only as described in the
following table:

| Page                                                 | Constraint                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/reference/cli.md`                              | Generated from `--help`. Regenerate with `node scripts/docs/cli-reference.mjs > docs/reference/cli.md` after a build.                                                                                                                                                                                                                                |
| `docs/reference/host-embeddings.md`                  | Tests parse every `json` code block in order, so keep each block valid JSON and don't add, remove, or reorder blocks. The block with `"type": "LOG"` must match the rejection report that the embedder writes. Every `yaml` block must parse, and the page must have exactly one valid `embed` block.                                                |
| `docs/guides/embeddings-and-ai.md`                   | A test parses every `yaml` block, and the page must have exactly two valid `embed` blocks.                                                                                                                                                                                                                                                           |
| `docs/guides/entity-graph.md`                        | A test checks that every table name in code font that starts with `__entity_` or `__document_mentions` exists in the entity graph output-table definitions. Under a `###` heading that starts with a table name in code font, it also checks each column row. `pnpm docs:ci` rejects a table cell that starts with `relationship_type` in code font. |
| `packages/integrations/README.md`                    | A test compares the table between the `query-capability-table` markers with the output of its renderer. Regenerate the table; don't edit it by hand.                                                                                                                                                                                                 |
| `packages/dogsled/examples/tv-night/README.md`       | A plugin test requires its link to `DESIGN.md`.                                                                                                                                                                                                                                                                                                      |
| `packages/model-spec/docs/agentic-state.md`          | A test requires the sentences "The digest detects damage, not forgery." and "anyone who can write the store can write a chain that verifies".                                                                                                                                                                                                        |
| `workspace/shop-demo/README.md`                      | Dogsled Explorer's `/demo/shop` page removes the `# Shop Demo` title and cuts the README at the `## Run It` heading. Keep both headings exactly as they are.                                                                                                                                                                                         |
| `scripts/ci/validate-docs.mjs` targets               | `pnpm docs:ci` fails if certain pages name a deleted guide, a flag that doesn't exist, or an unsupported check namespace. Read the script before you edit the entity graph pages.                                                                                                                                                                    |
| `AGENTS.md` files                                    | `pnpm docs:ci` requires a `last-reviewed` comment no older than 120 days in the root, package, and Explorer guides, and every path in code font in them must exist. A package guide must start with a `# PACKAGE_NAME — ...` heading that matches its package name.                                                                                  |
| `docs/dependency-security.md`                        | A test compares the rows of the exemption table under **Security-fix release-age exemptions** with `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`. Keep the heading, and start each row with the exempted package in code font.                                                                                                                 |
| `docs/reference/advanced/relationship-extraction.md` | `pnpm docs:ci` checks that the page names the `__entity_relationship_evidence`, `__entity_relationship_decisions`, and `__entity_relationship_edge` tables and the `candidate_pair_mismatch` reason.                                                                                                                                                 |
| `CHANGELOG.md`                                       | Contributors add entries under **Unreleased** by hand, and Prettier skips the file. GitHub Releases carries the generated release notes.                                                                                                                                                                                                             |
| Any page                                             | Only `docs/getting-started.md` and `docs/guides/project-skills.md` can name a path inside the `.claude/skills` folder, outside a URL. A test keeps `.agents/skills/` as the only authored copy of the Built-in Skills.                                                                                                                               |

### Pages that Built-in Skills include

Some Built-in Skills include documentation pages through `{{include: PATH}}` and
`{{include-section: PATH#HEADING}}` markers in `.agents/skills/`. The skills build
copies those pages into the generated plugin in `plugins/dogsled-core/skills/` and
rewrites their relative links to GitHub URLs. The skill catalog that the CLI serves,
`packages/skills/src/generated-data.ts`, keeps the links as written. To find the included
pages, search `.agents/skills/` for `{{include`.

When you change an included page, follow these rules:

- Use inline links without titles, because the build rewrites only that form, and link to
  files, not folders.
- Keep every relative link pointing to a file inside the repository. The build fails on
  a link that leaves the repository.
- Keep the exact text of a heading that an `include-section` marker names, including
  its capitalization.
- Regenerate the plugin and commit the result:

  ```bash
  pnpm --filter @bobsled-inc/skills generate:manifest
  ```

  The `pnpm skills:check` step of `pnpm precommit` fails if the generated files are
  out of date.

## Before you submit

Run the following commands before you open a pull request that changes documentation.
Format before you regenerate the skills, so that the generated copies match the
formatted pages:

```bash
pnpm format
pnpm --filter @bobsled-inc/skills generate:manifest
pnpm precommit
pnpm security:fast
```

`pnpm precommit` is the required repository gate. It checks the generated skills, builds
the packages, runs `pnpm docs:ci` against the built CLI, and runs the unit and structural
tests, including the tests that read the pages in the preceding table.
`pnpm security:fast` runs the privacy guard and secretlint, which catches example values
that look like real secrets.
