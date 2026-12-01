# Environment variables

This page lists the environment variables that change how Dogsled behaves, and the rules
for the credential names that project files reference. Dogsled reads credentials only
from environment variables that your files name, such as `${{ env.STRIPE_API_KEY }}` or
`$PG_PASSWORD`, and you choose those names.

## Output

The following variables control command output:

| Variable                | Effect                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `DOGSLED_OUTPUT_FORMAT` | `json` or `text`: the output format of commands that print JSON automatically when standard output isn't a terminal. |
| `CI`                    | `1` or `true` makes those commands print JSON.                                                                       |
| `NO_COLOR`              | Any value turns off colored output, as `--no-color` does.                                                            |

Those commands choose the output format in the following order: the `--json` flag,
`DOGSLED_OUTPUT_FORMAT`, `CI`, and then JSON when standard output isn't a terminal.
`dogsled model run` is an exception: it prints JSON only with `--json`, with
`DOGSLED_OUTPUT_FORMAT=json`, or when `CI` has any value, even `0` or `false`. It prints
text when you pipe or redirect its output, and it ignores `DOGSLED_OUTPUT_FORMAT=text`.

## Network safety

By default, Dogsled refuses to connect to loopback and private addresses. The following
variables relax specific checks:

| Variable                                | Effect                                                                                                                                                                                                                                                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS` | `1` lets extraction, actions, and the state backend connect to loopback and private addresses. Set it for databases, APIs, and Model Context Protocol (MCP) servers on your own machine or network. Cloud metadata and link-local addresses stay blocked.                                                            |
| `DOGSLED_ALLOW_PRIVATE_OAUTH_HOSTS`     | `1` allows Snowflake OAuth token endpoints on private addresses.                                                                                                                                                                                                                                                     |
| `DOGSLED_ENTITY_GRAPH_ALLOW_REMOTE`     | `1`, together with `dogsled entity-graph serve --allow-remote`, lets the entity API, which has no authentication, listen on an address other than loopback. The flag without the variable is an error.                                                                                                               |
| `DOGSLED_MCP_ALLOW_UNFILTERED`          | `1`, together with `dogsled mcp serve --allow-unfiltered`, allows MCP reads from declared sources without a permission adapter or principal. Setting only one of them is an error. The `mcp.unfiltered_in_production` check of `dogsled doctor` warns when it's set, and fails when `NODE_ENV` is also `production`. |

## State and credentials

The following variables set where extraction state is kept and how Dogsled gets
credentials at run time:

| Variable                            | Effect                                                                                                                                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOGSLED_STATE_BACKEND`             | Where extraction state is kept: `file://PATH` or an `https://` URL. `--state-backend` takes precedence.                                                                                                                                   |
| `DOGSLED_STATE_AUTH_ENV`            | The name of the variable that holds the bearer token for an HTTPS state backend. `--state-auth-env` takes precedence.                                                                                                                     |
| `DOGSLED_CREDENTIALS_TOKEN_COMMAND` | A command that prints a fresh access token as JSON: `access_token`, and `expires_at` (Unix time in seconds) or `expires_in` (seconds). Model runs, including agentic models, and entity graph commands use it for BigQuery and Snowflake. |
| `DOGSLED_MATCH_KEY_SECRET`          | The key for `hmac_sha256` standardize transforms in models and entity resolution. Required when you use them.                                                                                                                             |

## Models and queries

The following variables change how models and queries run:

| Variable                                                                                                     | Effect                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `DOGSLED_XWH_STAGING_FORMAT`                                                                                 | `jsonl` (default) or `parquet`: the format that cross-warehouse models use to copy data between warehouses. Any other value is an error. |
| `DOGSLED_XWH_SOURCE_TIMEOUT_S`                                                                               | A timeout in seconds for each source that a cross-warehouse model copies. There's no timeout by default.                                 |
| `DOGSLED_MODEL_SPEC_DEBUG_SQL`                                                                               | Any non-empty value adds the generated SQL to the error when Dogsled can't transpile a model's SQL.                                      |
| `DOGSLED_QUERY_INFLIGHT_DEDUP`, `DOGSLED_QUERY_INCREMENTAL_REFRESH`, `DOGSLED_QUERY_PARTIAL_MATERIALIZATION` | Experimental optimizations for `dogsled source-query` and lazy API sources, off by default. `1`, `true`, `yes`, or `on` turns one on.    |

## AI and testing

The following variables affect AI providers, embeddings, and tests:

| Variable                                                     | Effect                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOGSLED_AI_TEST_STUB`                                       | `1` makes `dogsled ai test` return a zero vector and a fixed generation result without calling the provider.                                                                                                                                                                        |
| `DOGSLED_EMBED_STUB`                                         | `1` makes embed stages write zero vectors, and the entity graph's semantic triage use synthetic vectors, without calling a provider. Not for production data.                                                                                                                       |
| `DOGSLED_EMBEDDER_TMP_DIR`                                   | The folder where `dogsled embed` writes rewritten `BATCH` files. The default is `/tmp`. `dogsled pipeline` sets it for its own embed stage.                                                                                                                                         |
| `DOGSLED_HOST_EMBEDDING_URL`, `DOGSLED_HOST_EMBEDDING_TOKEN` | Set by a host application for an embed block with `provider: host`. Reserved: no project file or list of declared names can use them. Dogsled refuses the endpoint when `NODE_TLS_REJECT_UNAUTHORIZED=0`. For more information, see [Host-supplied embeddings](host-embeddings.md). |
| `OPENAI_API_KEY`                                             | Read directly by the entity graph's semantic triage, which embeds candidate pairs, by default with `text-embedding-3-small`.                                                                                                                                                        |
| `DOGSLED_CLI`                                                | The command that `dogsled learn` uses to run lessons. The default is `dogsled`. `--cli` takes precedence.                                                                                                                                                                           |

## Credential names

Dogsled resolves an environment variable that a project file references only when the
name is declared. This keeps a project file from reading arbitrary variables from the
environment.

### Declared names

Dogsled checks declarations as follows:

- Integration placeholders and `*_env` fields in a CLI run resolve only names that the
  integration lists in `auth_env_vars`. A built-in integration also uses the names that its
  `meta.yml` lists in `auth_setup`.
- Pipeline destinations and webhook actions declare their own names in `auth_env_vars`.
- Project validation, as in `dogsled doctor` and `validateProjectPipelines`, warns when an
  integration or action references a name that its `auth_env_vars` doesn't list. The
  name isn't an error there, because requests reject it when they run.
- `dogsled extract validate` reports an undeclared name in an integration or its
  resources as an error and exits with code 1.
- A pipeline run, such as `dogsled pipeline` or `dogsled runner run`, fails with a
  validation error (exit code 2) when a destination references an undeclared name.

### Reserved names

Dogsled reserves the following names for API and MCP requests: `ANTHROPIC_API_KEY`,
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `DATABASE_URL`,
`DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS`, `GH_TOKEN`, `GITHUB_TOKEN`,
`GOOGLE_APPLICATION_CREDENTIALS`, `NPM_TOKEN`, `OPENAI_API_KEY`, `PGPASSWORD`,
`SLACK_BOT_TOKEN`, and `SLACK_TOKEN`.

A reserved name stays blocked in explicit maps, and project YAML can't enable it, even
through `auth_env_vars`. A reserved name resolves only in the following cases:

- The host supplies it for the run, with `declaredEnvNames` on `runProjectPipeline`, or
  with `declaredSecretNames` and an injected secrets map.
- In a CLI run with no host, a built-in source uses it, and the integration and every
  selected resource are the shipped files.

A project copy of a built-in source, or a project resource on one, must use a different
variable name.

### AI model key names

AI model profiles accept the following standard key names without a declaration. Each
name applies only to its own provider:

| Provider         | Standard key names                                                 |
| ---------------- | ------------------------------------------------------------------ |
| `amazon-bedrock` | `AWS_BEARER_TOKEN_BEDROCK`                                         |
| `openai`         | `OPENAI_API_KEY`                                                   |
| `anthropic`      | `ANTHROPIC_API_KEY`                                                |
| `google`         | `GOOGLE_GENERATIVE_AI_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_API_KEY` |
| `openrouter`     | `OPENROUTER_API_KEY`                                               |
| `ai-gateway`     | `AI_GATEWAY_API_KEY`                                               |
| `typesafe`       | `TYPESAFE_API_KEY`                                                 |

Any other name needs `auth_env_vars` or a host declaration.

### Declarations from host applications

A host application that runs Dogsled as a library can declare names without changing the
project's YAML:

- **API requests:** pass `{ secrets, declaredSecretNames: Object.keys(secrets) }` to the
  request functions for `${{ secrets.NAME }}` templates. This option doesn't authorize
  `${{ env.NAME }}` or a fallback to the process environment. A reserved name resolves
  here only when it's both in the injected `secrets` map and listed in
  `declaredSecretNames`; a reserved name that exists only in the ambient environment stays
  blocked.
- **Pipeline runs:** pass `declaredEnvNames` with `options.env` to `runProjectPipeline`.
  Each declared name must exist in that map. These declarations cover source credentials
  and destination references. `DOGSLED_HOST_EMBEDDING_URL` and
  `DOGSLED_HOST_EMBEDDING_TOKEN` can't be declared: pass them in `options.env`, and only a
  `provider: host` embed stage gets them. Leave them out of every `secrets` map too.
- **Model runs:** pass `declaredSecretNames` with an explicit `secretResolver` to
  `runProject` and `createAgenticHost`. The declarations authorize only the listed names
  through that resolver, including checkpoint and cross-warehouse interpolation. The
  default CLI resolver still requires declarations in YAML.
- **Validation and compilation:** pass `declaredEnvNames` to `validateProjectPipelines`,
  `resolveProjectPipelines`, `loadProjectPipelineConfig`, `generateProjectManifest`,
  `loadDogsledConfig`, and `parseReverseEtlProject`, and `declaredSecretNames` to
  `resolveAgenticModel`. Listed names count as declared for pipeline embeddings and
  `platform.models` profiles. Validation never reads their values. Without the option,
  undeclared custom key names stay errors. The resolved configuration carries these names
  in each profile's `auth_env_vars`, so use it only inside the host that declared them.
  Don't persist it or pass it to a resolver backed by `process.env`.

A host that runs every model profile with its own executor and signs in to the model
provider itself can pass `hostManagedModelAuth: true` to the same validation, compile,
and reverse ETL functions, and to `runProjectPipeline`, `createAgenticHost`, and
`resolveAgenticModel`. Each `platform.models` profile's own `api_key` name then counts as
declared. Placeholders stay unchanged, and Dogsled reads no value. Pipeline embeddings,
integrations, actions, and destinations keep their declaration rules. With
`hostManagedModelAuth`, always pass an explicit `secretResolver`, and leave the option off
if you use the built-in Jev executor. If Jev runs anyway, it resolves the key only through
its explicit `secretResolver` and fails when the key is missing. The option defaults to
`false`, and no CLI command sets it.

The Project Skills functions (`loadProjectSkills`, `getProjectSkill`,
`validateProjectSkills`, `buildProjectSkillsManifest`, and
`buildProjectSkillReferenceCatalog`) read only model and pipeline names to check Skill
references. They check the structure of the pipeline configuration but not its
credential declarations, so they need neither option. They still accept both for
compatibility.

### S3-compatible endpoints

A custom S3 endpoint, such as MinIO or Cloudflare R2, requires `static_env` credentials
with every name declared, including `session_token_env`. `default_chain` credentials work
only without a custom endpoint. Flags that you pass directly to `dogsled load run` can
still reference environment variables explicitly.

### PostgreSQL IAM authentication

PostgreSQL IAM authentication requires an AWS RDS endpoint and the `@aws-sdk/rds-signer`
package. Other hosts require password authentication with declared environment variable
names. For more information, see
[IAM database authentication](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.html)
in the AWS documentation.
