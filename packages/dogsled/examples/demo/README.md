# Dogsled demo

This walkthrough extracts data from REST and GraphQL APIs, builds semantic models, and
queries the results locally with DuckDB.

The demo includes four integrations. Run any combination of them, depending on which
tokens you have.

## Quick start

To copy the demo into a new folder, run the following commands:

```bash
dogsled examples init demo
cd demo
```

Set one or more tokens, as described in [Tokens](#tokens), and then run the
walkthrough:

```bash
./walkthrough.sh
```

If you installed Dogsled into a project folder with `npm install @bobsled-inc/dogsled`,
run the commands in this README with `npx dogsled`; the walkthrough finds Dogsled
either way. The walkthrough needs bash 4 or later.

The script detects which tokens are set and runs only those integrations.

## Tokens

### GitHub

The GitHub integration extracts the public repositories of an organization.

1. Go to [GitHub token settings](https://github.com/settings/tokens).
1. Generate a **classic** personal access token with the `public_repo` scope.
1. Export the token:

   ```bash
   export GITHUB_READ_TOKEN='ghp_...'
   ```

### Slack

The Slack integration extracts the channels and users of a workspace.

1. Go to [Slack apps](https://api.slack.com/apps), and create an app or use an
   existing one.
1. Under **OAuth & Permissions**, add the following bot token scopes:
   - `channels:read`
   - `groups:read`
   - `users:read`
   - `users:read.email` (optional, for the email field)
1. Install the app in your workspace.
1. Copy the **Bot User OAuth Token** (`xoxb-...`), and export it:

   ```bash
   export SLACK_BOT_TOKEN='xoxb-...'
   ```

### Notion

The Notion integration extracts the users and pages of a workspace.

1. Open your Notion integration settings, and create an **internal integration**.
1. Under **Capabilities**, turn on **Read content** and **Read user information**.
1. Copy the **Internal Integration Secret** (`ntn_...`).
1. Share the pages and databases that you want to extract with the integration.
1. Export the secret:

   ```bash
   export NOTION_API_TOKEN='ntn_...'
   ```

### Linear

The Linear integration extracts issues and teams through the Linear GraphQL API.

1. Go to [Linear API settings](https://linear.app/settings/api).
1. Create a **Personal API key**.
1. Copy the key (`lin_api_...`), and export it:

   ```bash
   export LINEAR_API_KEY='lin_api_...'
   ```

## What the walkthrough does

1. **Validate:** checks the extractor specs and Model Spec model definitions.
1. **Extract:** pulls data from each active integration into local Parquet files.
1. **Compile:** generates SQL from the Model Spec model definitions.
1. **Query:** loads the Parquet files into DuckDB, creates the modeled views, and
   runs sample analytics queries.

## Project structure

The demo contains the following files and folders:

```text
integrations/       One YAML per API (auth, transport, rate limits), plus the warehouse
  github.yml
  slack.yml
  notion.yml
  linear.yml
  warehouse.yml     DuckDB file the models run against (output/demo.duckdb)
resources/          Endpoint definitions (fields, pagination, output mapping)
  github/repos.yml
  slack/channels.yml, users.yml
  notion/users.yml, pages.yml
  linear/issues.yml, teams.yml
sources/            Raw tables in the warehouse (raw.github_repos and so on)
models/             Model Spec model definitions (staging + summary views)
extractor.yml       Extractor framework config
walkthrough.sh      Run everything end-to-end
```

## Run individual steps

To run the walkthrough's steps one at a time, use the following commands:

```bash
# Validate
dogsled extract validate github
dogsled model validate

# Extract a single resource
dogsled pipeline --integration github --resource repos --format parquet --output-dir ./output --input org=octocat
dogsled pipeline --integration slack --resource channels --format parquet --output-dir ./output
dogsled pipeline --integration notion --resource users --format parquet --output-dir ./output
dogsled pipeline --integration linear --resource issues --format parquet --output-dir ./output

# Compile models (writes ./compiled/warehouse/*.sql)
dogsled model compile -o ./compiled
```

## Prerequisites

- **Node.js** 24 or later.
- **bash** 4 or later, for `walkthrough.sh`.
- The **Dogsled** CLI. To check the installation, run `dogsled --version`.
- **Optional:** the **DuckDB** CLI, for the query step. On macOS, install it with
  `brew install duckdb`.
