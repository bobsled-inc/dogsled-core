# Project files

This page lists the files in a Dogsled project and their fields. Use it to look up a
field; the guides show each file in use. `dogsled doctor` checks that every project file
parses, and the `validate` commands, such as `dogsled extract validate`, report a field
that's missing, misspelled, or of the wrong type.

## How Dogsled finds files

Dogsled reads YAML and Markdown files anywhere under the project root, and skips hidden
folders and `node_modules`. It reads JSON files only as Apache Ossie (incubating) semantic
models.

A file's kind comes from its top-level `type` field. A file without `type` gets its kind
from its fixed name, listed in the following table, or from the nearest of these folders
in its path: `integrations`, `resources`, `sources`, `models`, `seeds`, `metrics`,
`relationships`, `vqs`, `actions`, `syncs`, `targets`, or `agents`. Entity graph files
must declare their `type`. A file's identity is its `name`, so you can organize a project
in nested folders.

The following files have fixed names:

| File                                                        | Contents                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------- |
| `dogsled.yml` or `dogsled.yaml` at the root                 | Pipelines, destinations, and AI model roles.                  |
| `extractor.yml` at the root                                 | Extraction folder settings.                                   |
| `model-spec.yml` or `model-spec.yaml` at the root           | Model folder settings.                                        |
| `extract-intents.yml` or `extract-intents.yaml` at the root | Plans for paid APIs.                                          |
| `AGENTS.md` at the root                                     | The Project guide.                                            |
| `skills/SKILL_NAME/SKILL.md` in any folder                  | A Project Skill, where `SKILL_NAME` is the name of the Skill. |

A file elsewhere in the project can declare `type: pipeline_config` to add to
`dogsled.yml`. Pipelines and destinations merge by name, and a duplicate name is an error.
`defaults`, `models`, and `platform` can each appear in only one file. In the same way, a
file can declare `type: extractor_config`, `type: model_spec_config`, or
`type: extract-intents` instead of using the fixed name, but a project can have only one
file of each of these kinds. A Markdown file anywhere in the project whose front matter
declares `type: skill` is also a Project Skill.

`.dogsled/config.yml` holds local settings and isn't a project file.

## The `dogsled.yml` file

The `dogsled.yml` file takes the following top-level keys:

| Key               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `type`            | `pipeline_config`. Optional in the root `dogsled.yml`, and required in any other file that adds to it.                                                                                                                                                                                                                                                                                                                                                       |
| `destinations`    | Named destinations. Required when the file has extract pipelines. For the fields, see [Destinations](#destinations).                                                                                                                                                                                                                                                                                                                                         |
| `pipelines`       | Named pipelines. For the fields, see [Pipelines](#pipelines).                                                                                                                                                                                                                                                                                                                                                                                                |
| `defaults`        | `timeout` (default `4h`), `retry.attempts` (default 3), `retry.backoff` (`exponential`, `linear`, or `fixed`; default `exponential`), and `models.schedule`. Dogsled Core doesn't apply `timeout` or `retry`, which are for orchestrators. With `models.schedule`, the generated pipeline manifest adds a `_models_default_CONNECTION` pipeline for each connection, with the table, incremental, and snapshot models that no `type: models` pipeline lists. |
| `models`          | `project` (the path of a separate Model Spec project), `schedule`, `after` (extract pipelines that a model run follows), and `sequence` (the order of models in that run).                                                                                                                                                                                                                                                                                   |
| `platform.models` | [AI model roles](../guides/embeddings-and-ai.md). Standard key names work by default; `auth_env_vars` permits other names, as it does in embed blocks.                                                                                                                                                                                                                                                                                                       |
| `platform.budget` | `ai_cost_daily_usd` and `per_source_rpm`. Dogsled accepts `per_source_rpm` but doesn't apply it.                                                                                                                                                                                                                                                                                                                                                             |

Secrets in `dogsled.yml` must be environment references, such as `$NAME` or
`${{ env.NAME }}`. Each destination declares the names that it references in
`auth_env_vars`.

### Destinations

Each destination has a `type` and the fields for that type, as shown in the following
table:

| `type`            | Fields                                                                                                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `duckdb`          | `db_path`, `schema`                                                                                                                                                                                                                                      |
| `bigquery`        | `project`, `dataset`, `location`, `credentials_secret`, `credentials_access_token`, `credentials_token_command`                                                                                                                                          |
| `snowflake`       | `account`, `username`, `warehouse`, `database`, `schema`, `role`, and the credentials: `password`, `private_key_path` (with `private_key_passphrase`), `credentials_access_token`, `credentials_token_command`, or `credentials_workload_identity_token` |
| `postgres`        | `host`, `port`, `database`, `schema`, `username`, `password`, `ssl`                                                                                                                                                                                      |
| `mysql`           | `host`, `port`, `database`, `user`, `password`, `ssl`                                                                                                                                                                                                    |
| `databricks`      | `server_hostname`, `http_path`, `catalog`, `schema`, and `credentials_access_token` or `oauth_client_id` with `oauth_client_secret`                                                                                                                      |
| `clickhouse`      | `host`, `port`, `database`, `username`, `password`, `ssl`, `vector_index`                                                                                                                                                                                |
| `turbopuffer`     | `api_key`, `region`, `namespace_prefix`, `distance_metric`, `full_text_columns`                                                                                                                                                                          |
| `local`           | `format` (`parquet`, `jsonl`, or `csv`), `stream_subfolder`                                                                                                                                                                                              |
| `gcs`, `s3`       | `bucket`, `prefix`, `format`, `stream_subfolder`, `object_metadata`                                                                                                                                                                                      |
| `dogsled_managed` | `dogsled_connection_ref`. Dogsled Cloud only. For more information, see [Dogsled Cloud and Dogsled Core](../guides/dogsled-cloud.md).                                                                                                                    |

Every destination also accepts `auth_env_vars`, `load_strategy`, `schema_behavior`, and
`table_prefix`. A destination's `table_prefix` applies only when a pipeline loads several
destinations, and there it takes precedence over the pipeline's `table_prefix`. For Snowflake, `credentials_workload_identity_token` can't be combined with
other credentials, and `credentials_token_command` takes precedence over
`credentials_access_token`.

The file destinations `local`, `gcs`, and `s3` write each stream to
`STREAM/STREAM-N.EXT` under the output folder or the bucket `prefix`, where `N` numbers
the stream's files and `EXT` is the format's extension. The optional `stream_subfolder`
field adds a folder inside each stream's folder, so that a file lands at
`STREAM/SUBFOLDER/STREAM-N.EXT`. For example, with `stream_subfolder: data/2026-11-20`, the
stream `orders` writes `orders/data/2026-11-20/orders-0.parquet`. Without
`stream_subfolder`, the layout doesn't change.

`stream_subfolder` takes a relative path of up to 256 characters, or an environment
placeholder. Each segment holds letters, digits, dots, dashes, equals signs, or
underscores, and is never `.` or `..`.

A copy resource (`source.kind: copy`) writes each file unchanged to `STREAM/RELATIVE_KEY`,
or to `STREAM/SUBFOLDER/RELATIVE_KEY` with `stream_subfolder`. The stream is the resource
name, and the relative key is the file's path below the folder where `path` starts. Only
`local`, `s3`, and `gcs` destinations take a copy. Validation also accepts
`dogsled_managed`, which Dogsled Cloud expands before it runs the project, and refuses every
other type. Validation also refuses a pipeline with a copy resource and more than one
destination. For more information, see
[Copy files as they are](../guides/extract-from-files.md#copy-files-as-they-are).

A `gcs` or `s3` destination also takes `object_metadata`, a map of text values that a copy
stores as metadata on each file that it writes. Keys use lowercase letters, digits, and
dashes. The keys `dogsled-source` and `dogsled-source-modified` are reserved for the copy,
which adds them only when `object_metadata` is set; without it, a copied file gets no
metadata. For more information, see
[Object metadata](../guides/extract-from-files.md#object-metadata).

### Pipelines

Each pipeline has a `type`: `extract` (the default), `models`, or `entity-graph`. Pipeline
names that start with `_` are reserved for pipelines that Dogsled generates.

Extract pipelines take the following fields:

| Field                              | Description                                                                                                                                                                |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schedule`                         | Required. When the pipeline runs, or `manual`.                                                                                                                             |
| `source`                           | Required. The integration to extract from.                                                                                                                                 |
| `destination` or `destinations`    | Required, and exactly one of them: a destination name, or a list of names.                                                                                                 |
| `resources`                        | Required. Each entry is a resource name, a selector such as `orders/*` that picks the resource files in a folder, or an object with `resource` and per-resource overrides. |
| `description`                      | Up to 2,000 characters.                                                                                                                                                    |
| `inputs`                           | Input values for the resources.                                                                                                                                            |
| `enabled`                          | `true` (default) or `false`.                                                                                                                                               |
| `load_strategy`, `schema_behavior` | Values that override the destination's.                                                                                                                                    |
| `table_prefix`                     | The prefix of each table name. The default is the pipeline name followed by `__`. With several destinations, a destination's `table_prefix` takes precedence.              |
| `pack_size`                        | The number of resources a runner groups into one task, 1 to 100. Leave it out and the runner chooses. The compiled manifest records it.                                    |
| `buffer_size`                      | Records that the loader buffers before it writes a load file.                                                                                                              |
| `embed`                            | `provider`, `streams` (the fields to embed, by resource name), and the provider's own fields.                                                                              |
| `via`                              | The `id` of the transport to use.                                                                                                                                          |
| `runner`                           | `managed`, the default and only value.                                                                                                                                     |
| `warehouse`                        | A Snowflake warehouse ID from the source connection's `warehouses`.                                                                                                        |
| `destination_warehouse`            | A warehouse ID for load compute that a managed orchestrator resolves. Requires `destination`, not `destinations`.                                                          |

The per-resource overrides are `load_strategy`, `schema_behavior`, `table`,
`table_ownership_marker` (for an exact Snowflake table; requires `table`), `inputs`,
`input_matrix`, `via`, and `for_each_parent`. For more information about `embed`, see
[Embed in a project pipeline](../guides/embeddings-and-ai.md#embed-in-a-project-pipeline).

`type: models` pipelines take `connection`, `models` (a list or `'*'`), exactly one of
`schedule` and `start_after`, and optionally `description`, `enabled`, and `warehouse`.
`start_after` lists the pipelines whose completed runs start this one, or is `'*'` for every
enabled extract pipeline that has a schedule. A pipeline with `start_after` has no cadence
of its own: it compiles as a `manual` pipeline, so Dogsled creates no cron for it, and the
manifest lists the pipelines it follows in `start_after`, sorted. A pipeline can follow
extract pipelines and other `type: models` pipelines, but not itself or a cycle of models
pipelines. The orchestrator that runs the manifest decides what a finished run does with
the list; Dogsled Core only records it.

A `models` list is a saved selection. Its entries are model names, or the selectors that
`dogsled model run` takes: `tag:daily`, `+mart` (the model and everything it depends on),
`mart+` (the model and everything that depends on it), and `+mart+` for both. A selector
needs the same single leading or trailing `+` as on the command line, and the comma
(intersection) is not supported. A list of plain names runs exactly those models in the
order you wrote them. A list with a selector runs the union of its entries, in dependency
order, and keeps the models of the pipeline's `connection`; a selected model of another
connection is left out, with a warning. A name that no model has is an error, a tag that no
model carries selects nothing, and a pipeline that selects no model gets a warning.

A pipeline runs only its own models, so a model that refs a model of another pipeline is
an edge that the run doesn't wait for. `runner validate` reports each such pair as
`model_ref_pipeline_unordered` unless the pipeline starts after the other one, directly or
through other pipelines. It is a warning, and an error when either pipeline uses
`start_after`.

`type: entity-graph` pipelines take `connection`, `schedule`, `entities` (a list or
`'*'`), and optionally `phases`, `chunk_sources`, `description`, and `enabled`. `phases`
lists `resolve`, `cluster`, `profile`, `extract_mentions`, or `extract_relationships`,
and defaults to `[resolve, cluster]`.

For more information, see [Run pipelines](../guides/run-pipelines.md).

## The `extractor.yml` file

All fields are optional:

- `integrations_dir`: default `integrations`.
- `resources_dir`: default `resources`.
- `state_dir`: default `.extractor`.
- `output_dir`: default `output`.
- `batch_dir`: default `batch`.
- `default_batch_format`: `jsonl` (default) or `parquet`.
- `default_output`: `stdout` (default) or `file`.
- `default_load`: a load block with an `integration` and optional `overrides` and
  `defaults`. Dogsled Core uses only `defaults.schema_behavior`, which the extractor adds
  to the `SCHEMA` message of each resource that has no `load` block of its own.
- `default_target`: the name of a file in `targets/` for resources without their own
  `target`. A host orchestrator reads it; the extractor doesn't.

## The `model-spec.yml` file

All fields are optional:

- `seeds_dir` and `entity_graph_dir` (default `entity-graph`; `mdm_dir` is an older name
  for it) locate seeds and entity graph files.
- `sources_dir`, `models_dir`, `integrations_dir`, `targets_dir`, `metrics_dir`,
  `relationships_dir`, and `vqs_dir` are accepted for compatibility. Dogsled finds these
  files by type anywhere in the project.
- `checkpoint_store` stores agentic model checkpoints in a warehouse or a DuckDB file. It
  takes `integration`, `schema`, and optionally `database`, `lease_seconds` (10 to 600),
  and `retention_days` (DuckDB only).

## Integrations

The following table lists the kinds of integration:

| Kind                                                            | Shape                                                                                                                                                                                                                                                                                         | Guide                                                              |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| HTTP API                                                        | `spec_version: '1'`, `type: integration`, `name`, `description`, optional `source_type: api`, `transport` with `base_url` (HTTPS), `auth`, `headers`, `optional_headers`, `timeout_ms`, `retry`, and `rate_limit`, and `hooks`                                                                | [Extract from an API](../guides/extract-from-an-api.md)            |
| APIs, Model Context Protocol (MCP) servers, and SQL (version 2) | `spec_version: '2'`, `type: source` or `type: integration`, `name`, `description`, optional `source_type` (`custom_api` or `custom_mcp`), `transports` (each with an `id` and a `type`: `http`, `mcp_http`, `mcp_stdio`, or a `sql_*` type), and `default_transport`                          | [Extract from MCP servers](../guides/extract-from-mcp.md)          |
| Files                                                           | `source_type` (`local`, `s3`, `gcs`, `sftp`, or `vercel_blob`), `connection`, and `auth`                                                                                                                                                                                                      | [Extract from files](../guides/extract-from-files.md)              |
| Databases for extraction                                        | `source_type` (`postgres`, `mysql`, `redshift`, `clickhouse`, `snowflake`, `bigquery`, `iceberg`, or `delta`), `connection`, and `auth`. `ssl` for `postgres`, `redshift`, `mysql`, and `clickhouse`. `iceberg` takes an optional `auth` and `storage`; `delta` takes `storage` and no `auth` | [Extract from databases](../guides/extract-from-databases.md)      |
| Warehouses for models                                           | `source_type` (`duckdb`, `postgres`, `snowflake`, `bigquery`, `databricks`, or `clickhouse`), `connection`, and `auth`. `cross_warehouse_staging.uri` for `duckdb`, `snowflake`, `bigquery`, and `databricks`                                                                                 | [Build models](../guides/build-models.md#connect-to-the-warehouse) |

The `sql_*` transport types are `sql_snowflake`, `sql_bigquery`, `sql_postgres`,
`sql_redshift`, `sql_mysql`, `sql_clickhouse`, `sql_iceberg`, and `sql_delta`. A
`custom_mcp` integration takes only `mcp_http` transports.

Every kind of integration accepts `auth_env_vars`, the names permitted in environment
placeholders and `*_env` fields. For the authentication and pagination types, see
[Extract from an API](../guides/extract-from-an-api.md#authentication-types).

## Resources

The following table lists the main fields of each kind of resource:

| Kind                | Main fields                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP API            | `spec_version`, `type: resource`, `name`, `integration`, `description`, `input`, `api` (`endpoint`, `method`, `query_params`, `headers`, `request_body`, `response_format`, `timeout_ms`), `output`, `extract` (`record_path`, `pagination`, `incremental`, `for_each`, `record_filters`, `table`), and optional `via`, `entity`, `target`, `lookup`, `query`, `billing`, `verify`, `test`, and `health_check` |
| MCP tool            | `type: resource`, `name`, `description` (required), `via`, `tool` (`tool_name`, `arguments`, `timeout_ms`), `input`, `output`, `extract`                                                                                                                                                                                                                                                                       |
| Files and documents | `source` (`path`, `kind`, `format`, `options`, `compression`, `include_filename`, `include_file_metadata`, and for documents `parse`, `chunk`, `embedding`, `ingest`, `permissions`), `replication`, `limits`, `schema_contract`, `output`, `extract.table`                                                                                                                                                    |
| File copy           | `source` (`kind: copy`, `path`), `replication` (`incremental_append`, `cursor.field: last_modified`, `cursor.lookback_seconds`), `limits`. No `format`, `compression`, `options`, or `output`. Works only with `local`, `s3`, `gcs`, and `sftp` integrations                                                                                                                                                   |
| Database table      | `extract` (`integration`, `source`, `replication`), `schema` (`primary_key`, `columns`), optional `load`                                                                                                                                                                                                                                                                                                       |

`source.kind` is `structured` or `document`; Dogsled infers it when it's absent.
`source.path` is relative to the integration and can't contain `..`.

`output` maps each column to a `type` (`string`, `integer`, `number`, `boolean`,
`timestamp`, `array`, or `object`) and, for APIs, a JSONPath `path`.

## Sources

Sources have `spec_version: '0.2'`, `type: source`, `name`, `description`, and
`schema.columns`, plus one of the following shapes:

- `source_type: warehouse_table` with `connection` (a model integration) and `table`.
- `source_type: api_resource` with `integration`, `resource`, `connection` (a model
  integration), `mode` (`live`, `lazy`, or `extract`), `max_age`, `filter`, `refresh`,
  and `destination.schema`.

Models reference a source as `CONNECTION.NAME`, where `CONNECTION` is the source's
`connection` and `NAME` is its `name`. An API source in `lazy` mode caches its rows in the
destination that `default_destination` names in `.dogsled/config.yml`, not in its
`connection`. `destination.schema` sets the schema of the cache table, or its dataset in
BigQuery. Without it, DuckDB and DuckLake use the destination's `targetSchema` or
`sources`, and BigQuery and Snowflake use the dataset or schema that
`default_destination` sets. A `live` source reads its rows into an in-memory DuckDB
database.

Sources also take `trust_tier` (default `bronze`). Sources and their columns take
`ai_context` and `synonyms`. For more information, see
[Semantic model](../guides/semantic-model.md#synonyms).

## Models

The core fields of a model are `spec_version: '0.2'`, `type: model`, `name`,
`description` (required), `grain`, `source`, `columns`, and `materialization`. Columns
take `name`, `expr`, `type`, `primary_key`, `not_null`, `ai_context`, and `synonyms`.
Models also take `ai_context` and `synonyms`, and `derived_columns` entries take
`synonyms`. For every model, source, and column field, see the
[Model Spec reference](../../packages/model-spec/README.md).

Models also take the following fields: `joins`, `include_all_columns`, `exclude_columns`,
`distinct`, `group_by`, `where`, `having`, `qualify`, `dedupe`, `order_by`, `windows`,
`limit`, `offset`, `derived_columns`, `flatten_json`, `pivot`, `unpivot`, `union`,
`recurse`, `hierarchy`, `target_schema`, `target_database`, `pre_hook`, `post_hook`,
`tests`, `expect`, `tags`, `owner`, `trust_tier`, `trust_config`, `publish`,
`interchange`, `execution`, and `variables`.

`model_kind` is `derived` for SQL models, which is the default. Agentic models use
`model_kind: agentic` and their own fields. For more information, see
[Agentic models](../guides/agentic-models.md).

## Seeds, metrics, relationships, and verified queries

The following table lists the fields of each type:

| `type`         | Fields                                                                                                                                                                                                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seed`         | `name`, `description`, `payload` (`format: csv`, `path`, `delimiter`: `,` (default), `\|`, or a tab, `"\t"`), `schema.columns`, `materialization` (`type: table`, `target_schema`, `on_conflict`: `replace` or `skip`), `validation` (`max_rows`, `required_columns`, `unique_columns`) |
| `metric`       | `name`, `description`, `model` or `models`, `expression`, `semantic_expression`, `datatype`, `ai_context`, `synonyms`, `tags`                                                                                                                                                           |
| `relationship` | `name`, `left_model`, `right_model`, `join_columns` (`left`, `right`), `relationship_type` (`one_to_one`, `one_to_many`, `many_to_one`, or `many_to_many`), `join_type` (`inner`, the default, or `left`)                                                                               |
| `vq`           | `name`, `nlq` (the question), `sql`, `parameters` (`name`, `type`: `string`, `integer`, `number`, `boolean`, `timestamp`, or `date`; `required`, `default`), `connection`                                                                                                               |

## Actions and syncs

The following table lists the fields of actions and syncs:

| `type`   | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Guide                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `action` | `name`, `transport` (`api` or `webhook`), `integration`, `description`, `tags`, `input`, `error_handling` (`on_record_error`: `skip`, `fail`, or `retry`; `consecutive_failure_threshold`, `max_retries`), and the transport block. `transport: api` requires `integration`, `api`, `field_mapping`, and `activate`. `transport: webhook` takes a `webhook` block (`url`, `method`: `POST`, `PUT`, `PATCH`, or `DELETE`; `headers`, `request_body`) and `auth_env_vars` (the permitted environment variable names) | [Send data to other systems](../guides/syncs-and-actions.md)       |
| `sync`   | `spec_version: '1'`, `name`, `description`, `tags`, `graph_id`, `schedule` (default `manual`), `source` (`type: projection`, `connection`, `projection_ref`, `cursor`, `filters`), `target` (`action`, `entity_key`, `input_mapping`, `destination_connection`), `options` (`page_size`, `on_record_error`, `consecutive_failure_threshold`, `checkpoint_interval_records`, `lease_ttl_seconds`, `state_backend`)                                                                                                  | [Send data to other systems](../guides/syncs-and-actions.md#syncs) |

## Other files

A project can also contain the following files:

- `type: target`: a named Snowflake or BigQuery load destination for
  `load run --load-file`. Fields: `spec_version: '1'`, `name`, `integration` (a Snowflake
  or BigQuery integration), `overrides` (`role`, `database`, `schema`, `warehouse`), and
  `defaults` (`load_strategy`, `schema_behavior` of `evolve`, `strict`, or `freeze`,
  `target_schema_template`, `buffer_size`). Other integration types fail with "not
  supported as a load destination yet". `load run --load-integration NAME` uses the
  Snowflake or BigQuery integration in `integrations/NAME.yml` or
  `integrations/NAME.yaml` directly, without a target file.
- `extract-intents.yml`: plans for paid APIs. For more information, see
  [Extract from paid APIs](../guides/billable-extracts.md).
- Entity graph files: resolution, survivorship, truthset, relationship, and policy specs.
  For more information, see [Entity graph](../guides/entity-graph.md).
- `agents/`: agent definitions for a host application such as Dogsled Cloud. Dogsled
  Core recognizes them and doesn't run them. The same applies to `type: data_product`
  files.
- `.dogsled/config.yml`: `default_destination` for lazy API sources, with `dest`
  (`ducklake`, the default, `duckdb`, `bigquery`, or `snowflake`) and that destination's
  fields: `dbPath`, `catalogUrl`, `targetSchema`, `projectId`, `datasetId`, `account`,
  `username`, `privateKeyPath`, `warehouse`, and `database`. Without `catalogUrl`, the
  DuckLake catalog is `.dogsled/lake/catalog.ducklake`.
