# S3 and GCS document ingestion

This example extracts documents, such as PDF, DOCX, PPTX, HTML, Markdown, text, and
email files, from an Amazon S3 or Google Cloud Storage bucket. It parses the
documents, splits them into token-based chunks, and loads the results into your
warehouse. You can also add an embedding to each chunk for semantic search.

To copy the example into a new folder, run the following commands:

```bash
dogsled examples init s3-documents-ingestion
cd s3-documents-ingestion
```

Follow the section for the **one** provider that hosts your bucket.

## Amazon S3

Set `connection.bucket` in `integrations/s3_documents.yml`, and choose its
authentication method. Custom S3 endpoints require the `static_env` authentication
type, with every credential name listed in `auth_env_vars`.

To provide credentials, validate the integration, and load the documents into DuckDB,
run the following commands:

```bash
# Option A — default credential chain (IAM role / instance profile / env):
export AWS_ACCESS_KEY_ID=...
export AWS_SECRET_ACCESS_KEY=...
# Option B — explicit keys: set auth.type: static_env in the integration first.

dogsled extract validate s3_documents
dogsled extract run --integration s3_documents documents | dogsled load run --dest duckdb --db-path documents.duckdb
```

## Google Cloud Storage

Set `connection.bucket` in `integrations/gcs_documents.yml`. For an explicit service
account key, keep its variable name in `auth_env_vars`.

To provide credentials, validate the integration, and load the documents into DuckDB,
run the following commands:

```bash
gcloud auth application-default login          # provides ADC
# Or set auth.type: service_account_json + GCS_SERVICE_ACCOUNT_JSON in the integration.

dogsled extract validate gcs_documents
dogsled extract run --integration gcs_documents documents | dogsled load run --dest duckdb --db-path documents.duckdb
```

## What you get

The document extractor emits Dogsled protocol streams that load as the following
warehouse tables:

- `documents__documents`: one row for each file, with `document_id`, the source URI,
  format, text, byte length, and other fields.
- `documents__chunks`: one or more rows for each file, with `chunk_id`,
  `document_id`, `text`, `token_count`, and other fields.
- `documents__parse_errors`: one row for each file that failed to parse, because the
  resource sets `on_error: record`.

## Add embeddings

The `dogsled.yml` file has a pipeline for each provider. In your provider's pipeline,
uncomment the `embed:` block:

```yaml
embed:
  provider: amazon-bedrock
  model: amazon.titan-embed-text-v2:0
  region: us-east-1
  dimension: 1024
  streams:
    documents: [{ field: text }]
```

Then check the project and run the pipeline:

```bash
dogsled runner validate
dogsled runner run s3_documents   # or gcs_documents
```

Dogsled chains `extract -> embed -> load` and adds a `text_embedding` vector column to
`documents__chunks`. The other tables stay as they are. The key under `streams` is the
resource's name, and `text` is the only field it takes. This block signs in to Amazon
Bedrock with the AWS default credential chain. To try the pipeline without a provider,
set `DOGSLED_EMBED_STUB=1`, which writes zero vectors.

## Tuning

You can change the following resource settings:

- `source.path`: a glob pattern, relative to the bucket, that selects the keys to
  ingest.
- `parse.formats`, `parse.max_file_size_mb`, and `parse.on_error`: what to parse and
  how to handle failures.
- `chunk.strategy`: `recursive`, the default, or `paragraph`, which cuts at blank
  lines without overlap. To use `paragraph`, remove `overlap_tokens`.
- `chunk.max_tokens`, `chunk.overlap_tokens`, and `chunk.tokenizer`: the size of each
  chunk and how much consecutive chunks overlap.
