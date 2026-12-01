# Privacy

<!-- last-reviewed: 2026-11-30 -->

Last reviewed: November 30, 2026.

Dogsled Core is a data engineering toolkit that runs in the operator's environment. It
needs no hosted account or control plane, and it sends no telemetry, analytics, or error
reports to the maintainers. Configuration, state, and semantic context live in the
operator's project and infrastructure.

This page describes where data can flow, how credentials and local state are handled,
and what operators are responsible for. For a summary written for security reviewers,
see [Security and data handling](docs/security-and-data-handling.md).

## Where data can flow

Dogsled processes data only through capabilities that the operator invokes and
configures:

- Extractors read local documents, APIs, databases, warehouses, object stores, SFTP
  servers, and Model Context Protocol (MCP) tools.
- Optional embedding and AI features send selected content to the provider that the
  operator configures, such as an AI model role in `dogsled.yml`. For an embed block
  with `provider: host`, they send it to the endpoint set by the application that runs
  Dogsled.
- Entity graph semantic triage, when you turn it on, always sends the text of candidate
  record pairs to the OpenAI embeddings API at `api.openai.com`, with the key in the
  `OPENAI_API_KEY` environment variable.
- Agentic models send rows to the AI executor that the operator chooses. For more
  information, see [Agentic model data](#agentic-model-data).
- Loaders write records to the configured local, database, warehouse, search, vector,
  or object-storage destination.
- SQL models send statements to the model warehouse, and the rows stay there. A
  cross-warehouse model copies rows from one warehouse to another through a staging
  location. Dogsled doesn't delete the files that a warehouse writes to that location.
  When a project has a lazy or live API source, `dogsled model run` also copies each
  table from another warehouse that a DuckDB model reads into the local DuckDB file.
- Actions send their inputs to the API or webhook that they name, and syncs run an
  action for new rows of a table.
- Entity graph agent review sends record pairs to the external reviewer, if one is
  configured: an HTTP endpoint or a local command.
- When `DOGSLED_STATE_BACKEND` is set to an `http://` or `https://` URL, extraction
  cursors go to the state backend that the operator runs.
- Operators can run `dogsled runner run` from their own workflow steps, with the
  secrets, variables, permissions, and environments that they configure.
- Some features download code the first time that they need it: DuckDB extensions from
  DuckDB's extension repository, and the MCP server packages of the `bigquery` and
  `snowflake` library integrations from npm or the Python Package Index. For more
  information, see
  [Run-time downloads](docs/security-and-data-handling.md#run-time-downloads).

These providers and destinations have their own privacy and retention terms. Dogsled
doesn't proxy their traffic through a service that the maintainers operate.

### Third-party telemetry

Some third-party software has its own telemetry. That telemetry isn't Dogsled's, and it
doesn't go to the maintainers. The maintainers checked the following cases, at the
versions named:

- `@databricks/sql` 2.4.0, if you install it, has telemetry turned on by default. After
  it connects, it asks the Databricks host for a feature flag and, if the flag is on,
  sends metrics to that host. Dogsled doesn't change this setting. To turn it off, set
  `DATABRICKS_TELEMETRY_DISABLED=1`.
- Next.js 15.5.29, which runs Dogsled Explorer from a source checkout, can send usage
  data to `telemetry.nextjs.org`. Explorer turns this off for its `dev`, `build`,
  `start`, and `lint` commands.

## Credentials

In checked-in configuration, reference credentials through environment variables or
GitHub secrets. Dogsled doesn't write resolved credentials to project files, state, or
reports, with two exceptions:

- For an `oauth2` integration with `grant_type: authorization_code`, Dogsled saves the
  new refresh token that a provider issues in `auth-state.json`, next to the state file,
  with file mode `0600`.
- For Iceberg and Delta Lake extraction with `gcp_service_account` storage credentials,
  Dogsled writes the service-account key to a file in the system's temporary folder,
  with file mode `0600`. Dogsled deletes the file when the read finishes, but if the
  process stops before then, the file stays.

Dogsled redacts credential values in its error and diagnostic output. Redaction matches
the values that Dogsled resolved and some common patterns, so it can miss a credential
in another form. Treat logs and generated files as sensitive, and review them before you
share them.

Never commit `.env` files, cloud credentials, npm authentication, or exported customer
data.

## Local state and retention

Depending on the commands and destinations that an operator uses, the operator's
environment can contain the following data:

- Extracted records and Dogsled protocol JSON Lines streams.
- DuckDB, DuckLake, SQLite, warehouse, or other destination tables.
- Cursor and runner state.
- Caches, batches, generated SQL, compiled models, and temporary files.
- Logs, error bodies, manifests, and workflow artifacts.
- Entity resolution review queues, decisions, embeddings, and generated SDKs.

Dogsled bounds and cleans up security-sensitive temporary files when the runtime owns
their lifecycle. Destination data, project state, CI artifacts, logs, and support
exports remain under the operator's retention and deletion policies. Delete them with
the controls of the filesystem, repository, CI platform, and providers that store them.

## Agentic model data

Agentic executors can send prepared records, instructions, intermediate findings, and
retrieved context to the selected AI provider. The built-in `typesafe` executor sends
each row to classify, with its instructions and choices, to TypeSafe at
`api.typesafe.ai`. Extra host tools and custom executors have their own network
behavior; review them before you load them. A local executor module is trusted
application code, and Dogsled doesn't sandbox it.

Agentic checkpoints keep frozen inputs, model definitions, accepted and intermediate
results, evidence, and usage under `.dogsled/model-spec/` or in the configured
checkpoint store. Warehouse payload encoding isn't encryption. Published findings,
publication stages, receipts, and shared input cursors can remain in the output
database. These records can contain source data and personal information.

Runs saved as rows expire, in DuckDB and in the opt-in warehouse row store: Dogsled
removes a run 30 days after its last write, or after the period that the store sets,
unless the run is still owed publication or cursor recovery. This is storage
housekeeping, not secure erasure: a warehouse can keep deleted rows for a time, as
Snowflake does with Time Travel and Fail-safe. Nothing else expires automatically,
including runs in the file store, warehouse checkpoints, and publication stages.

Apply storage access controls and a retention policy that preserves pending work and
the receipts needed for recovery. Removing required state prevents a run from resuming.
For cleanup rules and links to the storage contracts, see
[Operate agentic models](docs/reference/advanced/agentic-model-operations.md#retention-and-cleanup).

## Sensitive and personal data

Integration schemas can include names, email addresses, identifiers, document content,
or other personal data. Operators are responsible for the following decisions and
obligations:

- Determining whether a source can be processed.
- Limiting the extracted fields and records.
- Selecting appropriate destinations and AI providers.
- Meeting applicable access, retention, deletion, and data-residency obligations.

Dogsled's entity graph privacy helpers can normalize or hash selected match keys, but
pseudonymized or hashed identifiers can still be personal data.

## Diagnostics and security reviews

The repository's security-review harness stores raw scanner evidence in the
`.security-review/` directory, which Git ignores. Raw reports can contain private
paths, code excerpts, or values that look like secrets, so never upload them as CI
artifacts or commit them. Review and redact diagnostics before you share them.

A CI check keeps telemetry out of the runtime code. On pull requests and pushes to
`main`, CI runs `pnpm security:fast`, which fails if runtime source code imports a
common analytics or error-reporting SDK, such as Sentry or PostHog, or names an endpoint
on a domain that the maintainers operate.

## When this review must be updated

Re-review this document and the implementation before adding any of the following:

- Telemetry, analytics, remote logging, crash reporting, or support uploads.
- A hosted control plane that the open-source runtime requires.
- New persistent state, or materially different temporary-file behavior.
- A new AI, embedding, MCP, or external network provider.
- New generated-workflow permissions, artifact retention, or secret handling.
- Behavior that changes how operators delete or export stored data.

Report security vulnerabilities through the process in the
[security policy](SECURITY.md), without production credentials or real customer data.
