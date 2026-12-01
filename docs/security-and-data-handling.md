# Security and data handling

This page describes how Dogsled Core handles data, credentials, and network access, and
how the maintainers build and publish it. It's for security reviewers and platform teams
that evaluate Dogsled Core. Each section links to the guide, policy, or CI showcase that
covers its topic in more detail.

## Deployment model

Dogsled Core is a command-line tool and a set of Node.js library APIs, published together
as the `@bobsled-inc/dogsled` npm package. You install it and run it in your own
environment, such as a workstation, a CI runner, a server, or a container.

- **No account or control plane.** Dogsled Core needs no account, and no hosted service
  or control plane from the maintainers. It doesn't need Dogsled Cloud, the hosted
  product built on Dogsled Core.
- **No telemetry.** Dogsled doesn't send telemetry, analytics, or error reports to the
  maintainers. A CI check fails if runtime source code imports a common analytics or
  error-reporting SDK, or names an endpoint on a maintainer domain. Some optional
  third-party packages have their own telemetry: for example, the Databricks driver
  sends metrics to your Databricks host by default. For the cases that the maintainers
  checked, see [Third-party telemetry](../PRIVACY.md#third-party-telemetry).
- **Commands that exit.** Most commands do one job and exit. In production, a scheduler
  that you choose starts them. For more information, see
  [Run Dogsled in production](guides/run-in-production.md).

The following components accept requests, and each one is local by default:

- `dogsled mcp serve` serves Model Context Protocol (MCP) tools over standard input and
  output only. It requires `--principal-id`, unless you pass `--allow-unfiltered` and
  also set `DOGSLED_MCP_ALLOW_UNFILTERED=1`.
- `dogsled entity-graph serve` runs an HTTP API that has no authentication. It binds to
  `127.0.0.1` by default. To bind another address, you must pass `--allow-remote` and
  also set `DOGSLED_ENTITY_GRAPH_ALLOW_REMOTE=1`. Its write modes need `--allow-writes`.
- `dogsled extract verify --mock` starts a temporary mock API server on `127.0.0.1` to
  check HTTP resources against their fixtures.
- Dogsled Explorer, a web app that runs from a source checkout and isn't part of the npm
  package, binds only to a loopback address.

## Data flows

Dogsled moves data only when you run a command or a pipeline that uses a capability. The
following diagram shows where data can move:

```mermaid
flowchart LR
    SRC["Sources: APIs, files, databases, MCP servers"] -->|extract| MSG["Protocol messages"]
    MSG -->|load| DST["Destinations"]
    MSG -->|"text of configured fields"| EMB["Embedding provider (optional)"]
    EMB -->|vectors| MSG
    DST -->|"rows for agentic models"| AIP["AI provider or executor (optional)"]
    AIP -->|results| DST
    DST -->|"sync rows and action inputs"| EXT["APIs and webhooks (optional)"]
```

Extraction reads records from sources and writes them as protocol messages, and loading
writes those messages to destinations. The optional steps send data to other services:
embedding sends the text of configured fields to an embedding provider and adds the
vectors that come back, agentic models send rows to an AI provider or executor and store
the results, and syncs and actions send rows or inputs to the APIs and webhooks that
they name.

The following table lists each capability, what it sends and where, and the commands that
run it:

| Capability         | What Dogsled sends, and where                                                                                                                                                                                                                                                     | Runs when you use                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Extraction         | Requests to each source that you configure. Records come back to the Dogsled process, which writes them as protocol messages to standard output or to a file.                                                                                                                     | `dogsled extract run`, `dogsled pipeline`, `dogsled runner run`                    |
| Loading            | Records, to the destination that you name.                                                                                                                                                                                                                                        | `dogsled load run`, `dogsled pipeline`, `dogsled runner run`                       |
| SQL models         | SQL statements, to the model warehouse. The rows stay in the warehouse, except when a cross-warehouse model copies them between warehouses, or when a project with a lazy or live API source copies a table from another warehouse into the local DuckDB file for a DuckDB model. | `dogsled model run`                                                                |
| Embedding          | The text of the fields that you configure, to the embedding provider in the embed configuration, or to the host application's endpoint for `provider: host`.                                                                                                                      | `dogsled embed run`, or an `embed` block in a pipeline                             |
| Agentic models     | Prepared records, instructions, intermediate findings, and retrieved context, to the AI executor that you choose. The built-in `typesafe` executor sends each row that it classifies to TypeSafe at `api.typesafe.ai`.                                                            | `dogsled model run` with an agentic model                                          |
| Entity graph steps | Text, to a model role for mention and relationship extraction. The text of candidate pairs, to the OpenAI embeddings API at `api.openai.com`, for semantic triage. Record pairs, to an external reviewer, which is an HTTP endpoint or a local command.                           | Only the steps that you configure                                                  |
| Actions and syncs  | Action inputs, to the API or webhook that the action names. A sync runs an action for the new rows of a table.                                                                                                                                                                    | `dogsled act`, `dogsled sync run`, `dogsled activate`                              |
| State backend      | Extraction cursors, to an HTTP or HTTPS endpoint that you run. Use an `https://` URL.                                                                                                                                                                                             | `DOGSLED_STATE_BACKEND` or `--state-backend` set to an `http://` or `https://` URL |

Each provider and destination has its own privacy and retention terms. Dogsled doesn't
send this traffic through a service that the maintainers run. For more information, see
[Privacy](../PRIVACY.md) and, for cross-warehouse models,
[Cross-warehouse publishing data flow](reference/advanced/cross-warehouse-data-flow.md).

## Credentials

Project files name the environment variables that hold credentials, such as
`${{ env.HELPDESK_TOKEN }}` or `$PG_PASSWORD`, and Dogsled reads the values from the
environment when it runs. The following rules apply:

- **Declared names.** Integration files, action files, and destinations in `dogsled.yml`
  must declare each variable name that they use, for example in an integration's
  `auth_env_vars` list, and Dogsled refuses an undeclared name.
  `dogsled runner validate --strict` fails on an undeclared name in an integration, and
  `dogsled runner run` refuses an undeclared destination name when it starts. A
  command-line flag, such as `--postgres-password '$PG_PASSWORD'`, reads the variable
  that it names without a declaration. AI model roles also accept the provider's
  standard key name, such as `OPENAI_API_KEY`, without a declaration.
- **Reserved names.** API and MCP requests treat some common credential names, such as
  `GITHUB_TOKEN` and `AWS_SECRET_ACCESS_KEY`, as reserved. A project file can't use them,
  even through `auth_env_vars`; only an unchanged library integration or a host
  application can.
- **No literal AI keys.** An AI model role accepts its `api_key` only as a variable
  reference, such as `$OPENAI_API_KEY`.
- **Redaction.** Dogsled redacts credential values in its error and diagnostic output.
  The [secret redaction](../examples/secret-redaction/README.md) showcase checks this in
  CI: it runs a pipeline that succeeds and one that fails with random synthetic
  credentials, and then searches standard output, standard error, and every file in the
  project, including DuckDB files, for the two values. Redaction matches the values that
  Dogsled resolved and some common patterns, so it can miss a credential in another form;
  for example, the cross-warehouse publisher doesn't redact values shorter than 8
  characters. Treat logs and generated files as sensitive, and review them before you
  share them.
- **Credentials on disk.** Dogsled doesn't write resolved credentials to project files,
  state, or reports, with two exceptions:
  - For an `oauth2` integration with `grant_type: authorization_code`, Dogsled saves the
    new refresh token that a provider issues in `auth-state.json`, next to the state
    file, with file mode `0600`. Don't commit, cache, or upload that file. For more
    information, see
    [OAuth refresh tokens](guides/run-in-production.md#oauth-refresh-tokens).
  - For Iceberg and Delta Lake extraction with `gcp_service_account` storage
    credentials, Dogsled writes the service-account key to a file in the system's
    temporary folder, with file mode `0600`. Dogsled deletes the file when the read
    finishes, but if the process stops before then, the file stays.

Prefer short-lived credentials where the warehouse supports them.
[Run Dogsled in production](guides/run-in-production.md#short-lived-credentials-for-bigquery)
shows how to sign in to BigQuery with Workload Identity Federation, and to Snowflake with
a key pair instead of a password. PostgreSQL model integrations on Amazon RDS can use IAM
authentication, which creates a short-lived token at connect time, and
`DOGSLED_CREDENTIALS_TOKEN_COMMAND` gets a fresh warehouse access token for model runs
from a command that you provide. For all credential rules, see
[Environment variables](reference/environment-variables.md#state-and-credentials).

## Network access

Dogsled opens network connections for the sources, destinations, model warehouses,
providers, state backends, actions, and reviewers that your project files and command
options configure. The [native network audit](../examples/network-audit/README.md)
checks this in CI on Linux. It traces every socket connection of the CLI process tree,
including native DuckDB code, while three example projects run end to end, and it fails
if any connection goes to an address other than loopback, where the example services
run. The audit downloads DuckDB extensions before it starts the trace.

Some features also download code from services that a project file doesn't name. For
more information, see [Run-time downloads](#run-time-downloads).

The following controls apply to outbound connections:

- **HTTPS.** API integrations (`base_url`), MCP servers over HTTP (`url`), OAuth token
  endpoints (`token_url`), and webhook actions must use HTTPS URLs. The state backend
  refuses to send its bearer token over plain HTTP to a public address.
- **Private addresses.** Extraction, actions, and the state backend refuse loopback,
  private, link-local, and other non-public addresses by default. For HTTP requests,
  Dogsled checks every DNS answer when it opens the connection, not only beforehand. To
  reach a database, API, or MCP server on your own network, set
  `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS=1`. Even then, HTTP requests can't reach
  link-local addresses or the known cloud instance metadata endpoints. A Snowflake model
  warehouse refuses an OAuth token endpoint on a private address unless you set
  `DOGSLED_ALLOW_PRIVATE_OAUTH_HOSTS=1`. These rules don't cover other connections from
  destinations, model warehouses, AI providers, or entity graph reviewers, which go to
  the addresses that you configure. For more information, see
  [Network safety](reference/environment-variables.md#network-safety).
- **Redirects.** The API client follows only same-origin redirects, at most 5, and checks
  the address of each target again. Webhook actions don't follow redirects.
- **Headers.** Static headers in an integration file must have valid names, can't set
  `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, or `Authorization`, and
  can't contain control characters in their values.
- **Retries.** `retry.max_retries` accepts 0 to 10, and a read without that setting makes
  at most 5 attempts. Dogsled waits at most 5 minutes for a server's `Retry-After` delay.
- **Sizes.** Dogsled fails a request when the response body is larger than 64 MiB for an
  API response, 64 KiB for an error response, 16 MiB for an MCP message or an Iceberg
  catalog response, 8 MiB for a state document, or 1 MiB for a token response. The loader
  refuses a protocol message line larger than 16 MiB.

### Run-time downloads

The following features download code that isn't part of the `@bobsled-inc/dogsled`
package, the first time that they need it:

- **DuckDB extensions.** When a feature needs a DuckDB extension that isn't installed,
  Dogsled runs DuckDB's `INSTALL` statement, which downloads the extension from DuckDB's
  extension repository. The following features use extensions:
  - DuckLake (`ducklake`), which `dogsled init` sets up by default, without `--duckdb`.
  - Iceberg and Delta Lake extraction (`iceberg` or `delta`, and `httpfs`, plus `gcs`
    for Google Cloud Storage).
  - Cross-warehouse models that stage DuckDB data in cloud storage (`httpfs`).
  - Arrow file output (`arrow`, from DuckDB's community repository).
- **Local MCP servers.** The `bigquery` and `snowflake` library integrations start an
  MCP server with `npx -y @ergut/mcp-bigquery-server@1.0.4` or
  `uvx mcp-snowflake-server==0.4.0`. If the package isn't cached, `npx` downloads it from
  npm and `uvx` downloads it from the Python Package Index.

The release SBOM, npm provenance, and the 7-day dependency release age don't cover these
downloads. To avoid them, do the following:

- Install the DuckDB extensions that your project uses on the host ahead of time, with
  the DuckDB version that Dogsled uses. DuckDB doesn't download an extension that's
  already installed for its version. For more information, see
  [Installing extensions](https://duckdb.org/docs/1.4/extensions/installing_extensions)
  in the DuckDB documentation.
- Don't use the `bigquery` and `snowflake` library integrations, or install their pinned
  packages on the host ahead of time, so that `npx` and `uvx` don't download them.

## Project files and local programs

Treat project files from other people like code. The following limits apply when Dogsled
reads them:

- Dogsled refuses a project file larger than 1 MiB before it parses the file, and it
  limits the number and the total size of the files that it reads from a project.
- The folders in `extractor.yml`, such as the state and output folders, must stay inside
  the project root after Dogsled resolves symbolic links.
- Warehouse extraction quotes identifiers for each SQL dialect and passes cursor values
  as bind parameters. Iceberg and Delta Lake reads, which take no bind parameters, escape
  cursor values instead.
- Dogsled starts an MCP server over standard input and output only with one of two exact,
  pinned commands, the ones that the `bigquery` and `snowflake` library integrations use,
  and passes it only an allowlisted set of environment variables.

The following programs and modules run with your user's privileges:

- Entity graph reviewer commands run without a shell and with an allowlisted set of
  environment variables.
- The command in `DOGSLED_CREDENTIALS_TOKEN_COMMAND` runs when Dogsled needs a fresh
  warehouse access token.
- Modules that you pass by path, such as an agentic executor (`--agent-executor`) or a
  SQL runner (`--runner`), run inside the Dogsled process. Dogsled doesn't sandbox them.

For the trust boundaries that the maintainers use to assess reports, see
[Scope](../SECURITY.md#scope) in the security policy.

## Local state and retention

Dogsled keeps state and data in your project folder and in the destinations that you
configure. Depending on the commands that you run, your environment can hold the
following data:

- `.extractor/state.json`: the extraction cursors.
- `.dogsled/model-spec/run-state.json`: a record of what `dogsled model run` built.
- `auth-state.json`, in the state folder: refresh tokens that OAuth providers issued.
- Agentic model checkpoints, under `.dogsled/model-spec/` or in the checkpoint store that
  you configure. They can contain source data and personal information.
- Sync state, under `.dogsled/sync-state/`: checkpoints, a receipt with the key of each
  row, and, for each row that fails, the source row and the action inputs, cut to 16,384
  characters. Dogsled doesn't delete these files.
- Extracted records, DuckDB files, logs, caches, and generated SQL.

State files are plain JSON. Protect them, and the rest of the project folder, with the
access controls and disk encryption of the host. Dogsled deletes the local staging files
of a cross-warehouse model after both success and failure. It doesn't delete the files
that a warehouse writes to a cross-warehouse staging location, so set a lifecycle
policy on that location.

Runs of agentic models that are saved as rows, in DuckDB and in the opt-in warehouse row
store, expire 30 days after their last write by default, unless a run still needs them
for publication or cursor recovery. This expiry is housekeeping, not secure erasure.
Nothing else that Dogsled stores expires automatically. For more information, see
[Local state and retention](../PRIVACY.md#local-state-and-retention) and
[Retention and cleanup](reference/advanced/agentic-model-operations.md#retention-and-cleanup).

## AI features

AI features are opt-in. Extraction, loading, and SQL models don't call AI providers.
Dogsled calls a provider only when you use one of the following features:

- Embedding, with `dogsled embed run` or an `embed` block in a pipeline.
- Agentic models, through the AI executor that you choose.
- Entity graph steps that use a model role, and entity graph semantic triage.
- `dogsled ai test`, which sends one small embedding request and one small
  structured-generation request.

Most of these features call the provider and model that you configure. The following
always call a fixed vendor:

- Entity graph semantic triage sends its requests to the OpenAI embeddings API at
  `api.openai.com`, with the key in the `OPENAI_API_KEY` environment variable.
- The built-in `typesafe` executor for agentic classification sends its requests to
  TypeSafe at `api.typesafe.ai`.

An executor module that you supply sends data wherever its code sends it.

`dogsled init` adds an example model role, `default_embedding_v1`, which uses Amazon
Bedrock, to `dogsled.yml`. A role sends nothing until a command uses it; remove the block
if you don't use it. For what each feature sends, see [Data flows](#data-flows). For the
supported providers, see [AI providers](reference/connectors.md#ai-providers).

## Supply chain and release integrity

The maintainers publish `@bobsled-inc/dogsled` from CI. The following controls apply to
releases and dependencies:

- **Approved releases.** The Release workflow runs only in the
  `bobsled-inc/dogsled-core` repository, from `main`. A maintainer approves each release
  in a protected GitHub environment before any tag is pushed.
- **Release checks.** Before approval, the workflow builds, type-checks, lints, and tests
  the candidate, installs the packed tarball in a clean project, and runs a smoke test
  that loads a CSV file into DuckDB and queries it.
- **Trusted publishing.** A separate job publishes the reviewed tarball with npm trusted
  publishing (OIDC). Public releases require npm provenance.
- **Integrity and SBOM.** Each release records SHA-256 and SHA-512 integrity hashes and a
  CycloneDX software bill of materials (SBOM), and attaches the SBOM and the artifact
  report to the GitHub release. The release fails if the published package doesn't match
  the reviewed tarball's integrity.
- **Pinned GitHub Actions.** Every action that a workflow uses is pinned to a full commit
  SHA, and a structural test fails on any other reference. Workflows start with
  read-only repository permissions.
- **No install scripts.** Published packages declare no install lifecycle scripts, such
  as `postinstall`, and a CI check fails if one is added.
- **Dependency release age.** The repository and the release audit use only dependency
  versions that were published at least 7 days earlier, and Dependabot uses the same
  7-day cooldown. The owner can exempt one exact version of a security fix, and
  [Installed dependency security](dependency-security.md#security-fix-release-age-exemptions)
  lists each exemption. This rule doesn't apply when you install Dogsled: npm resolves
  the dependency ranges at install time, so commit a lockfile to control what you
  install.
- **Audits.** CI audits dependencies every week, on every push to `main`, and on pull
  requests that change dependencies. Each release also installs the packed package in two
  clean projects, with every optional driver at the lowest and at the highest supported
  version, and fails on a high or critical advisory unless an unexpired, reviewed
  exception covers that exact dependency path.

These controls don't cover the DuckDB extensions and MCP server packages that some
features download at run time. For more information, see
[Run-time downloads](#run-time-downloads).

For the full process, see
[Release and dependency security](../SECURITY.md#release-and-dependency-security),
[Cutting a release](releases.md), and
[Installed dependency security](dependency-security.md).

## Vulnerability reports and supported versions

Security fixes target the latest released `0.x` minor version, and older minor versions
don't receive fixes. Report a vulnerability privately, by email or through GitHub
private vulnerability reporting, and not in a public issue. The maintainers aim to
acknowledge a report within three business days. For the contact address, what to
include, and how disclosure works, see
[Report a vulnerability](../SECURITY.md#report-a-vulnerability).

## Your responsibilities

Dogsled acts with the credentials and the environment that you give it. You're
responsible for the following:

- **Access control.** Give each integration, destination, and model warehouse a
  credential with only the permissions that it needs. Dogsled doesn't manage cloud IAM or
  warehouse permissions.
- **Secrets.** Store credentials in your scheduler's secret store, and pass each one only
  to the step that needs it.
- **Data selection.** Decide which sources Dogsled can process, and limit the fields and
  records that you extract.
- **Providers.** Choose destinations and AI providers whose privacy and retention terms
  meet your requirements.
- **Residency.** Place hosts, staging locations, and warehouses in approved regions.
  Dogsled doesn't check that regions are compatible.
- **Retention and deletion.** Apply retention policies to destinations, state, logs, and
  CI artifacts, and delete data with the tools of the systems that store it.
- **Host security.** Protect the machines and folders where Dogsled runs, including disk
  encryption for local files.
- **Upgrades.** Pin Dogsled and its drivers to exact versions, and upgrade to the latest
  minor version to receive security fixes.

## What's next

- [Security policy](../SECURITY.md): supported versions, how to report a vulnerability,
  and release controls.
- [Privacy](../PRIVACY.md): where data can flow, local state, and retention.
- [Run Dogsled in production](guides/run-in-production.md): pin versions, declare
  secrets, and keep state between runs.
- [Compatibility and support](reference/compatibility.md): runtimes, warehouses, drivers,
  and versions.
- [Environment variables](reference/environment-variables.md): network safety and
  credential settings.
