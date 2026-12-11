# Embeddings and AI providers

Dogsled calls AI models to embed text while loading and in some entity graph steps, such
as mention extraction. Agentic models reach a model through an AI executor. This guide
shows how to declare the models that Dogsled calls, check them, and add vector columns
to the data that you load.

Agentic models and entity graph steps use _model roles_: named connections that you
declare once in `dogsled.yml` and refer to by name. An embedding step names its
provider and model in its own configuration.

## Declare model roles

Model roles live under `platform.models`. A role names a provider, a model, and, for
paid providers, an environment variable that holds the key. For example, the following
configuration declares an embedding role on Amazon Bedrock and a classifier role on
OpenAI, and caps the project's daily AI spending:

```yaml
platform:
  models:
    default_embedding_v1:
      provider: amazon-bedrock
      model: amazon.titan-embed-text-v2:0
      region: us-east-1
      dimension: 1024
    classifier_v1:
      provider: openai
      model: gpt-4.1-mini
      api_key: $OPENAI_API_KEY
  budget:
    ai_cost_daily_usd: 50
```

The following table lists the providers and the credentials that each one needs:

| `provider`                                    | Credentials                                                                                                                         |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `amazon-bedrock`                              | The AWS default credential chain, or `api_key`. `region` defaults to `us-east-1`.                                                   |
| `openai`, `anthropic`, `google`, `openrouter` | `api_key`.                                                                                                                          |
| `ai-gateway`                                  | `api_key`. `model` is a `vendor/model` ID, such as `zai/glm-flash`. Dogsled maps a model family ID to the family's current version. |
| `ollama`                                      | None. `base_url` defaults to `http://127.0.0.1:11434/api`, and it must use HTTPS, or HTTP on a loopback address.                    |
| `typesafe`                                    | `api_key`. Only for agentic classification models.                                                                                  |

Every role also takes `dimension`, the vector length for an embedding role, and
`cost_budget_usd`, a cost cap for each call. `platform.budget.ai_cost_daily_usd` caps
the daily AI spending of the project. Dogsled accepts `platform.budget.per_source_rpm`
but doesn't apply it: entity graph mention extraction allows 60 requests per minute
for each source.

Dogsled rejects literal keys. Write `api_key` as an environment variable reference,
such as `$OPENAI_API_KEY` or `${{ env.OPENAI_API_KEY }}`. A role can use the standard
key name of its provider, such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, without
declaring it. List any other name in the role's `auth_env_vars`.

## Check a role

To resolve every role and report problems, run `dogsled doctor`:

```bash
dogsled doctor
```

When a role's key variable isn't set, the output is similar to the following:

```text
OK platform.models.default_embedding_v1: amazon-bedrock/amazon.titan-embed-text-v2:0 resolved
ERROR platform.models.classifier_v1: Environment variable "OPENAI_API_KEY" is not set
```

`dogsled ai test` sends a small embedding request and a small structured-generation
request through one role. When the model is known to
[take a vector length](#vector-length), the command asks for the role's `dimension`.
To test a role, run the following command:

```bash
dogsled ai test --connection default_embedding_v1
```

To check the configuration without calling the provider, set `DOGSLED_AI_TEST_STUB=1`.
The command then reports no cost and returns a vector of zeros. The vector's length is
the role's `dimension`, or three when the role has no `dimension`:

```bash
DOGSLED_AI_TEST_STUB=1 dogsled ai test --connection default_embedding_v1 --json
```

The output is similar to the following:

```text
{
  "connection": "default_embedding_v1",
  "provider": "amazon-bedrock",
  "model": "amazon.titan-embed-text-v2:0",
  "embedding": {
    "ok": true,
    "id": "sample",
    "vector": [
      0,
...
    ],
    "tokenUsage": 0,
    "costUsd": 0
  },
...
}
```

## Embed records while loading

`dogsled embed run` sits between `dogsled extract run` and `dogsled load run`. It adds
a vector column for each configured field of a stream and passes everything else
through. Its configuration is a JSON file.

The following example embeds the names of the JSONPlaceholder users from
[Get started](../getting-started.md). It calls OpenAI, so it needs a key in the
`OPENAI_API_KEY` environment variable, and OpenAI charges for the calls.

To embed the user names while loading them, follow these steps:

1. Create `embedder.json`:

   ```json
   {
     "provider": "openai",
     "model": "text-embedding-3-small",
     "api_key": "$OPENAI_API_KEY",
     "streams": { "users": [{ "field": "name" }] }
   }
   ```

1. Extract, embed, and load the users, and then query the length of the vectors:

   ```bash
   dogsled extract run --integration jsonplaceholder users --quiet \
     | dogsled embed run --config embedder.json \
     | dogsled load run --dest duckdb --db-path ai.duckdb
   dogsled query "SELECT name, len(name_embedding) AS dims FROM users LIMIT 2" --db-path ai.duckdb
   ```

   The output is similar to the following:

   ```text
   [loader] users: loaded 10 rows
   ...
   name	dims
   Leanne Graham	1536
   Ervin Howell	1536
   ```

The vector column's name is the field name followed by `_embedding`, such as
`name_embedding`, unless you set `as`. The embedder accepts the same providers as
model roles, except `ai-gateway` and `typesafe`, and also accepts
[`host`](#use-a-model-the-host-application-supplies). To run the same step in
`dogsled pipeline`, pass the configuration with `--embed-config-json`.

The DuckDB, DuckLake, BigQuery, Snowflake, PostgreSQL (with the pgvector extension),
ClickHouse, Databricks, Elasticsearch, Chroma, and Turbopuffer destinations store vector
columns. Databricks support has not been tested on a live workspace yet. MySQL, SQLite, and
SQL Server reject them. Chroma reads vectors only from
a column named `embedding` or `vector`, so set `as` to one of those names for Chroma.

## Embed in a project pipeline

A pipeline in `dogsled.yml` takes the same configuration in an `embed` block. Its
`streams` keys are the names of the pipeline's resources:

```yaml
pipelines:
  handbook:
    schedule: manual
    source: files
    destination: local
    resources: [handbook]
    embed:
      provider: openai
      model: text-embedding-3-small
      api_key: $OPENAI_API_KEY
      streams:
        handbook: [{ field: text }]
```

For a [document resource](extract-from-files.md#parse-documents), such as `handbook`,
the key stands for the resource's chunk stream, `handbook__chunks`. `text` is the only
field that the key takes, and the vector column is `text_embedding` unless you set
`as`. Dogsled loads the resource's other tables unchanged.

`dogsled embed run` and `--embed-config-json` don't read project files, so their keys
are exact stream names, such as `handbook__chunks`.

### State in pipelines that embed

A pipeline that embeds records from files saves the list of files that it read only
after embedding and loading succeed, and with several destinations only after every
destination loads. When either step fails, or you cancel the run, the next run reads and
embeds the same files again. Dogsled replaces the rows of a document, but a resource that
appends rows from files can load some of them twice. One resource that always fails keeps
the other resources of the run from saving their state, so fix it or run it separately.
If the state backend is an HTTPS service, its token must stay valid until the pipeline
saves the state.

With one destination, a pipeline that embeds records from an API or a warehouse saves
the cursor of each resource after it reads the resource. If embedding or loading fails
after that, the next run doesn't read the records that the failed run left behind. To
load them, do one of the following:

- Run the pipeline once with `--full-refresh`, which reads everything again and
  replaces the tables.
- Restore the [state](run-in-production.md#extraction-cursors) from before the failed
  run, and run the pipeline again. This can load some rows of an `append` resource
  twice.

Both options read only what the source still has. Neither brings back the changes of a
PostgreSQL `change_tracking` resource, because its replication slot has moved past
them.

## Vector length

The vector column has the length that `dimension` sets. Without a `dimension`, Dogsled
knows the length of three models: `text-embedding-3-small` (1536) and
`text-embedding-3-large` (3072) on OpenAI, and `amazon.titan-embed-text-v2:0` (1024) on
Amazon Bedrock. Every other model needs a `dimension`.

Dogsled sends a `dimension` that you set to the models that are known to take one, and
the model then returns vectors of that length. The following table lists those models:

| Provider         | Models                                             |
| ---------------- | -------------------------------------------------- |
| `openai`         | `text-embedding-3-*`                               |
| `google`         | `gemini-embedding-*`                               |
| `amazon-bedrock` | `amazon.titan-embed-text-v2`, `cohere.embed-v4`    |
| `ollama`         | All. The Ollama server decides what to do with it. |

An Ollama server earlier than version 0.11.11 ignores the request and returns vectors
of the model's own length.

For other models, set the length that the model returns. A vector of another length,
or with a value that isn't a finite number, fails the run, whatever the provider.

Each vector column records its `dimension`, and records the source column, provider,
and model in `embedded_from`, so that a query can be embedded the same way later.

## Use a model the host application supplies

With `provider: host`, the application that runs Dogsled supplies the embedding model,
so the project holds no provider or key. `model` is optional; it names the host's model id
and, without vector column instructions, fails the run when the host answers with another
one:

```yaml
embed:
  provider: host
  dimension: 1024 # optional: fail when the host's model has another length
  streams:
    handbook: [{ field: text }]
```

The application sets an HTTPS endpoint and a token in the run's environment, in
`DOGSLED_HOST_EMBEDDING_URL` and `DOGSLED_HOST_EMBEDDING_TOKEN`. For the contract, see
[Host-supplied embeddings](../reference/host-embeddings.md). With this provider only,
Dogsled doesn't send text that contains only whitespace, and gives that text a null
vector. Chroma, ClickHouse, and Turbopuffer refuse a row with a null vector.

## What's next

- [Agentic models](agentic-models.md): process rows with an AI executor that uses a
  model role.
- [Run pipelines](run-pipelines.md): declare extract, embed, and load steps in
  `dogsled.yml`.
- [Host-supplied embeddings](../reference/host-embeddings.md): the contract between
  Dogsled and an application that supplies embeddings.
- [Set up a project and check its health](setup-and-doctor.md): run `dogsled doctor`
  and fix what it reports.
