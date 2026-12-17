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
- PDF text comes from pdf.js (`unpdf`'s build, a pinned dev dependency). On Linux and
  macOS each file is parsed in a new child process: `/bin/sh` sets `ulimit -t` and execs
  `process.execPath` with `--permission`, no grants, `--no-experimental-sqlite`, a heap
  flag and an empty environment. The command is passed as positional parameters, never
  in the script text. The program comes on stdin; the request and the result are
  length-prefixed frames on a plain pipe at fd 3 (`pdf-child-protocol.ts`), never Node
  IPC. Frames are read into one buffer sized from the prefix, and the result is a fixed
  binary layout (`encodeResponse`/`decodeResponse`), never `v8.deserialize` or JSON from
  the child. The child calls `blockSignalListeners()` first, so it can't catch SIGXCPU;
  the script also sets `ulimit -c 0`, and the child runs in `os.tmpdir()`. Three failed
  memory reads in a row fail the parse. One parse at a time per process by default.
- A child is used only where its resident memory can be read (`/proc` or `/bin/ps`).
  Otherwise, or when no child can start, parsing falls back to a worker thread, one at a
  time; a failed probe is retried after a minute, and a file never decides the mode.
  `scripts/pdf-worker-bundle.mjs` inlines the entry (`pdf-worker.ts`) and pdf.js into one
  module string used by both modes. Keep it that way: no file paths.
- `pdf-sandbox-guards.ts` replaces outward functions before pdf.js loads, in both modes:
  file, process, network, DNS, inspector, trace and SQLite modules, process signals and
  `_kill`, heap snapshots, `process.binding` and `process.getBuiltinModule`. It covers what
  the permission model leaves open and is the only network barrier on Node 24.
- The parent caps the response size before buffering, validates its shape and writes
  every error message. That includes `pageOffsets` and `outline` (`pdf-structure.ts`): the
  parent checks their counts, order, ranges and title length and characters again, whatever
  the child did. Text goes through `normalizeWithOffsets()`, which moves the offsets with
  the same steps as `normalizeExtractedText()`. Each limit breach returns `file_too_large`.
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
