# First ingest

This example extracts a local PDF and a public API resource through the same
extractor protocol and loads both into one local DuckDB file. It needs no
credentials.

## What the example shows

- Unstructured data: a local PDF parsed into document, chunk, parse-error, and
  access-control tables.
- Structured data: public GitHub repositories read from the GitHub REST API without
  authentication.
- Both sources loaded side by side into `first-ingest.duckdb`. The integration files
  in `integrations/` hold the source settings, and loader flags choose the
  destination.

## Before you begin

- Install Node.js 24 or later.
- Install Dogsled so that the `dogsled` command is on your `PATH`, or run the example
  from a source checkout.

The example needs no Amazon Bedrock access, embedding model, or API credentials. It
extracts, loads, and queries data only. To add embeddings, configure a supported
embedding provider. For more information, see
[Embeddings and AI providers](../../docs/guides/embeddings-and-ai.md).

## Run the example

To run the whole example, run the walkthrough script from this folder:

```bash
./walkthrough.sh
```

The script does the following:

1. Validates the integration and resource files.
1. Removes only the files that earlier runs of the example created.
1. Extracts the PDF and saves a small sample of the protocol messages in
   `protocol-sample.jsonl`.
1. Loads the PDF streams and up to five public GitHub repositories into
   `first-ingest.duckdb`.
1. Prints sample rows from the `first_pdf__documents`, `first_pdf__chunks`,
   `first_pdf__parse_errors`, `first_pdf__acl`, and `public_repos` tables.

In a source checkout, the script uses the repository's CLI. Elsewhere, it uses the
`dogsled` command on your `PATH`. To choose the CLI yourself, set `DOGSLED_CLI`:

```bash
DOGSLED_CLI="node ../../packages/dogsled/dist/index.js" ./walkthrough.sh
```

### Run the commands yourself

To run the same flow without the script, follow these steps:

1. Validate the files, extract and load the PDF, and query the documents table:

   ```bash
   dogsled extract validate
   dogsled extract run --integration local_docs first_pdf \
     | dogsled load run --dest duckdb --db-path ./first-ingest.duckdb --target-schema main

   dogsled query \
     "SELECT source_uri, parser_version FROM first_pdf__documents" \
     --db-path ./first-ingest.duckdb
   ```

1. Extract and load the public GitHub repositories, and query them:

   ```bash
   dogsled extract run --integration github_public public_repos --limit 5 \
     | dogsled load run --dest duckdb --db-path ./first-ingest.duckdb --target-schema main

   dogsled query \
     "SELECT name, stargazers_count FROM public_repos ORDER BY stargazers_count DESC LIMIT 5" \
     --db-path ./first-ingest.duckdb
   ```

## Authenticate to GitHub

The example reads GitHub without authentication, so GitHub applies its lower rate
limit for anonymous requests. For regular use, authenticate with a token. In
`integrations/github_public.yml`, set `auth.type` to `bearer` and
`token: ${{ env.GITHUB_API_TOKEN }}`, add `auth_env_vars: [GITHUB_API_TOKEN]` to the
integration, and set the `GITHUB_API_TOKEN` environment variable.

## What's next

- [Extract from files](../../docs/guides/extract-from-files.md): parse and chunk
  your own documents.
- [Extract from an API](../../docs/guides/extract-from-an-api.md): add
  authentication and pagination to API resources.
- [Load data](../../docs/guides/load-data.md): load into other destinations.
