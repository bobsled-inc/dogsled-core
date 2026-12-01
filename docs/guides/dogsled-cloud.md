# Dogsled Cloud and Dogsled Core

Dogsled Cloud is a hosted service built on Dogsled Core that runs the same project files.
It adds a web app and an AI assistant for building and running pipelines, and it
provides scheduling, background agents, access control, and audit for teams. Dogsled
Cloud calls a project a _Blueprint_. A few fields in project files mean something
only to an orchestrator such as Dogsled Cloud. This page lists those fields and describes
what Dogsled Core does with each: it validates them, doesn't act on them, and refuses to
run anything that depends on them.

## Managed destinations

In Dogsled Cloud, a destination can point to a connection that Dogsled Cloud manages
instead of naming a warehouse. For example, the `warehouse` destination of the `shop`
project in [Run pipelines](run-pipelines.md) can look like this:

```yaml
destinations:
  warehouse:
    type: dogsled_managed
    dogsled_connection_ref: analytics-prod
```

`dogsled_connection_ref` names the connection in Dogsled Cloud. `runner validate`
accepts this destination, but Dogsled Core can't load into it. To see how each command
responds, run the following commands:

```bash
dogsled runner validate
dogsled runner run shop_files || echo "exit code $?"
```

The output is similar to the following:

```text
ℹ Pipelines (1):
ℹ shop_files: daily -> 0 6 * * *
✓ Configuration is valid
A "dogsled_managed" destination only runs in Dogsled Cloud. To run this pipeline with Dogsled Core, replace it with a concrete destination type such as "duckdb" or "bigquery".
exit code 2
```

To run the project with Dogsled Core, replace the destination with a concrete type, for
example `type: duckdb` with a `db_path`, or `type: bigquery` with its connection fields.

A pipeline's `destination_warehouse` field is valid only when the pipeline has a single
`destination` of type `dogsled_managed`.

## Extension keys

Some project files can carry metadata for the orchestrator that runs them, in keys that
Dogsled Core doesn't read:

- A destination in `dogsled.yml` accepts keys that start with `x-`. A destination of a
  concrete type, such as `duckdb`, also accepts keys that start with `dogsled_`. Dogsled
  Core drops these keys before it validates the destination. On a `dogsled_managed`
  destination, `dogsled_` keys are fields, so an unknown one fails validation.
- An integration file with `spec_version: '2'` accepts keys that start with `x-` or
  `dogsled_`.

Don't add these keys to other project files. An integration file with
`spec_version: '1'` fails `dogsled extract validate`, and Dogsled skips a source file
that has one. Any other unknown key is an error, so a typo fails validation.

## Deprecated field names

Projects created with earlier versions of Dogsled Cloud can use the following field
names. Dogsled Core accepts them and prints a `DOGSLED_LEGACY_BLUEPRINT_KEY` warning for
each one, so `runner validate --strict` fails.

| Deprecated field or type | Current name             |
| ------------------------ | ------------------------ |
| `bobsled_connection_ref` | `dogsled_connection_ref` |
| `bobsled_source_kind`    | `dogsled_source_kind`    |
| `type: bobsled_managed`  | `type: dogsled_managed`  |

If a file sets the deprecated name and the current name to different values, validation
fails with `LEGACY_KEY_CONFLICT`.

## Models and entity-graph pipelines

Pipelines with `type: models` or `type: entity-graph` are schedules for an orchestrator.
Dogsled Core validates them, and `runner run` exits with code `2` for them. To do their
work with Dogsled Core, run `dogsled model run` or `dogsled entity-graph build`. For more
information, see [Run pipelines](run-pipelines.md#models-and-entity-graph-pipelines).

## Use Dogsled as a library

A host application, such as an orchestrator, can use Dogsled Core as a library. The
package's entry points include the following:

- `@bobsled-inc/dogsled/pipeline`: run pipelines.
- `@bobsled-inc/dogsled/manifest`: build a portable pipeline manifest for an
  orchestrator.
- `@bobsled-inc/dogsled/project-index`: classify project files.
- `@bobsled-inc/dogsled/model-spec/project`: run models.
- `@bobsled-inc/dogsled/source-query`, `@bobsled-inc/dogsled/project-skills`, and
  `@bobsled-inc/dogsled/connections`.

For the main entry points and their functions, see
[Library API](../../packages/dogsled/docs/library-api.md).

## What's next

- [Run pipelines](run-pipelines.md): declare destinations and pipelines in `dogsled.yml`.
- [Project files](../reference/project-files.md): every field of the project files.
- [Run Dogsled in production](run-in-production.md): schedule runs with Dogsled Core.
- [Library API](../../packages/dogsled/docs/library-api.md): embed Dogsled Core in a
  host application.
