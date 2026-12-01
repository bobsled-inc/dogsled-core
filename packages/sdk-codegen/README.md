# @bobsled-inc/sdk-codegen

The `@bobsled-inc/sdk-codegen` package generates typed SDK files from an entity graph
inventory, so that applications can read resolved entities with typed queries. This
page describes the package for contributors. For how to use the generated SDK, see
[SDK codegen](../../docs/reference/advanced/sdk-codegen.md).

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own; you run it through `dogsled sdk generate`.

## Where it fits

`dogsled sdk generate` reads the entity graph inventory of the project and writes the
SDK files into your repository. Dogsled doesn't publish the generated SDK as a
package. To generate a TypeScript SDK, run the following command:

```bash
dogsled sdk generate --lang ts --out ./generated/dogsled-sdk --json
```

The generated TypeScript SDK includes the following:

- branded entity ID types;
- a profile interface for each entity;
- a shared `EntityQuality` type;
- `createDogsledClient(executor)` with typed `findBy(...)`, `withDocuments()`,
  `withRelationship(...)`, `all()`, and `first()`.

## Library

Code in this repository can call the emitters directly:

```ts
import { emitPythonSdk, emitTypeScriptSdk, parseSdkIr } from '@bobsled-inc/sdk-codegen';

const ir = parseSdkIr(rawInventory);
const tsFiles = emitTypeScriptSdk(ir);
const pyFiles = emitPythonSdk(ir);
```

The Python emitter produces pydantic v2 profile models for library callers. The CLI
generates only TypeScript; `--lang` accepts only `ts`.

## Executor contract

A generated TypeScript client doesn't connect to a database. Your application owns the
warehouse or API connection and passes an executor that returns profile rows and the
requested includes:

```ts
import { createDogsledClient, type DogsledEntityExecutor } from './generated/dogsled-sdk/index.js';

const executor: DogsledEntityExecutor = {
  async find(request) {
    return queryDogsledServingTables(request);
  },
};

const dogsled = createDogsledClient(executor);
const customer = await dogsled.entity.customer
  .findBy({ domain: 'acme.example.com' })
  .withDocuments()
  .first();
```

`first()` returns the first match, with its profile, documents, and relationships, or
`null` when nothing matches.

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/sdk-codegen build
pnpm --filter @bobsled-inc/sdk-codegen typecheck
pnpm --filter @bobsled-inc/sdk-codegen test:unit
```

## Related documentation

- [SDK codegen](../../docs/reference/advanced/sdk-codegen.md): generate and use the
  typed SDK.
- [Entity graph](../../docs/guides/entity-graph.md): resolve records into entities
  and serve them.
