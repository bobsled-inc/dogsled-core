# Explorer smoke test

This automated check starts Dogsled Explorer from a source checkout and uses a real
Chromium browser to load its main pages and export a pipeline configuration. It needs
no account or cloud key.

## What the check covers

- The fictional entity graph demo workspace, which the check seeds and resolves
  before Explorer starts.
- The dashboard, the entity graph workspace, the integration catalog, the learning
  pages, and the pipeline builder.
- A pipeline configuration that the check exports from the builder through the
  clipboard and validates with Dogsled's public `dogsled.yml` schema.
- Pages that load without JavaScript or console errors, and resource requests that
  recover after a failed attempt.

## Before you begin

- Clone the Dogsled Core repository and install Node.js 24 or later and pnpm.
- From the repository root, set up the checkout and install the Chromium browser for
  Playwright:

  ```bash
  pnpm run setup
  pnpm exec playwright install chromium
  ```

## Run the check

To run the check, run the following command from the repository root:

```bash
pnpm e2e:explorer-smoke
```

The check starts Explorer with its development launcher on a free loopback port and
stops the server when it finishes. It saves screenshots, the exported configuration,
and the server log in `test-results/e2e/explorer/`, which Git ignores.

To start Explorer yourself, run the following command from the repository root and
open the local URL that it prints:

```bash
pnpm --filter @bobsled-inc/explorer dev
```

## Limitations

Explorer runs only from a source checkout; the npm package doesn't include it. The
`pnpm e2e:outsider` run, which tests the packed npm package, reports this check as not
applicable and runs the other 14 showcases.

## What's next

- [Dogsled Explorer](../../docs/guides/explorer.md): start Explorer and learn what
  each page does.
- [Examples](../README.md): run the other showcases.
