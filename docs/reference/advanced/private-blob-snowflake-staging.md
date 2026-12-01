# Load a private Vercel Blob CSV file into Snowflake

This page shows how to load one private Vercel Blob object, a CSV file, into an exact
Snowflake table through a signed URL that is scoped to that object. It's for
developers whose application stores uploads in Vercel Blob and runs Dogsled to stage
them.

For destinations and load strategies in general, see
[Load data](../../guides/load-data.md). The same project works with
`dogsled runner run` and with an application that calls `runProjectPipeline` from
`@bobsled-inc/dogsled/pipeline`. It doesn't need Dogsled Cloud.

The application that runs Dogsled, the orchestrator, is responsible for authorizing
access to the upload, for retention, for reserving and reusing the table, for
reconciling earlier attempts, and for deleting the table at the end. Dogsled reads the
file and loads the rows.

## Before you begin

An administrator must create the staging schema, such as `ATTACHMENT_STAGING`, in the
destination's existing database before the first load. Dogsled doesn't create it.

## Define the project

The project has an integration, a resource, and a pipeline. To define them, follow
these steps:

1. Create `integrations/private_upload.yml`, which names the object and the
   environment variables that hold the signed URL and its origin:

   ```yaml
   spec_version: '1'
   auth_env_vars: [PRIVATE_UPLOAD_ORIGIN, PRIVATE_UPLOAD_SIGNED_URL]
   type: integration
   name: private_upload
   source_type: vercel_blob
   connection:
     blob_ref: attachments/preview-example/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222
     max_bytes: 262144000 # 250 MiB; choose a ceiling for your own workload
   auth:
     type: signed_url_env
     url_env: PRIVATE_UPLOAD_SIGNED_URL
     origin_env: PRIVATE_UPLOAD_ORIGIN
   ```

1. Create `resources/private_upload/uploaded_csv.yml`, which reads the object as CSV:

   ```yaml
   spec_version: '1'
   type: resource
   name: uploaded_csv
   source:
     path: attachments/preview-example/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222
     format: csv
     options:
       header: true
   replication:
     method: full_refresh
   output: {} # infer columns and types from the CSV
   ```

1. Add the destination and the pipeline to `dogsled.yml`:

   ```yaml
   destinations:
     staging:
       auth_env_vars: [SNOWFLAKE_OIDC_TOKEN]
       type: snowflake
       account: MY_ACCOUNT
       username: DOGSLED_LOADER
       credentials_access_token: $SNOWFLAKE_OIDC_TOKEN
       warehouse: INGEST_WH
       database: ANALYTICS
       schema: ATTACHMENT_STAGING

   pipelines:
     private_upload_stage:
       type: extract
       schedule: manual
       runner: managed
       source: private_upload
       destination: staging
       load_strategy: full_refresh
       resources:
         - resource: uploaded_csv
           table: DS_CSV_22222222222242228222222222222222
           table_ownership_marker: temp-dataset-22222222-2222-4222-8222-222222222222
   ```

The resource's `source.path` must equal the integration's `connection.blob_ref`. Both
are the stable Vercel pathname of the object, without a leading slash, query string,
fragment, or glob characters, and with no empty, `.`, or `..` segments. The pathname
doesn't need to end in `.csv`: `format: csv` selects the parser. With an empty
`output`, Dogsled infers the columns and their types from the file.

The `table` override is an exact, unqualified table name in the destination's database
and schema. It can contain letters, digits, and underscores, and Dogsled keeps its
case. The orchestrator reserves the name before the run, and supplies the same
`table_ownership_marker` for every retry and rebuild. For the marker's rules, see
[How Dogsled guards the table](#how-dogsled-guards-the-table).

The Snowflake loader uppercases column names from the CSV header: `domain` becomes
`DOMAIN`, `Company Name` becomes the quoted identifier `"COMPANY NAME"`, and `MiXeD`
becomes `MIXED`. The table also gets the `_TIME_EXTRACTED` and `_DOGSLED_LOADED_AT`
columns. Applications that rewrite queries against the CSV need this mapping from
original header to column name. Test generated SQL that quotes an identifier with
spaces against your Snowflake account before you rely on it.

## Supply runtime values

For each attempt, the orchestrator asks its attachment service for a signed GET URL
that is scoped to the saved `blob_ref`, and then sets the following environment
variables:

| Environment variable        | Value                                                                                     |
| --------------------------- | ----------------------------------------------------------------------------------------- |
| `PRIVATE_UPLOAD_SIGNED_URL` | A fresh signed HTTPS GET URL for the object.                                              |
| `PRIVATE_UPLOAD_ORIGIN`     | The URL's trusted HTTPS origin, such as `https://example.public.blob.vercel-storage.com`. |
| `SNOWFLAKE_OIDC_TOKEN`      | A destination token that stays valid for the whole load.                                  |

Instead of a static token, a Snowflake destination can set `credentials_token_command`
to a command that prints a fresh token. Dogsled runs that command and refreshes the
token during the load.

The signed URL stays out of the project files: `blob_ref` rejects a value with a query
string, and Dogsled reads the URL only from its environment variable. A new attempt
gets a new URL. An expired or revoked URL fails with an authentication error; Dogsled
never falls back to a different object. Make sure that the URL and the destination
credentials stay valid for the whole attempt.

Dogsled replaces the query string of a URL with `?[redacted]` in its error messages.
Keep the signed URL out of your own logs too.

## Run the pipeline

After you set the environment variables, run the pipeline:

```bash
dogsled runner run private_upload_stage
```

An application can call `runProjectPipeline` with the `projectRoot` and `pipelineName`
options instead.

## How Dogsled downloads the file

Dogsled downloads the object as follows:

- It checks that `PRIVATE_UPLOAD_ORIGIN` is an HTTPS origin, and that the signed URL is
  an HTTPS URL on that origin whose path names the `blob_ref` object.
- It sends one HTTPS GET request. It doesn't need `HEAD` requests, listing, or globs.
- It takes the `ETag`, `Last-Modified`, and size from the GET response, when they're
  present. Without an `ETag`, it uses a SHA-256 digest of the content. Without
  `Last-Modified`, that metadata is null.
- It stops the transfer when the object exceeds `max_bytes`, even when the response
  has no `Content-Length`. The default is 262,144,000 bytes (250 MiB), and the maximum
  is 5,368,709,120 bytes (5 GiB).
- It retries a failed transfer up to `max_retries` times (3 by default, 5 at most).
  Each retry starts again in a clean temporary file. If the `ETag`, `Last-Modified`,
  or size changes between attempts, the download fails. Each attempt times out after
  `timeout_ms` milliseconds (120,000 by default, 600,000 at most).
- It follows up to five redirects, and only to HTTPS URLs on the same origin that name
  the same object. It never sends the signed URL to another host.
- When the run is canceled, it stops the transfer and removes the partial download.

## How Dogsled guards the table

For a load with a `table_ownership_marker`, Dogsled guards the Snowflake table as
follows:

- It requires the staging schema to exist already.
- It creates the reserved table and sets the marker as the table's comment in one
  `CREATE TABLE IF NOT EXISTS` statement.
- Before it changes the table, including on a rebuild or a retry, it checks that the
  table's comment still equals the marker.
- The load fails when the schema is missing, when privileges are insufficient, or when
  the table exists with a different marker.

The marker must be 1 to 256 characters long, without leading or trailing spaces.
`table_ownership_marker` requires a `table` override, and exactly one destination of
type `snowflake`, `bigquery`, `databricks`, or `postgres`.

Before it rebuilds the same table, the orchestrator must make sure that no earlier
attempt is still loading it. Dogsled doesn't delete the final table.

## What's next

- [Extract from files](../../guides/extract-from-files.md): other file sources and
  formats.
- [Run pipelines](../../guides/run-pipelines.md): declare pipelines in `dogsled.yml`
  and run them with `dogsled runner run`.
- [Dogsled Cloud and Dogsled Core](../../guides/dogsled-cloud.md): embed Dogsled in an
  application, and the fields that only an orchestrator reads.
