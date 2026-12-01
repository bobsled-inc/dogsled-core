# Set up a project and check its health

`dogsled init` creates an empty project. `dogsled setup` goes further: it turns a
plain-English goal into a recommended set of integrations, a destination, and a
schedule, and writes the configuration, a Project guide, and notes for the next steps.
`dogsled doctor` checks a project's health at any time. This guide shows how to use
both.

## Before you begin

Install Dogsled, as described in [Get started](../getting-started.md#install-dogsled),
and create an empty folder for the project.

## Start from a goal

To set up a project from a goal, follow these steps:

1. Describe the goal and save the recommended answers:

   ```bash
   dogsled setup recommend --goal "Sync Stripe and HubSpot into BigQuery every 4 hours." --write
   ```

   The output is similar to the following:

   ```text
   ...
   ℹ Recommended preset: SaaS Analytics
   ℹ Sources: hubspot, stripe
   ℹ Destination: bigquery
   ⚠ Missing items: HUBSPOT_ACCESS_TOKEN, STRIPE_SECRET_KEY, GCP_SERVICE_ACCOUNT_JSON
   ```

   `--write` saves the answers to `dogsled.setup.answers.yml`.

1. Optional: To change a choice, edit `dogsled.setup.answers.yml`.

1. Render the project files from the answers:

   ```bash
   dogsled setup render
   ```

   The output is similar to the following:

   ```text
   ✓ Rendered 10 setup files.
   ℹ dogsled.yml
   ℹ README.md
   ℹ AGENTS.md
   ℹ skills/project-overview/SKILL.md
   ...
   ```

1. Check what still blocks the setup:

   ```bash
   dogsled setup doctor --json || echo "exit code $?"
   ```

   The output is similar to the following:

   ```text
   {"status":"blocked","summary":"Setup is blocked by 3 item(s): HUBSPOT_ACCESS_TOKEN, STRIPE_SECRET_KEY, GCP_SERVICE_ACCOUNT_JSON",...}
   exit code 2
   ```

   `setup doctor` exits with code `2` until nothing blocks the setup. In this example,
   the three missing secrets block it.

`setup render` writes the following files:

- `dogsled.yml`, with the destination and one pipeline for each source.
- `README.md`, and step-by-step notes in the `docs/` folder.
- `dogsled.setup.summary.md`, a summary of the setup, and `dogsled.dashboard.state.json`.
- `AGENTS.md`, the Project guide, and `skills/project-overview/SKILL.md`, a Project Skill.

`setup render` creates `AGENTS.md` and `skills/project-overview/SKILL.md` only if they
don't exist, and reports them as preserved otherwise. It also links the skill for coding
agents, as `dogsled skill configure` does. When you render again, Dogsled refreshes the
other files from the answers.

For a coding agent that asks the setup questions itself, `dogsled setup describe --json`
prints the questionnaire, the integration catalog, the presets, and the validation
rules.

The setup flow is also packaged as a plugin for Claude Cowork. To copy it into a
repository, run `dogsled setup install`. To export it as a zip file, run
`dogsled setup export`, or add `--format dir` to export a folder.

## Check a project

`dogsled doctor` checks the configuration, every AI model role, the project files, the
Project guide, and the Project Skills. To check the project that you rendered, run the
following command:

```bash
dogsled doctor
```

The output is similar to the following:

```text
WARN platform.models: No model roles configured
OK mcp.unfiltered_in_production: fail-closed MCP default is in effect.
OK sdk.stale: No generated SDK headers found; skipping stale-SDK check.
OK project.files: 3 project files recognized
OK project.skills: 1 Project Skill valid
...
WARN project.guide: Project guide AGENTS.md still contains the setup scaffold placeholder; describe the data before agents rely on it
```

`dogsled doctor` exits with code `2` when any check fails; a warning doesn't change the
exit code. `--json` and `--yaml` print the same checks for scripts, `--config` and
`--project-root` select the project, and `--no-guide` skips the Project guide check.

The following commands each check one part of a project:

- `dogsled runner validate`: pipelines and destinations.
- `dogsled extract validate`: integrations and resources.
- `dogsled model validate`: models.
- `dogsled skill validate`: the Project guide and Project Skills.

## What's next

- [Run pipelines](run-pipelines.md): run the pipelines that `setup render` declared.
- [Project guide and skills](project-skills.md): describe your data for coding agents.
- [Embeddings and AI providers](embeddings-and-ai.md): configure the AI model roles that
  `dogsled doctor` checks.
