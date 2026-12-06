# @bobsled-inc/embedder

The `@bobsled-inc/embedder` package adds embeddings to Dogsled protocol streams. You
run it with `dogsled embed`, between extraction and loading. This page describes the
package for contributors. For how to set up providers and embeddings in a project,
see [Embeddings and AI providers](../../docs/guides/embeddings-and-ai.md).

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own; you run it through `dogsled embed` and `dogsled pipeline`.

## Where it fits

The embedder runs between extraction and loading, either in a pipe or as a step of
`dogsled pipeline`. It does the following:

- Reads Dogsled protocol messages from standard input.
- Adds `vector` columns to the `SCHEMA` messages of the streams that you configure.
- Adds embedding arrays to `RECORD` messages.
- Rewrites `jsonl` and `jsonl+gzip` `BATCH` payloads with the embedded columns.
- Writes structured `LOG` and `METRIC` messages to standard error.

## Configuration

A configuration names a provider and model and lists the fields to embed in each
stream:

```json
{
  "provider": "openai",
  "model": "text-embedding-3-small",
  "api_key": "$OPENAI_API_KEY",
  "streams": {
    "issues": [{ "field": "body" }, { "field": "title", "as": "title_embedding" }]
  }
}
```

The configuration follows these rules:

- `provider` names an embedding provider, such as `openai`, `google`,
  `amazon-bedrock`, or `ollama`, or is `host` for a model that the host application
  supplies.
- `api_key` can be a literal value or a placeholder, such as `$OPENAI_API_KEY` or
  `${{ env.OPENAI_API_KEY }}`. A placeholder must name the provider's standard key
  variable or a variable listed in `auth_env_vars`.
- `as` is optional; an output column is named `<field>_embedding` by default.
- Output columns have the protocol type `vector` and a `dimension`. The dimension
  comes from the `dimension` field. Without it, Dogsled knows the dimension of only
  `text-embedding-3-small` (1536), `text-embedding-3-large` (3072), and the Amazon
  Bedrock model `amazon.titan-embed-text-v2:0` (1024); other models fail.
- `streams` keys are exact protocol stream names, such as `handbook__chunks` for the
  chunks of a document resource. In a `dogsled.yml` pipeline, the key is the resource
  name, `handbook`, and Dogsled resolves it.
- A vector of another length than `dimension`, or one with a value that isn't finite,
  fails the run.
- `provider: host` embeds with a model that the host application supplies:
  `{ "provider": "host", "streams": { ... } }`, with an optional `dimension` and `model`
  that must match the host's model when the run has no vector column instructions. With
  instructions, the block's `dimension` and `model` aren't checked: each column takes its
  instruction's length, and a column whose host model has another length gets null
  vectors. For more information, see
  [Host-supplied embeddings](../../docs/reference/host-embeddings.md).

## Quick start

The following sections show the two ways to run the embedder.

### Embed between extract and load

To embed records between extraction and loading, pipe the three commands together:

```bash
dogsled extract run --integration github issues \
  | dogsled embed --config ./embedder.json \
  | dogsled load run --dest duckdb --db-path ./dev.duckdb
```

`dogsled embed` and `dogsled embed run` are the same command: `dogsled embed` adds
`run` when you leave it out.

```bash
dogsled embed run --config ./embedder.json
```

### Embed in a pipeline

To embed in one `dogsled pipeline` command, pass the configuration as JSON:

```bash
dogsled pipeline \
  --integration github \
  --resource issues \
  --dest duckdb \
  --db-path ./dev.duckdb \
  --output-dir ./output \
  --embed-config-json '{"provider":"openai","model":"text-embedding-3-small","api_key":"$OPENAI_API_KEY","streams":{"issues":[{"field":"body"}]}}'
```

With `--embed-config-json`, Dogsled validates the JSON and writes it to a temporary
file with mode `0600` before it starts the embedder, so the embedder's arguments
contain no secrets. The `dogsled pipeline` arguments still contain what you pass, so
use an `api_key` placeholder instead of a literal key.

To reuse a configuration in a repository, check in a file such as `embedder.json` and
run the `extract | embed | load` pipe shown earlier.

## Output and runtime behavior

The embedder behaves as follows:

- It supports the `jsonl` and `jsonl+gzip` batch encodings.
- A `parquet` batch of a stream that it embeds fails with a validation error that
  explains what to change. Parquet batches of other streams pass through.
- It accepts the output options `--json`, `--verbose`, `--quiet`, and
  `--log-format json|pretty`.
- Streams and fields that it doesn't embed pass through unchanged.
- It keeps `STATE` messages.

## Test without a provider

To run the pipeline without calling a provider, set `DOGSLED_EMBED_STUB=1`:

```bash
DOGSLED_EMBED_STUB=1 \
dogsled extract run --integration github issues \
  | dogsled embed --config ./embedder.json \
  | dogsled load run --dest duckdb --db-path ./dev.duckdb
```

Stub mode writes vectors of zeros with the model's dimension. With `provider: host`,
it needs `dimension` in the configuration. The `api_key` placeholder must still
resolve, so set its variable even in stub mode.

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/embedder build
pnpm --filter @bobsled-inc/embedder typecheck
pnpm --filter @bobsled-inc/embedder lint
pnpm --filter @bobsled-inc/embedder test
```

## Related documentation

- [Embeddings and AI providers](../../docs/guides/embeddings-and-ai.md): model roles,
  provider checks, and embeddings.
- [Host-supplied embeddings](../../docs/reference/host-embeddings.md): the endpoint a
  host application provides for `provider: host`.
- [Protocol](../../docs/reference/protocol.md): the messages that the embedder reads
  and writes.
