# @bobsled-inc/models

The `@bobsled-inc/models` package holds installable model bundles for Dogsled
integrations. Each bundle turns an integration's resources into source definitions,
staging models, curated marts, named metrics, and declared relationships that you
review and commit with the rest of a Dogsled project. This page describes the package
for contributors.

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own; you install bundles with the `dogsled model models` commands.

## Where it fits

Each bundle lives in `marts/<bundle>/`, with a `package.yml` file, a YAML file for
each mart, and optional `metrics/` and `relationships/` folders. Installation writes
those definitions to the project's matching Model Spec folders. It also generates the
source and staging models from the integration's resources in
`@bobsled-inc/integrations`.

## Usage

To list the bundles, inspect one, and install it, run the following commands:

```bash
dogsled model models list
dogsled model models info stripe
dogsled model models install stripe
```

When the project keeps metrics or relationships outside the default folders, pass
`--metrics-dir` or `--relationships-dir` to `models install`.

Code in this repository can also install bundles with the library functions:

```typescript
import { getModelPackage, installModelPackage, listModelPackages } from '@bobsled-inc/models';

const available = listModelPackages();
const github = getModelPackage('github');

installModelPackage(github.name, {
  cwd: process.cwd(),
  overwrite: false,
});
```

`installModelPackage` is synchronous. With `overwrite: false`, it throws if a target
file already exists.

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/models build
pnpm --filter @bobsled-inc/models typecheck
pnpm --filter @bobsled-inc/models test:unit
```

## Related documentation

- [Build models](../../docs/guides/build-models.md): SQL models, materializations,
  seeds, and tests.
- [Semantic model](../../docs/guides/semantic-model.md): metrics, relationships, and
  verified queries.
