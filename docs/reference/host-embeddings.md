# Host-supplied embeddings

This page is the contract between Dogsled and a host application that supplies an
embedding model. A host application is a program that runs Dogsled as a library or
starts its CLI. With `provider: host`, the project names no provider, model, or key:
Dogsled sends text to one endpoint that the host application sets for the run. To embed
with your own provider and key instead, see
[Embeddings and AI providers](../guides/embeddings-and-ai.md).

## Configuration

The following pipeline in `dogsled.yml` embeds the `text` field of the `handbook`
resource with the host's model:

```yaml
pipelines:
  handbook:
    schedule: manual
    source: files
    destination: local
    resources: [handbook]
    embed:
      provider: host
      dimension: 1024
      streams:
        handbook: [{ field: text }]
```

An embed block with `provider: host` takes the following fields:

| Field           | Description                                                                                                                                                                                                                                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`      | `host`.                                                                                                                                                                                                                                                                                                                          |
| `streams`       | The fields to embed, as for every provider. For a document resource, the key is the resource name and the only field is `text`.                                                                                                                                                                                                  |
| `dimension`     | Optional. Without vector column instructions, if the host's model has a different length, the run fails before it writes anything. With instructions, each instruction's `dimensions` applies instead: a column whose host model has another length gets null vectors, and its text still loads. Dogsled never sends this value. |
| `model`         | Optional. The exact id of the host's model: 1 to 200 printable ASCII characters without `"`, `'`, `\`, or backticks. See [Model](#model).                                                                                                                                                                                        |
| `auth_env_vars` | Accepted and unused. Dogsled adds the names that a host declares to every embed block.                                                                                                                                                                                                                                           |

Dogsled refuses `api_key`, `region`, `base_url`, and `cost_budget_usd` in a
`provider: host` block. `platform.models` has no `host` provider.

### Model

Without [vector column instructions](vector-column-labels.md), `model` works like `dimension`:
Dogsled compares it with the `model.id` of the host's first response, and if they differ,
the run fails before it writes anything. Dogsled doesn't send the value.

With vector column instructions, which only a host application can give, every request
names the instructed model of the vector column that it fills, and `model` doesn't choose
a column's model; a run reports it as `requestedModel` when it differs. Dogsled doesn't
check `dimension` in such a run either: each column's instruction sets its length. See
[Requested models](#requested-models).

## Environment

The host application sets the following variables in the run's environment:

| Variable                       | Value                                                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------- |
| `DOGSLED_HOST_EMBEDDING_URL`   | The endpoint: an `https` URL without credentials, a fragment, spaces, or control characters. |
| `DOGSLED_HOST_EMBEDDING_TOKEN` | A bearer token for the endpoint: printable ASCII characters without spaces.                  |

`@bobsled-inc/dogsled/pipeline` exports these names as `HOST_EMBEDDING_URL_ENV` and
`HOST_EMBEDDING_TOKEN_ENV`. If a run needs the variables and one or both are missing, the
run stops with a validation error before it starts anything.

The endpoint must use HTTPS, even on the same machine, and Dogsled checks its certificate.
If `NODE_TLS_REJECT_UNAUTHORIZED=0` is set, Dogsled refuses to connect. To trust a private
certificate authority, use `NODE_EXTRA_CA_CERTS` instead. A redirect fails the run.

The embed stage gets its environment when it starts, and it runs for as long as
extraction does. The token must stay valid until the stage ends.

Dogsled refuses the two names wherever a project or a host names a credential: in
`auth_env_vars`, `declaredEnvNames`, and `declaredSecretNames`, and in every placeholder or
`*_env` field of a source, destination, connection, action, model, or reviewer. Pass them
only in the run's environment. Don't put them in a `secrets` map or in a list of declared
names.

## Requests

Dogsled sends every request as a `POST` to the endpoint, with the following headers:

| Header            | Value                                                                         |
| ----------------- | ----------------------------------------------------------------------------- |
| `Authorization`   | `Bearer TOKEN`, where `TOKEN` is the value of `DOGSLED_HOST_EMBEDDING_TOKEN`. |
| `Content-Type`    | `application/json`                                                            |
| `Accept`          | `application/json`                                                            |
| `Idempotency-Key` | A UUID for the batch. Every attempt at the same batch sends the same UUID.    |

The request body has the following form:

```json
{
  "inputs": [{ "id": "0", "text": "Escalate refunds over 500." }],
  "purpose": "document"
}
```

Treat `id` as opaque and return it unchanged. Ignore keys that you don't recognize. A run
with vector column instructions also sends a `model` key; see [Requested models](#requested-models).

The first request has `"inputs": []`. Dogsled sends it before any text and before it
writes a table's schema, to learn the model and its limits. A run with vector column
instructions sends one first request for each instructed model. Each later request holds at
most `limits.maxInputs` inputs, and fewer when the body would exceed 4 MiB of UTF-8. At
most four requests run at the same time.

## Responses

Respond with a 2xx status. To keep the vectors short, the model in the following examples
has two dimensions.

The following example responds to the first request, which has no inputs:

```json
{
  "model": { "provider": "acme", "id": "acme-embed-1", "dimensions": 2 },
  "limits": { "maxInputs": 32, "maxInputCharacters": 32000 },
  "results": []
}
```

The following example responds to the request in [Requests](#requests):

```json
{
  "model": { "provider": "acme", "id": "acme-embed-1", "dimensions": 2 },
  "results": [{ "id": "0", "embedding": [0.12, -0.03] }],
  "usage": { "tokens": 7 }
}
```

A response follows these rules:

| Field                       | Rule                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `model.provider`, `.id`     | 1 to 200 printable ASCII characters. Dogsled records them unchanged with each vector column.                      |
| `model.dimensions`          | An integer from 1 to 16,384: the length of every vector.                                                          |
| `limits`                    | Optional. Dogsled reads it from the first response only.                                                          |
| `limits.maxInputs`          | 1 to 100. The default is 32.                                                                                      |
| `limits.maxInputCharacters` | 1 to 200,000 JavaScript string units (UTF-16). The default is 32,000.                                             |
| `limits.retryBudgetSeconds` | Optional. 1 to 900: how long Dogsled keeps retrying a request. See [Failures](#failures).                         |
| `results`                   | One entry for each input, in any order. Empty for the first request.                                              |
| `results[].id`              | The `id` of an input. Each `id` appears once.                                                                     |
| `results[].embedding`       | `model.dimensions` finite numbers. An entry has either `embedding` or `error`, not both.                          |
| `results[].error`           | A code for an input that you refuse: a lowercase letter, then up to 63 lowercase letters, digits, or underscores. |
| `usage.tokens`              | Optional. A non-negative integer.                                                                                 |

The model must stay the same in every response of a run. In a run with vector column
instructions, which asks for a model in each request, every response must name the model
that its request asked for. If the model changes between
runs, rows that Dogsled loaded earlier keep the vectors of the earlier model, so run the
pipeline once with `--full-refresh`. The first response can be up to 64 KiB and any other
response up to 16 MiB, counted after decompression. Dogsled ignores keys that aren't listed
in the preceding table.

## Refused inputs

An entry with `error` leaves that row's vector null, and the run continues. A code that
doesn't match the rule counts as `unknown`. Once for each stream, Dogsled logs a warning
with the counts by code, and never with a text or an `id`:

```json
{
  "_v": 1,
  "type": "LOG",
  "level": "warn",
  "message": "The embedding provider refused 3 inputs in stream \"handbook__chunks\", and their vectors are null (too_long: 2, unsupported_text: 1)",
  "time": "2026-01-01T00:00:00.000Z",
  "event": "embedding.inputs_rejected",
  "attributes": {
    "stream": "handbook__chunks",
    "counts": { "too_long": 2, "unsupported_text": 1 }
  }
}
```

`counts` holds at most 20 codes; any further codes count under `other`. A run with
`--quiet` prints only errors, so it leaves out this warning.

## Requested models

A run with [vector column instructions](vector-column-labels.md) doesn't write the vectors of
two models into one column, so it tells the host which model to use. A label can't guard
against every writer; see
[What a label can't guarantee](vector-column-labels.md#what-a-label-cant-guarantee). Every
request of such a run, the first one too, has a `model` key with the exact model id:

```json
{
  "inputs": [{ "id": "0", "text": "Escalate refunds over 500." }],
  "purpose": "document",
  "model": "acme-embed-1"
}
```

Embed with that model and return its id in `model.id`, or respond with status 409 and the
following body:

```json
{ "error": "model_unavailable" }
```

Dogsled reads at most 4 KiB of a 409 body and never logs it. When the host can't embed with
a column's model, or answers with another model, that column's rows get null vectors, and
their text still loads. Dogsled never uses another model for the column, and its other
columns embed as usual. If this happens after some rows have vectors, the remaining rows of
that model get null vectors. Under the code `model_unavailable`, `embedding_inputs_rejected`
counts each text of that model that got a null vector because of the refusal: every text of
the batch of requests that met it, since none of their vectors are used, and every text
already waiting for the next batch. Rows read after the refusal aren't sent and don't count
there. Every row of the column that got a null vector because the column
isn't usable this run, or because its request was refused, counts in the column's
`rowsWithoutVector`. A row the host returns without a vector counts in `rowsRefused`
instead. The run reports each column in an
[`embedding.vector_column` event](vector-column-labels.md#reports).

In a load that is a full refresh, a column that the table already has is protected from a
model that doesn't work. If the host answers 409 `model_unavailable` for its model, or the
model has another length than the instruction, the run stops with exit code 1 before it
writes the stream's schema, and nothing in the table changes. Before a full refresh drops a
column, which a rebuild or a [move](vector-column-moves.md) does, the embed stage also sends
one request with a single short fixed text (`Dogsled embedding check.`, purpose `document`)
for each such model, once per run, with the usual retries. Any failure of that request, or a
response without a vector of the instructed length, stops the run in the same way. The text
counts in no report. A host that bills or logs requests sees this one extra request. See
[Full refresh](vector-column-labels.md#full-refresh).

A run without vector column instructions sends no `model` key, and a 409 status fails the run as
before.

Chroma, ClickHouse, and Turbopuffer need a vector in every row. A null vector fails the
load there, so a run with refused inputs continues only with other destinations.

## Failures

The following table shows how Dogsled handles each kind of failure:

| What happens                                                 | What Dogsled does                                                                                                                                                 |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status 408, 429, or 5xx, a timeout, or a network error       | Tries four times or more with `limits.retryBudgetSeconds`, then fails the run.                                                                                    |
| Status 401 or 403                                            | Fails the run without retrying the token.                                                                                                                         |
| Any other status, a redirect, or a response that isn't valid | Fails the run without retrying.                                                                                                                                   |
| A different model in a later response                        | Fails the run without retrying. With a requested model, writes null vectors.                                                                                      |
| Status 409 `model_unavailable` for a requested model         | Writes null vectors for that model's columns, without retrying. A full refresh of a table that already has the column stops instead, before it changes the table. |
| A model other than the requested one in the first response   | Writes null vectors for that model's columns.                                                                                                                     |

Each attempt has 60 seconds, including the time to read the body. Between attempts,
Dogsled waits with exponential backoff and jitter. It also waits at least as long as a
`Retry-After` header in whole seconds, up to 30 seconds. When one request fails, Dogsled
cancels the others.

When the first response sets `limits.retryBudgetSeconds`, Dogsled gives each later request at
least four attempts, and after that keeps retrying until that many seconds have passed since
its first attempt. The wait between attempts doubles up to 30 seconds, with jitter. After the
fourth attempt, Dogsled gives up when the next wait would end after the budget, for example
when `Retry-After`, which Dogsled honours up to 30 seconds, asks for longer than the time
left. An attempt that starts within the budget can still take its full 60 seconds. So a
request can fail up to a minute after its budget, or later if its first four attempts take
longer: four attempts can take up to five and a half minutes, as without a budget.

With a budget, when one request fails, the attempts already on the way finish instead of
being cancelled, but no request makes a further attempt. Dogsled waits up to 60 seconds for
them, but doesn't use their vectors, because the run fails, or because a refused model's rows
get null vectors. It starts no further request for those texts. A host that answers 429 when
a shared rate limit is reached can set the budget to cover a burst instead of failing the run.

The budget doesn't cover the first request, which asks for the limits and is tried four
times, so don't rate-limit it: it has no inputs. Every attempt at a batch sends the same
`Idempotency-Key`, so keep each key for at least the budget plus 60 seconds, and never less
than six minutes.

There is no fallback to another provider and no price list, so
`cost_budget_usd` and `platform.budget` don't apply.

A failed run doesn't save which files it read, so the next run
[embeds them again](../guides/embeddings-and-ai.md#embed-in-a-project-pipeline).

## Text

Dogsled cuts each text to `limits.maxInputCharacters` without splitting a surrogate pair. In a
run with vector column instructions, each column's texts are cut to the limit of that
column's own model.
That's the only limit: the 8,191-token limit of the other providers doesn't apply, and
Dogsled doesn't count tokens, because it doesn't know your model's tokenizer. To refuse
an input that is too long for your model, return a code such as `too_long`. Dogsled warns
once for each stream and field about texts that it cuts.

A null or empty value gets a null vector, and Dogsled doesn't send it. The same applies to
a text that is empty after JavaScript's `trim()`, before or after a cut. This rule applies
only to the `host` provider.

## Metrics

Dogsled reports the following counters in its `METRIC` messages:

| Metric                       | Counts                                                                                                                                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `embedding_api_calls`        | Batches sent to the endpoint, including one refused with `model_unavailable`. A retried batch counts once. The first request of each model, which asks for the model and limits, doesn't count. |
| `embedding_inputs_rejected`  | Inputs that the host refused.                                                                                                                                                                   |
| `embedding_tokens_processed` | The sum of `usage.tokens`.                                                                                                                                                                      |
| `embedding_tokens_truncated` | Texts cut to `limits.maxInputCharacters`.                                                                                                                                                       |
| `embedding_characters_sent`  | Characters of the texts sent, in JavaScript string units. Only runs with vector column instructions.                                                                                            |

## Security

Dogsled limits which processes receive the endpoint and token:

- In a pipeline run, only the embed stage of a `provider: host` block gets the endpoint and
  token. Dogsled removes them from the environment of the extract, load, and state
  processes, and from the embed stage of any other provider.
- The commands that `dogsled` delegates to another process, such as `extract`, `load`,
  `model`, `entity-graph`, and `query`, don't get them. `dogsled embed` removes them from
  its own environment after it reads its configuration, so no process that it starts
  inherits them.
- This keeps the values away from project files and from processes that don't need them.
  It isn't a boundary against code that runs as the same user, which can read the
  environment of another process. Any other program that starts with the variables set
  inherits them.
- Dogsled never writes the endpoint or the token to a file, a process argument, a message
  on standard output, or saved state. The output of a pipeline run and its result have
  both values redacted.
- Errors have fixed wording plus an HTTP status, a network error code, or the stream and
  line of input that isn't valid JSON. They never include the URL, the token, a request or
  response body, a text, or an `id`.

## Test without a host

With `DOGSLED_EMBED_STUB=1`, Dogsled sends nothing and needs neither variable. The embed
block must set `dimension`. Dogsled writes zero vectors and records the provider `host`
and the model `stub`.
