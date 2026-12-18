# @bobsled-inc/api-resource — Agent Guide

<!-- last-reviewed: 2026-12-18 -->

Dependency-light request planning shared by the extractor runtime and the
catalog-only resource probe. This package must remain safe to import from
catalog consumers without loading extractor, DuckDB, or other native runtime
dependencies.

## Boundaries

- Keep resource schema validation and first-request construction here; do not
  add pagination, retries, loaders, state, or durable pipeline behavior.
- Preserve the extractor-compatible interpolation and input-default semantics
  when changing the shared planner.
- Treat external definitions as untrusted: validate them with the canonical
  schema before planning and reject unresolved templates, unsafe headers, and
  unencoded path substitutions.
- Reserved credential names (`BLOCKED_ENV_KEYS`) and the host embedding names stay
  unreadable from `${{ env.* }}` and `${{ secrets.* }}`. Only a caller-supplied
  `trustedCredentialNames` set lifts the reserved block; never derive it from
  `auth_env_vars`, which Project files author. Keep `assertApiCredentialName()` the
  single check on every env and secrets path.
- `optional_headers` are omitted, not failed, when an `env` or `secrets` reference is
  absent or empty; other namespaces stay authoring errors. A declared `headers` entry
  of the same name wins.
- `retry` and `rate_limit` pass through the merged request untouched. The extractor
  owns what they mean.
- Authentication helpers (`applyStaticApiRequestAuth()`, `resolveApiRequestTokenPrefix()`)
  are the only code here with runtime dependencies (the AWS SigV4 signer). Keep them
  free of extractor and DuckDB imports.
- Never log request URLs, resolved headers, request bodies, secrets, or response
  bodies from this package.

## Development

```bash
pnpm --filter @bobsled-inc/api-resource typecheck
pnpm --filter @bobsled-inc/api-resource lint
pnpm --filter @bobsled-inc/api-resource test:unit
pnpm --filter @bobsled-inc/api-resource build
```
