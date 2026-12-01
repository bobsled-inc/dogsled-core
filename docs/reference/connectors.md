# Connectors

This page lists every system that Dogsled can read from and write to: library
integrations, source types, destinations, model warehouses, and AI providers. Each
section links to the guide that shows how to use it.

## Library integrations

Dogsled ships 83 ready-made integrations, grouped by category in the following table. To
list them with their resource counts, run `dogsled integrations list`. To see the
resources and credentials of one integration, run `dogsled integrations show NAME`, where
`NAME` is the integration name. For more information, see
[Use library integrations](../guides/use-library-integrations.md).

| Category        | Integrations                                                                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| analytics       | `amplitude`, `bigquery`, `google_analytics`, `google_search_console`, `mixpanel`, `posthog`, `segment`, `snowflake`                                                                                                             |
| cloud-infra     | `cloudflare`, `datadog`, `pagerduty`, `vantage`, `vercel`                                                                                                                                                                       |
| communication   | `front`, `gong`, `pylon`, `slack`, `twilio`, `zoom`                                                                                                                                                                             |
| crm             | `apollo`, `close_crm`, `datagma`, `findymail`, `freshsales`\*, `greenhouse`, `hubspot`, `hunter`, `intercom`, `leadmagic`, `lever`, `outreach`, `peopledatalabs`, `pipedrive`, `salesforce`                                     |
| developer-tools | `bobsled_api`, `circleci`, `exa`, `github`, `gitlab`, `langsmith`, `launchdarkly`, `linear`, `sentry`                                                                                                                           |
| finance         | `brex`, `chargebee`, `quickbooks`, `recurly`, `stripe`, `xero`, `zuora`                                                                                                                                                         |
| marketing       | `customer_io`, `facebook_ads`, `facebook_pages`, `google_ads`, `instagram`, `klaviyo`, `linkedin_ads`, `mailchimp`, `marketo`, `pinterest_ads`\*, `sendgrid`, `shopify`, `smartlead`, `snapchat_ads`, `tiktok_ads`\*, `twitter` |
| productivity    | `airtable`, `bamboohr`, `calendly`, `confluence`, `fieldroutes`, `google_drive`, `google_sheets`, `jira`, `notion`, `typeform`                                                                                                  |
| support         | `freshdesk`, `helpscout`, `servicenow`, `zendesk`                                                                                                                                                                               |
| task-management | `asana`, `clickup`, `monday`                                                                                                                                                                                                    |

\* The integration's `meta.yml` has `status: untested with live API`. It passes the
catalog's schema and quality checks, but it hasn't run against the provider's live API.

`bobsled_api` reads the data shares of a data-sharing account through its `shares`
resource. For its settings, run `dogsled integrations show bobsled_api`.

Some integrations use the Model Context Protocol (MCP). `bigquery` and `snowflake` read
through local MCP servers, and `google_drive` reads through an MCP server over HTTP.
`linear` and `notion` offer MCP in addition to their GraphQL or REST API.

Seven integrations call paid APIs and run only through a plan: `apollo`, `datagma`,
`exa`, `findymail`, `hunter`, `leadmagic`, and `peopledatalabs`. For more information,
see [Extract from paid APIs](../guides/billable-extracts.md).

## Source types

The following table lists the kinds of source that an integration can read:

| Kind                     | Declared with                                                                                                      | Guide                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| REST and GraphQL APIs    | `source_type: api` or no `source_type`, or a `spec_version: '2'` integration with `http` transports                | [Extract from an API](../guides/extract-from-an-api.md)                              |
| Files                    | `source_type`: `local`, `s3`, `gcs`, `sftp`, or `vercel_blob`                                                      | [Extract from files](../guides/extract-from-files.md)                                |
| Databases and warehouses | `source_type`: `postgres`, `mysql`, `redshift`, `clickhouse`, `snowflake`, or `bigquery`                           | [Extract from databases](../guides/extract-from-databases.md)                        |
| Lakehouse tables         | `source_type`: `iceberg` or `delta`                                                                                | [Extract from databases](../guides/extract-from-databases.md#iceberg-and-delta-lake) |
| MCP servers              | A `spec_version: '2'` integration with `mcp_http` transports, or `mcp_stdio` transports for reviewed commands only | [Extract from MCP servers](../guides/extract-from-mcp.md)                            |

Structured file resources read `csv`, `jsonl`, and `parquet` files, and CSV and JSON
Lines files can also be gzip-compressed. Document resources read `pdf`, `docx`, `pptx`,
`html`, `md`, `txt`, and `eml` files.

A file resource with `source.kind: copy` copies files of any kind unchanged, from
`local`, `s3`, `gcs`, and `sftp` integrations. For more information, see
[Copy files as they are](../guides/extract-from-files.md#copy-files-as-they-are).

## Destinations

`dogsled load run --dest` accepts the values in the following table:

| Destination                                   | Value                  | Driver package                                                          |
| --------------------------------------------- | ---------------------- | ----------------------------------------------------------------------- |
| Local files (JSON Lines, CSV, Parquet, Arrow) | `local`                | None                                                                    |
| Amazon S3, Google Cloud Storage               | `s3`, `gcs`            | None: Dogsled installs `@aws-sdk/client-s3` and `@google-cloud/storage` |
| DuckDB, DuckLake                              | `duckdb`, `ducklake`   | None                                                                    |
| SQLite                                        | `sqlite`               | `better-sqlite3`                                                        |
| PostgreSQL, pgvector                          | `postgres`, `pgvector` | None: Dogsled installs `pg`                                             |
| Snowflake                                     | `snowflake`            | `snowflake-sdk`                                                         |
| BigQuery                                      | `bigquery`             | `@google-cloud/bigquery`                                                |
| MySQL                                         | `mysql`                | `mysql2`                                                                |
| SQL Server                                    | `mssql`\*              | `tedious`                                                               |
| Databricks                                    | `databricks`           | `@databricks/sql` 2.x                                                   |
| ClickHouse                                    | `clickhouse`           | `@clickhouse/client`                                                    |
| Elasticsearch                                 | `elasticsearch`        | None                                                                    |
| Chroma                                        | `chroma`               | `chromadb`                                                              |
| Turbopuffer                                   | `turbopuffer`          | `@turbopuffer/turbopuffer`                                              |

\* `dogsled load run` accepts `--dest mssql`, but it has no flags for the SQL Server
connection, so the run fails validation. To test a SQL Server connection, use
`dogsled load check --dest mssql` with flags such as `--mssql-host`.

For a service that's compatible with PostgreSQL or MySQL, use that destination. For
Databricks, install a 2.x driver and don't follow npm's suggestion to downgrade it. For
more information, see [What `npm audit` shows](../dependency-security.md#what-npm-audit-shows).
For the flags of each destination, see the [CLI reference](cli.md#dogsled-load-run).

Pipelines in `dogsled.yml` accept a subset of these destinations: `duckdb`, `bigquery`,
`snowflake`, `postgres`, `mysql`, `databricks`, `clickhouse`, `turbopuffer`, `local`,
`gcs`, and `s3`. For more information, see
[Run pipelines](../guides/run-pipelines.md#destination-types).

A copy writes each file unchanged to `STREAM/RELATIVE_KEY` at the destination, and only
to `local`, `s3`, and `gcs` destinations.

## Model warehouses

SQL models run on DuckDB, PostgreSQL, Snowflake, BigQuery, Databricks, and ClickHouse.
The `source_type` of the model integration sets the SQL dialect, and
`dogsled model compile` has no dialect option. The `--dialect` option of
`dogsled model seed load`, `dogsled model seed diff`, and the entity graph commands that
have it also accepts `mysql`, `redshift`, and `pgvector`. For more information, see
[Build models](../guides/build-models.md).

## AI providers

The following table shows which providers AI model roles in `platform.models` and embed
blocks accept:

| Provider         | `platform.models`           | Embed blocks |
| ---------------- | --------------------------- | ------------ |
| `amazon-bedrock` | Yes                         | Yes          |
| `openai`         | Yes                         | Yes          |
| `anthropic`      | Yes                         | Yes          |
| `google`         | Yes                         | Yes          |
| `openrouter`     | Yes                         | Yes          |
| `ollama`         | Yes                         | Yes          |
| `ai-gateway`     | Yes                         | No           |
| `typesafe`       | Agentic classification only | No           |
| `host`           | No                          | Yes          |

With `provider: host`, a host application supplies the embedding model. For more
information, see [Embeddings and AI providers](../guides/embeddings-and-ai.md) and
[Host-supplied embeddings](host-embeddings.md).
