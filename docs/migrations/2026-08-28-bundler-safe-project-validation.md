# Migrate to bundler-safe project validation

This page is for developers of server applications that validate Dogsled projects with
`@bobsled-inc/dogsled`. It describes a change from August 28, 2026, and what, if
anything, your application needs to change.

## What changed

Dogsled's project compiler carries its built-in source-validation metadata as generated
JavaScript. `resolveProjectPipelines()` and `generateProjectManifest()` don't read the
integrations package's `sources/**/*.yml` files at runtime to find the catalog, so the
compiler works in an application that a bundler packages.

## Import the project compiler

Keep importing the project compiler from the `@bobsled-inc/dogsled/manifest` entry point,
as in the following example:

```typescript
import { generateProjectManifest } from '@bobsled-inc/dogsled/manifest';

const manifest = await generateProjectManifest({ projectRoot });
```

This entry point validates built-in sources, resources, transports, entity variants,
resource inputs, incremental metadata, and `for_each` relationships without loading
Dogsled's extractor, connections, loader, embedder runtime, DuckDB, or integration YAML
files.

## Optional: Supply your own catalog

The built-in metadata is the default. A host with a separate catalog can pass its own
implementation of the `ValidationCatalog` interface, as in the following example:

```typescript
import { generateProjectManifest } from '@bobsled-inc/dogsled/manifest';
import type { ValidationCatalog } from '@bobsled-inc/dogsled/validation';

const validationCatalog: ValidationCatalog = createHostCatalog();
const manifest = await generateProjectManifest({ projectRoot, validationCatalog });
```

In this example, `createHostCatalog()` stands for your application's own function. A
`ValidationCatalog` implements `getIntegration`, `getResources`, `listEntities`, and
`getEntityVariants`. An implementation throws from `getIntegration` and `getResources` for
an unknown source, and returns an empty list for an unknown entity.

You don't need a catalog of your own to make a server bundle work.
