# @bobsled-inc/entity-graph

The `@bobsled-inc/entity-graph` package resolves records from several sources into
entities. It compiles declarative matching rules into warehouse SQL and runs
standardization, candidate blocking, scoring, review, clustering, survivorship,
lineage, and agent-assisted workflows. This page describes the package for
contributors.

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own.

## Where it fits

Users run the entity graph through the `dogsled entity-graph` commands. The commands
read the project in the current directory, so run them from the project folder. For
example, the following commands validate the resolution spec for a `Customer` entity,
build its graph, and export its review queue. They use the `runner.mjs` module from
the [entity graph guide](../../docs/guides/entity-graph.md):

```bash
dogsled entity-graph resolve validate Customer
dogsled entity-graph build Customer --runner ./runner.mjs --dialect duckdb --schema entity_graph
dogsled entity-graph review export Customer --runner ./runner.mjs --dialect duckdb --schema entity_graph
```

Other code calls the workflows through the `api` export:

```typescript
import {
  compileResolveProject,
  inventoryEntityGraph,
  validateResolveProject,
} from '@bobsled-inc/entity-graph/api';
```

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/entity-graph build
pnpm --filter @bobsled-inc/entity-graph typecheck
pnpm --filter @bobsled-inc/entity-graph test:unit
```

## Related documentation

- [Entity graph](../../docs/guides/entity-graph.md): resolve records into entities
  and serve them.
- [Entity graph authoring guide](../../docs/reference/advanced/entity-graph-authoring-guide.md):
  which command to use at each step of authoring.
- [CLI reference](../../docs/reference/cli.md): every `dogsled entity-graph` command
  and flag.
