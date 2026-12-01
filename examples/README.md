# Examples

These example projects use fictional data to show Dogsled features from start to
finish. Each folder has a README that explains what the example shows and how to run
it.

## Showcases

The following examples have an automated check, `showcase.mjs`, that runs in CI
without an account or credentials:

| Example                                           | What it shows                                                                                 |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [golden-path-quickstart](golden-path-quickstart/) | CSV files loaded into DuckLake, a SQL model, a local API source, and `source-query`           |
| [mock-api-pipeline](mock-api-pipeline/)           | An authenticated HTTPS API with pagination, batching, and resource selection                  |
| [incremental-cursors](incremental-cursors/)       | A saved cursor and two incremental loads without duplicate rows                               |
| [fan-out](fan-out/)                               | One extraction loaded into DuckDB, PostgreSQL, and JSON Lines files                           |
| [models-full](models-full/)                       | Seeds, model dependencies, views, tables, incremental models, expectations, and two databases |
| [semantic-layer-vq](semantic-layer-vq/)           | Metrics, relationships, and verified queries over an API                                      |
| [doctor-skills](doctor-skills/)                   | Project Skills, the Project guide, and `dogsled doctor`                                       |
| [osi-roundtrip](osi-roundtrip/)                   | Apache Ossie (incubating) round trips for semantic models and customer ontologies             |
| [postgres-pipeline](postgres-pipeline/)           | Loading into PostgreSQL, load timestamps, models, and expectations                            |
| [agentic-mock](agentic-mock/)                     | An agentic model with a test executor, a token budget, a crash, and a resumed run             |
| [explorer-smoke](explorer-smoke/)                 | Dogsled Explorer pages and the pipeline builder export in a browser                           |
| [multi-warehouse-ecom](multi-warehouse-ecom/)     | A shop project across DuckDB and PostgreSQL with a model that joins both                      |
| [secret-redaction](secret-redaction/)             | Secrets that never appear in output, errors, or saved files                                   |
| [network-audit](network-audit/)                   | A check that the CLI connects only to the services that you configure                         |
| [old-formats](old-formats/)                       | Deprecated field names, conflicting field names, and rejected configuration                   |

### Run the showcases

To run the showcases, you need a source checkout of Dogsled Core and the following
tools:

- Node.js 24 or later, pnpm, and Docker. Docker runs a temporary PostgreSQL server
  for the showcases that need one.
- OpenSSL, which creates temporary certificates for the local HTTPS test API.
- On Linux, `strace`, which the network audit uses.

To run every showcase, run the following commands from the repository root:

```bash
pnpm run setup
pnpm exec playwright install chromium
pnpm e2e
```

To run one showcase, run `pnpm e2e:NAME`, where `NAME` is the folder name, for
example `pnpm e2e:golden-path-quickstart`.

To test the packed npm package instead of the source build, run
`pnpm e2e:outsider`. This command packs the CLI, installs the tarball in a clean
Linux container with no npm token or workspace, and runs the showcases against that
installation. Explorer isn't part of the package, so this run skips the Explorer
check. To test another installation, set `DOGSLED_E2E_CLI` to the absolute path of
its `bin/cli.mjs` file.

## More examples

The following examples need your own credentials or warehouses, unless their README
says otherwise:

| Example                                                   | What it shows                                                              |
| --------------------------------------------------------- | -------------------------------------------------------------------------- |
| [first-ingest](first-ingest/)                             | A local PDF and a public API loaded into the same DuckDB file              |
| [agentic-pairs](agentic-pairs/)                           | An agentic model with a real provider executor and a loop executor         |
| [entity-resolution-sdk](entity-resolution-sdk/)           | Entity resolution specs, document mentions, relationships, and a typed SDK |
| [mixed-models](mixed-models/)                             | One model that joins an API source with tables in two warehouses           |
| [cross-warehouse](cross-warehouse/)                       | Models that read from Databricks and Snowflake and publish to Databricks   |
| [multi-connection](multi-connection/)                     | One model project with Snowflake and BigQuery connections                  |
| [snowflake-materializations](snowflake-materializations/) | Snowflake views, tables, an incremental model, and a dynamic table         |
| [syncs/duckdb-to-webhook](syncs/duckdb-to-webhook/)       | A sync from a DuckDB table to a webhook action                             |
| [fieldroutes](fieldroutes/)                               | Starter models for the FieldRoutes integration                             |

## Examples bundled with the CLI

The `@bobsled-inc/dogsled` package also ships four example projects. To list them, run
`dogsled examples list`, and to copy one into a folder, run
`dogsled examples init NAME`. The following examples are included:

- [demo](../packages/dogsled/examples/demo/README.md): extract from REST and GraphQL
  APIs, build semantic models, and query the results in DuckDB.
- [retail](../packages/dogsled/examples/retail/README.md): the project for the Retail
  guided tutorial, with synthetic sales, stock, and review data.
- [s3-documents-ingestion](../packages/dogsled/examples/s3-documents-ingestion/README.md):
  parse documents from an Amazon S3 or Google Cloud Storage bucket.
- [tv-night](../packages/dogsled/examples/tv-night/README.md): the walkthrough for the TV
  Night guided tutorial.
