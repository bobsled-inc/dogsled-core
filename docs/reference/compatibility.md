# Compatibility and support

This page lists the runtimes, warehouses, and drivers that Dogsled Core works with, how
its versions and releases work, and where to get support. It's for platform teams that
install, upgrade, and support Dogsled Core.

## Runtime

Dogsled Core runs on Node.js and installs from npm. The following list describes what
it requires and what CI tests:

- **Node.js.** Dogsled requires Node.js 24 or later: the `@bobsled-inc/dogsled` package
  sets `engines` to `>=24`. CI runs on Node.js 24, the version in `.nvmrc`, and doesn't
  test later major versions.
- **Package manager.** Install Dogsled with npm. CI installs the packed package with
  npm, both into a clean project and globally, and doesn't test other package managers.
  To contribute to Dogsled itself, use pnpm 10.30.2, which the repository's
  `packageManager` field names.
- **Operating system.** CI runs only on Linux: on GitHub-hosted `ubuntu-latest` runners,
  and in a `node:24-bookworm-slim` container that installs the packed package outside
  the repository's workspace. The package doesn't restrict the operating system, but CI
  doesn't test other systems.

For the jobs that run these tests, see the [CI workflow](../../.github/workflows/ci.yml).

## Warehouses and databases

The following table shows, for each warehouse, database, and object store, whether
Dogsled can extract from it, load into it, and run models on it. Each cell names the
value that you set, a `source_type` for extraction and models or a `--dest` value for
loading, or says No:

| System               | Extract          | Load                   | Run models   |
| -------------------- | ---------------- | ---------------------- | ------------ |
| DuckDB               | No               | `duckdb`               | `duckdb`     |
| DuckLake             | No               | `ducklake`             | No           |
| PostgreSQL           | `postgres`       | `postgres`, `pgvector` | `postgres`   |
| Amazon Redshift      | `redshift`       | No                     | No           |
| Snowflake            | `snowflake`      | `snowflake`            | `snowflake`  |
| BigQuery             | `bigquery`       | `bigquery`             | `bigquery`   |
| Databricks           | No               | `databricks`           | `databricks` |
| ClickHouse           | `clickhouse`     | `clickhouse`           | `clickhouse` |
| MySQL                | `mysql`          | `mysql`                | No           |
| SQL Server           | No               | No\*                   | No           |
| SQLite               | No               | `sqlite`               | No           |
| Apache Iceberg       | `iceberg`        | No                     | No           |
| Delta Lake           | `delta`          | No                     | No           |
| Amazon S3            | `s3`, for files  | `s3`, for files        | No           |
| Google Cloud Storage | `gcs`, for files | `gcs`, for files       | No           |

\* `dogsled load run` accepts `--dest mssql`, but it has no flags for the SQL Server
connection, so the run fails validation. To test a SQL Server connection, use
`dogsled load check --dest mssql` with flags such as `--mssql-host`.

The SQL compiler also has `mysql`, `redshift`, and `pgvector` dialects, which commands
with a `--dialect` option accept, such as `dogsled model seed load`. Dogsled doesn't run
models on these databases.

Dogsled also extracts from APIs, Model Context Protocol (MCP) servers, local files, and
other file stores, and it loads into local files and into search and vector stores.
Pipelines in `dogsled.yml` accept only some destinations. For every source type and
destination, including the destinations that pipelines accept, see
[Connectors](connectors.md).

## Drivers

Dogsled installs DuckDB, the PostgreSQL driver (`pg`), and the Amazon S3 and Google Cloud
Storage clients with its package. Install any other driver in the same project as
Dogsled, and only for the systems that you use. For example, to install the Snowflake
driver, run the following command:

```bash
npm install 'snowflake-sdk@>=3.4.0'
```

The following table lists each driver, what it's for, and the versions that Dogsled
supports:

| Package                    | Used for                                                                               | Supported versions               |
| -------------------------- | -------------------------------------------------------------------------------------- | -------------------------------- |
| `pg`                       | PostgreSQL and Redshift extraction, PostgreSQL and pgvector loading, PostgreSQL models | `^8.4.0`, installed with Dogsled |
| `snowflake-sdk`            | Snowflake loading and models                                                           | `>=3.4.0`                        |
| `@google-cloud/bigquery`   | BigQuery extraction, loading, and models                                               | `>=8.1.1`                        |
| `@databricks/sql`          | Databricks loading and models                                                          | `>=2.0.0 <3`                     |
| `mysql2`                   | MySQL extraction and loading                                                           | `>=3.22.0`                       |
| `@clickhouse/client`       | ClickHouse extraction, loading, and models                                             | `>=1.0.0`                        |
| `tedious`                  | SQL Server connection checks with `dogsled load check --dest mssql`                    | `>=18.0.0`                       |
| `better-sqlite3`           | SQLite loading                                                                         | `>=12.0.0`                       |
| `chromadb`                 | Chroma loading                                                                         | `>=1.0.0`                        |
| `@turbopuffer/turbopuffer` | Turbopuffer loading                                                                    | `>=2.0.0`                        |
| `ssh2`                     | SFTP extraction                                                                        | `>=1.17.0`                       |

Install at least the minimum version that the table lists. For Databricks, install a
2.x driver, and don't follow npm's suggestion to downgrade it. For more information, see
[What `npm audit` shows](../dependency-security.md#what-npm-audit-shows).

Snowflake extraction uses Snowflake's SQL API and needs no driver. Two authentication
methods need one more package: BigQuery access-token authentication needs
`google-auth-library` 9.0.0 or later, and PostgreSQL IAM authentication in a model
integration needs `@aws-sdk/rds-signer`.

Each release installs the packed package with every driver at the lowest and at the
highest version in its supported range, and audits both installs. For the reason behind
each minimum version, see
[Driver security minimums](../dependency-security.md#driver-security-minimums).

## Versions and releases

The following sections describe how Dogsled numbers and publishes its versions, and how
project files declare their own versions. For upgrade notes, see
[Bundler-safe project validation](../migrations/2026-08-28-bundler-safe-project-validation.md).

### Package versions

Dogsled Core is published to npm as `@bobsled-inc/dogsled` and uses `0.x` semantic
versions. The maintainers release it from CI. Each merged pull request has a Change
Type, which decides whether the merge releases and how much the version increases. Under
`0.x`, a release that contains a breaking change increases the minor version, for
example from `0.4.2` to `0.5.0`, and its GitHub release notes carry a **Breaking**
warning.

Pin an exact version in production, and read the release notes before you upgrade. For
more information, see [Pin the version](../guides/run-in-production.md#pin-the-version),
the [release notes](https://github.com/bobsled-inc/dogsled-core/releases), and
[Cutting a release](../releases.md).

### Preview releases

A preview version, such as `0.5.0-preview.1`, uses the npm `preview` dist-tag and a
GitHub prerelease, so `npm install @bobsled-inc/dogsled` doesn't install it. To install
the latest preview, run the following command:

```bash
npm install @bobsled-inc/dogsled@preview
```

### Project file versions

Each project file declares a `spec_version`. The value names the version of that file's
format, not a Dogsled package version:

- `'1'`: integrations, resources, actions, and syncs.
- `'2'`: integrations that use a `transports` list, such as `custom_api` and
  `custom_mcp` sources.
- `'0.2'`: sources (the warehouse tables that models read), models, agentic models,
  seeds, metrics, relationships, and verified queries.

For the fields of each file type, see [Project files](project-files.md).

### Deprecated fields

Dogsled accepts some deprecated field names from earlier Dogsled Cloud projects.
Validation prints a `DOGSLED_LEGACY_BLUEPRINT_KEY` warning for each one, and fails with
`--strict`. A file that sets the old name and the new name to different values fails
with `LEGACY_KEY_CONFLICT`. Some retired values, such as the model type `transform`,
fail validation with an error that names the replacement. In CI, the
[old formats](../../examples/old-formats/README.md) showcase checks the warnings, the
conflicts, and a retired destination type. For the list of deprecated names, see
[Deprecated field names](../guides/dogsled-cloud.md#deprecated-field-names).

## Support

Security fixes target the latest released `0.x` minor version, and older minor versions
don't receive fixes. To get a fix, upgrade to the latest minor version. To report a
vulnerability, follow the [Security policy](../../SECURITY.md).

Ask usage questions in
[GitHub Discussions](https://github.com/bobsled-inc/dogsled-core/discussions), and report
bugs in [GitHub issues](https://github.com/bobsled-inc/dogsled-core/issues/new/choose).
The only response target that the project states is for vulnerability reports, which the
maintainers aim to acknowledge within three business days. For every channel, see
[Support](../../SUPPORT.md).
