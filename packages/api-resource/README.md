# @bobsled-inc/api-resource

The `@bobsled-inc/api-resource` package plans API requests without sending them. It
validates a resource's inputs, applies defaults, interpolates the resource's
templates, and builds the first HTTP request. This page describes the package for
contributors.

This package is bundled into `@bobsled-inc/dogsled` and isn't published to npm on its
own, and it has no public import path.

## Where it fits

The following code uses the package:

- `@bobsled-inc/extractor` builds requests with it and applies static HTTP
  authentication through it, so extraction and the catalog probe share that code.
- The catalog probe, `probeApiResource` in `@bobsled-inc/integrations/catalog`, plans
  a catalog resource's request with it. Applications reach the probe through
  `@bobsled-inc/dogsled/integrations/catalog`.
- `@bobsled-inc/dogsled` uses it for agentic sources, action previews, and webhooks.

The package doesn't make network calls, retry, paginate, load data, or keep state.
The catalog probe runs OAuth and custom-token exchanges through an executor that the
caller injects, so the caller keeps its own DNS, server-side request forgery (SSRF),
redirect, timeout, cancellation, and response-size policies.

The package must stay safe to import without loading the extractor, DuckDB, or other
native dependencies. Its only runtime dependencies are `@aws-crypto/sha256-js` and
`@smithy/signature-v4`.

## Development

To build and test the package, run the following commands from the repository root:

```bash
pnpm --filter @bobsled-inc/api-resource build
pnpm --filter @bobsled-inc/api-resource typecheck
pnpm --filter @bobsled-inc/api-resource test:unit
```

## Related documentation

- [Extract from an API](../../docs/guides/extract-from-an-api.md): the resource
  fields that this package plans requests from.
