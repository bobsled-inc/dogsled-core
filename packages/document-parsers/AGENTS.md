# @bobsled-inc/document-parsers — Agent Guide

<!-- last-reviewed: 2026-12-01 -->

Format parsers, recursive and paragraph chunking, and deterministic document identity helpers
used by extractor document resources.

## Contracts

- Parsers return `ParsedDocument | ParseError`; they never throw across the public
  parser boundary.
- Document, version, and chunk IDs are SHA-256 hashes over canonical inputs.
- `chunkerConfigHash()` is stable and intentionally invalidates downstream chunks
  when chunk configuration changes. Each strategy has its own version token; the
  recursive hash must not change when another strategy gains options.
- `removeHiddenContent()` keeps text whenever in doubt, except that a script can show text it
  removed. It removes nothing when a style sheet might show it. It is not a browser: do not
  add tree-building cases, and add an element to its lists only when that element cannot end,
  move or reread the hidden element around it. It stays linear with a capped stack.
- The built-in parser surface extracts text from PDF, DOCX, PPTX, HTML, Markdown,
  text, and email without requiring hosted services.
- PDF text comes from pdf.js (`unpdf`'s build, a pinned dev dependency). Each file is
  parsed in a new child process started from `process.execPath` with `--permission` and no
  grants, an empty environment, the program on stdin and the request and result over
  advanced-serialization IPC; one parse at a time per process by default. When no such
  child can start, decided once per process and never because of a file, it falls back to
  a worker thread. `scripts/pdf-worker-bundle.mjs` inlines the entry (`pdf-worker.ts`)
  and pdf.js into one module string used by both modes. Keep it that way: no file paths.
- Inside the child or worker, `pdf-sandbox-guards.ts` replaces `fetch`, WebSocket, the
  network built-ins, `process.binding`, `process.kill` and `process.getBuiltinModule`
  before pdf.js loads; it is the only network barrier on Node 24. pdf.js gets bytes only
  and a data factory that refuses every external data request.
- The parent validates every message and writes every error message. A child is killed
  on its time limit or when its own resident memory (by pid) passes the limit; a worker
  is measured with `getHeapStatistics`. Each breach returns `file_too_large`.
- Changing `unpdf` needs the reviewed entry in the repository's release
  `embedded-notices.json` re-keyed: the bundled file hash, the vendored pdf.js version
  and the embedded licences.

## Adding Or Changing A Parser

1. Implement `DocumentParser` under `src/parsers/`.
2. Register it in `src/registry.ts`.
3. Add fixture-driven coverage in `tests/parsers.test.ts` (`tests/pdf.test.ts` for PDF).
4. Bump `parserVersion` when observable parsing behavior changes.

Preserve non-throwing behavior and deterministic identities. Add dependencies to
the root catalog only when a standard-library implementation is insufficient.

## Verify

```bash
pnpm --filter @bobsled-inc/document-parsers build
pnpm --filter @bobsled-inc/document-parsers typecheck
pnpm --filter @bobsled-inc/document-parsers lint
pnpm --filter @bobsled-inc/document-parsers test:unit
```
