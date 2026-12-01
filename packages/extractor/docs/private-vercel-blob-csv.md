# Extract a private CSV file from Vercel Blob

Dogsled can extract one private CSV object from Vercel Blob through an object-scoped
signed HTTPS URL. The integration and resource files name the object with a stable
reference. Your application supplies the signed URL for each execution attempt through
environment variables. This page is for developers who run Dogsled from an application
or a pipeline that issues the signed URLs.

Dogsled reads the object through the signed URL. It needs no Vercel store token and no
authorization endpoint, so Dogsled never holds credentials for the store.

## Before you begin

Get the following from your object store for each execution attempt:

- A fresh signed HTTPS URL that is scoped to the object.
- The HTTPS origin of that URL, such as `https://blob.example.com`.

## Configure the integration and resource

The `blob_ref` is the Vercel Blob pathname of the object. It's relative to the provider,
and it has no leading slash. It can't contain a query, a fragment, a glob character, or
a `.` or `..` segment. The `source.path` of the resource must repeat the exact same
value. The `.csv` suffix is optional, because `format: csv` selects the parser.

To read the object, create the following two files:

```yaml
# integrations/private_attachment.yml
spec_version: '1'
type: integration
name: private_attachment
auth_env_vars: [DOGSLED_BLOB_URL, DOGSLED_BLOB_ORIGIN]
source_type: vercel_blob
connection:
  blob_ref: attachments/preview-example/project-uuid/attachment-uuid
auth:
  type: signed_url_env
  url_env: DOGSLED_BLOB_URL
  origin_env: DOGSLED_BLOB_ORIGIN
```

```yaml
# resources/private_attachment/rows.yml
spec_version: '1'
type: resource
name: rows
integration: private_attachment
source:
  kind: structured
  path: attachments/preview-example/project-uuid/attachment-uuid
  format: csv
  options:
    header: true
replication:
  method: full_refresh
output: {}
```

The `connection` block also accepts the following optional settings:

| Setting          | Default               | Allowed values             |
| ---------------- | --------------------- | -------------------------- |
| `max_bytes`      | 262,144,000 (250 MiB) | 1 to 5,368,709,120 (5 GiB) |
| `max_retries`    | 3                     | 0 to 5                     |
| `retry_delay_ms` | 250                   | 0 to 5,000                 |
| `timeout_ms`     | 120,000               | 1 to 600,000               |

Your application remains responsible for any application-specific size limit.

## Supply the signed URL

Set the two environment variables that the `auth` block names:

- `DOGSLED_BLOB_URL` contains the fresh, object-scoped signed URL.
- `DOGSLED_BLOB_ORIGIN` contains the exact HTTPS origin of that URL, with no path, query,
  or credentials.

The signed URL and its query string are secrets that are valid for one attempt. Don't
write them to pipeline YAML, state, logs, emitted metadata, or a durable task record.
Issue a new URL for every attempt. If a pipeline that you author runs the extraction,
set the same two variables in the environment of the run.

## Security checks

Dogsled enforces the following rules before and during the transfer:

- The signed URL must use HTTPS, must have no embedded credentials, and must be on the
  declared origin. The host must be public.
- The decoded path of the URL must equal `blob_ref`.
- Dogsled follows redirects itself, at most five times. Each redirect must stay on
  HTTPS, on the same origin, and on the same path.
- Dogsled never sends an authorization header.
- Error messages replace the query string of a URL with `?[redacted]`.

## Transfer behavior

The client doesn't send a `HEAD` request. It streams the `GET` response into the normal
local staging file, counts the bytes, and enforces `max_bytes`. Listing is local. It
emits the one object without remote validators, so `full_refresh` is the right
replication method. An incremental resource can download the object again, because the
listing has nothing to compare with the saved bookmark.

The client retries network failures, timeouts, and HTTP 408, 429, 500, 502, 503, and 504,
with bounded exponential backoff. The following failures aren't retried: HTTP 401 and
403, HTTP 404, redirects that leave the object, parser errors, and size violations. After
an expired or revoked URL, your application issues a new URL for a later attempt.

Dogsled reads `ETag`, `Last-Modified`, and `Content-Length` from the response when they
exist. A missing `ETag` or `Last-Modified` header doesn't prevent a load. Dogsled
computes a SHA-256 digest while it streams the body, uses `sha256:HEX` as the `ETag`, and
records the actual byte count.

Dogsled keeps the fingerprint of the first successful response across retries, and it
ignores validators from provider error pages. It fails instead of combining bytes from
different versions of the object in the following cases:

- The `ETag`, the `Last-Modified` value, or a known size changes during a retry.
- A validator or a known size exists on one successful response and is missing on the
  next.

If an interrupted response supplied none of these validators, Dogsled restarts from byte
zero. It can't prove that the later response is byte-identical, and it removes the
partial file before it retries.

Dogsled passes cancellation to both the HTTP request and the response body stream. An
interrupted transfer or a cancellation removes the partial staging file before it
returns. After the download completes, the CSV reader handles quoting, embedded newlines,
null and empty values, and type conversion. The resource option `include_file_metadata`
controls only whether the `_file_*` columns appear. Transfer validators and integrity
checks stay active when the option is omitted or `false`.

## Responsibilities

Your application owns object retention, URL renewal, the identity of the destination
table, reconciliation, and deletion of the destination table. Dogsled owns the download,
the CSV parsing, schema inference, and the protocol records.

## What's next

- [Extract from files](../../../docs/guides/extract-from-files.md): read files from
  other storage systems.
- [Private blob staging](../../../docs/reference/advanced/private-blob-snowflake-staging.md):
  stage the file in Snowflake.
