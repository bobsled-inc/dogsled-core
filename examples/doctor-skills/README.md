# Doctor and Project Skills

This example sets up a Project Skill, checks the project with `dogsled doctor`, and
shows how `doctor` reports a broken model. It needs no account and makes no AI
provider calls.

## What the example shows

- A Project guide, `AGENTS.md`, with fictional guidance for coding agents.
- One Project Skill, `skills/shop-overview/SKILL.md`, and the links that make it
  discoverable by Codex and Claude Code.
- A valid `dogsled.yml` file with no pipelines.
- A model with a source reference that doesn't resolve, and the error that
  `dogsled doctor` reports for it.

## Before you begin

- Install Node.js 24 or later.
- Install Dogsled so that the `dogsled` command is on your `PATH`.
- Clone the Dogsled Core repository.

## Run the example

In a source checkout that you set up with `pnpm run setup`, `pnpm e2e:doctor-skills`
runs the same steps in a temporary copy. It also checks that the public Project index
reports no errors. To run the steps yourself, follow these steps:

1. From the repository root, copy the example, configure Skill discovery, and check
   the project:

   ```bash
   cp -R examples/doctor-skills /tmp/dogsled-doctor-skills
   cd /tmp/dogsled-doctor-skills
   dogsled skill configure
   dogsled skill validate
   dogsled skill list
   dogsled doctor --json
   ```

   The `skill configure` command links the Skill into the folders where Codex and
   Claude Code look for skills. The Skills are valid, the list includes
   `shop-overview`, and `doctor` reports `valid` as `true`.

1. Add a model whose source reference doesn't resolve:

   ```bash
   mkdir -p models
   cp broken-model.example.txt models/broken.yml
   dogsled doctor --json
   ```

   The `doctor` command exits with code 2. Its JSON output includes an error check
   for the missing source `local_duckdb.missing_source`.

1. Remove the broken model and check the project again:

   ```bash
   rm models/broken.yml
   dogsled doctor --json
   ```

   The `doctor` command reports `valid` as `true` again.

## What's next

- [Project guide and skills](../../docs/guides/project-skills.md): write Project
  Skills and a Project guide for your own project.
- [Set up a project and check its health](../../docs/guides/setup-and-doctor.md):
  learn what `dogsled doctor` checks.
