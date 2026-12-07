import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { DogsledRuntimeError } from '@bobsled-inc/protocol';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  chunkText,
  chunkerConfigHash,
  chunkId,
  createDefaultRegistry,
  documentId,
  documentVersionId,
  sanitizeUriForError,
  sha256Hex,
  type ChunkOptions,
  type ParseResult,
} from '@bobsled-inc/document-parsers';

import {
  type FileResourceSpec,
  type DocumentFileSourceConfig,
  isDocumentFileSource,
} from '../framework/extractor/index.js';
import type { ExtractorState, IntegrationSpec } from '../types/index.js';

import { aclBackendFor, type AclEvidenceRow } from './acl-capture.js';
import type { ControlLogger } from './control.js';
import type { Emitter } from './emitter.js';
import { ExtractorDataError } from './errors.js';
import { createFileStorageClient } from './file-storage-client.js';
import {
  getFileStorageSourceType,
  maxFilesReachedMessage,
  rowsFileState,
  safeStagePath,
  streamKey,
} from './file-storage-extractor.js';
import { stagingDiskStopMessage, type StagingDisk } from './staging-disk.js';
import type { StateStore, StreamBookmark } from './state.js';

/**
 * Document-resource extraction. Mirrors `extractFileStorageResource` but emits the
 * three streams from §Document Stream Schema Contract instead of a single record stream.
 *
 *   <resource>__documents      — 1 row per file
 *   <resource>__chunks         — N rows per file
 *   <resource>__parse_errors   — 1 row per failure
 *
 * No new envelope-level message types (per §SourceKind Dispatch Contract). All four
 * streams flow through existing SCHEMA + RECORD + STATE.
 */

/** The streams a document Resource sends; `acl` only when it captures permissions. */
export function documentStreamNames(resourceName: string): {
  documents: string;
  chunks: string;
  parseErrors: string;
  acl: string;
} {
  return {
    documents: `${resourceName}__documents`,
    chunks: `${resourceName}__chunks`,
    parseErrors: `${resourceName}__parse_errors`,
    acl: `${resourceName}__acl`,
  };
}

const DEFAULT_CHUNK_OPTS: ChunkOptions = {
  maxTokens: 800,
  overlapTokens: 120,
  tokenizer: 'cl100k_base',
};

const DEFAULT_MAX_FILE_SIZE_MB = 100;

export interface DocumentExtractOptions {
  integration: IntegrationSpec;
  resource: FileResourceSpec;
  integrationName: string;
  emitter: Emitter;
  logger: ControlLogger;
  state: ExtractorState;
  stateStore: StateStore;
  advanceState?: boolean;
  fullRefresh?: boolean;
  limit?: number;
  startedAt: number;
  /** The run's clock. On S3 and GCS the settled point stays `lookback_seconds` behind it. */
  nowMs?: () => number;
  /** A staged run's disk: the run stops taking files before its staged data would fill it. */
  stagingDisk?: StagingDisk;
}

export interface DocumentExtractResult {
  documentsEmitted: number;
  chunksEmitted: number;
  parseErrorsEmitted: number;
  bookmark: StreamBookmark;
}

function chunkOptionsFromResource(source: DocumentFileSourceConfig): ChunkOptions {
  const cfg = source.chunk;
  const maxTokens = cfg?.max_tokens ?? DEFAULT_CHUNK_OPTS.maxTokens;
  const tokenizer = cfg?.tokenizer ?? DEFAULT_CHUNK_OPTS.tokenizer;
  if (cfg?.strategy === 'paragraph') {
    const overlapTokens = cfg.overlap_tokens ?? 0;
    return {
      strategy: 'paragraph',
      maxTokens,
      overlapTokens,
      minTokens: cfg.min_tokens,
      tokenizer,
    };
  }
  const overlapTokens = cfg?.overlap_tokens ?? DEFAULT_CHUNK_OPTS.overlapTokens;
  return { maxTokens, overlapTokens, tokenizer };
}

const DOCUMENTS_OUTPUT: FileResourceSpec['output'] = {
  document_id: { type: 'string' },
  document_version_id: { type: 'string' },
  source_uri: { type: 'string' },
  content_hash: { type: 'string' },
  source_revision: { type: 'string' },
  parser_version: { type: 'string' },
  format: { type: 'string' },
  text: { type: 'string' },
  byte_length: { type: 'integer' },
  extracted_at: { type: 'timestamp' },
};

const CHUNKS_OUTPUT: FileResourceSpec['output'] = {
  chunk_id: { type: 'string' },
  document_version_id: { type: 'string' },
  document_id: { type: 'string' },
  chunk_index: { type: 'integer' },
  text: { type: 'string' },
  token_count: { type: 'integer' },
  chunker_config_hash: { type: 'string' },
};

const PARSE_ERRORS_OUTPUT: FileResourceSpec['output'] = {
  document_id: { type: 'string' },
  source_uri: { type: 'string' },
  format: { type: 'string' },
  error_code: { type: 'string' },
  error_message: { type: 'string' },
  parser_version: { type: 'string' },
  failed_at: { type: 'timestamp' },
};

/**
 * Permission Evidence (`__acl`) Contract. Dogsled OSS extracts and stores ACL evidence
 * whenever a source backend exposes it; OSS does NOT enforce. Emitting the schema even
 * when no rows are produced keeps the downstream consumer contract stable so app-layer
 * consumers can rely on the column shape regardless of which providers have ACL
 * backends wired.
 */
const ACL_OUTPUT: FileResourceSpec['output'] = {
  document_id: { type: 'string' },
  row_id: { type: 'string' },
  row_type: { type: 'string' },
  principal_id: { type: 'string' },
  source_grant_type: { type: 'string' },
  source_provider: { type: 'string' },
  source_revision: { type: 'string' },
  captured_at: { type: 'timestamp' },
};

const pdfIsolationWarnings = new Set<string>();

/**
 * Logs once per process how PDFs are isolated, when it is weaker than a
 * locked-down child process with network isolation.
 */
async function logPdfIsolationOnce(parser: unknown, logger: ControlLogger): Promise<void> {
  const isolation = (
    parser as { isolation?: () => Promise<{ mode: string; networkIsolated: boolean }> }
  ).isolation;
  if (!isolation) return;
  const { mode, networkIsolated } = await isolation.call(parser);
  let warning: string | undefined;
  if (mode === 'worker') {
    warning =
      'PDF files are parsed in a worker thread of this process, because a locked-down child process could not be started or was not chosen';
  } else if (!networkIsolated) {
    warning =
      'PDF parser processes are not isolated from the network on this Node.js version; Node.js 25 or later isolates them';
  }
  if (!warning || pdfIsolationWarnings.has(warning)) return;
  pdfIsolationWarnings.add(warning);
  await logger.warn(warning);
}

export async function extractDocumentResource(
  opts: DocumentExtractOptions
): Promise<DocumentExtractResult> {
  const { integration, resource, integrationName, emitter, logger, state, stateStore } = opts;
  if (!isDocumentFileSource(resource.source)) {
    throw new ExtractorDataError(
      `extractDocumentResource called with non-document source on resource "${resource.name}"`
    );
  }
  const source = resource.source;

  const pdfTimeoutMs = (source.parse?.pdf?.timeout_seconds ?? 0) * 1000;
  const registry = createDefaultRegistry({
    ...(pdfTimeoutMs > 0
      ? { pdfLimits: { timeoutMs: pdfTimeoutMs, timeoutMsPerMb: 0, maxTimeoutMs: pdfTimeoutMs } }
      : {}),
    ...(source.parse?.pdf?.isolation ? { pdfIsolation: source.parse.pdf.isolation } : {}),
  });
  const chunkOpts = chunkOptionsFromResource(source);
  const cfgHash = chunkerConfigHash(chunkOpts);
  const maxBytes = (source.parse?.max_file_size_mb ?? DEFAULT_MAX_FILE_SIZE_MB) * 1024 * 1024;

  const client = await createFileStorageClient(integration);
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'dogsled-document-'));
  // See extractFileStorageResource: full_refresh rereads every file.
  const alwaysStartsOver = resource.replication.method === 'full_refresh';
  const readAllFiles = opts.fullRefresh === true || alwaysStartsOver;
  const tracker = rowsFileState({
    integration,
    resource,
    integrationName,
    state,
    readAll: readAllFiles,
    nowMs: opts.nowMs ?? Date.now,
  });
  // A run that reads every file replaces its tables, so it never stops for the disk.
  const disk = readAllFiles ? undefined : opts.stagingDisk;
  const maxFiles = resource.limits?.max_files_per_run ?? 10_000;
  const onError = source.parse?.on_error ?? 'record';

  const {
    documents: documentsStream,
    chunks: chunksStream,
    parseErrors: parseErrorsStream,
    acl: aclStream,
  } = documentStreamNames(resource.name);
  const capturePermissions = source.permissions?.capture ?? true;

  let filesProcessed = 0;
  let filesDeferred = 0;
  let documentsEmitted = 0;
  let chunksEmitted = 0;
  let parseErrorsEmitted = 0;
  let schemaEmitted = false;

  const allowedFormats = source.parse?.formats;
  const allowedFormatSet = allowedFormats ? new Set<string>(allowedFormats) : null;

  // A full read replaces every table. An incremental run appends and sends REPLACE per
  // file, so a changed file's previous rows in every stream go before its new rows land.
  const extract = {
    table: { load_strategy: readAllFiles ? ('full_refresh' as const) : ('append' as const) },
  };
  const fileStreams = [documentsStream, chunksStream, parseErrorsStream];
  if (capturePermissions) fileStreams.push(aclStream);

  async function ensureSchemasEmitted(): Promise<void> {
    if (schemaEmitted) return;
    await emitter.emitSchema({ name: documentsStream, output: DOCUMENTS_OUTPUT, extract });
    await emitter.emitSchema({ name: chunksStream, output: CHUNKS_OUTPUT, extract });
    await emitter.emitSchema({ name: parseErrorsStream, output: PARSE_ERRORS_OUTPUT, extract });
    if (capturePermissions) {
      await emitter.emitSchema({ name: aclStream, output: ACL_OUTPUT, extract });
    }
    schemaEmitted = true;
  }

  /** Replace this file's rows in the given streams; a full read already replaces all. */
  async function replaceFileRows(docId: string, streams = fileStreams): Promise<void> {
    await ensureSchemasEmitted();
    if (readAllFiles) return;
    for (const stream of streams) {
      await emitter.emitReplace(stream, 'document_id', [docId]);
    }
  }

  try {
    // The listing has no cap. max_files_per_run counts the files this run reads, so a
    // capped listing would stop among files already read and never reach newer ones.
    for await (const file of client.list({ path: source.path })) {
      const listed = tracker.classify(file);
      // Strip query string + fragment so pre-signed URLs don't leak credentials into
      // the __parse_errors data stream or any thrown error message in this loop.
      const safeUri = sanitizeUriForError(file.uri);
      if (file.size !== undefined && file.size > maxBytes) {
        // Reported on every run. Unread, it waits until the limit is raised, and does not
        // count toward the cap.
        if (listed !== undefined) tracker.tooBig(listed);
        // The file was not read, so its last good rows stay; only the error is current.
        // This also emits the schemas before the first RECORD.
        await replaceFileRows(documentId(file.uri), [parseErrorsStream]);
        await emitParseError(emitter, parseErrorsStream, {
          document_id: documentId(file.uri),
          source_uri: safeUri,
          format: 'unknown',
          error_code: 'file_too_large',
          error_message: `File ${file.size} bytes exceeds max_file_size_bytes ${maxBytes}`,
          parser_version: 'runtime:1.0.0',
        });
        parseErrorsEmitted += 1;
        if (onError === 'fail') {
          throw new ExtractorDataError(
            `File exceeds size limit (${file.size} bytes > ${maxBytes}); on_error=fail`
          );
        }
        continue;
      }
      if (listed !== undefined) tracker.offer(listed);
    }
    // Oldest first, so a capped run leaves only newer files for the next. Failed reads count
    // too, so a path full of unreadable files cannot make one run download without bound.
    const selected = tracker.select();
    filesDeferred = tracker.leftUnread;
    if (filesDeferred > 0) {
      await logger.warn(maxFilesReachedMessage(resource.name, maxFiles, alwaysStartsOver));
    }

    for (const [index, entry] of selected.entries()) {
      const { file } = entry;
      // Files this run does not try stay unread, so the next run starts with them.
      if (disk && !(await disk.fits(file))) {
        filesDeferred += selected.length - index;
        await logger.warn(stagingDiskStopMessage(resource.name, filesDeferred));
        break;
      }
      const safeUri = sanitizeUriForError(file.uri);
      const stagedPath = safeStagePath(tempDir, file);
      let bytes: Uint8Array;
      try {
        await client.download(file, stagedPath);
        bytes = await readFile(stagedPath);
      } catch (err) {
        // Connection-level failures (lost connection, timeout, cancel) fail the run;
        // only per-file problems become parse-error rows.
        if (err instanceof DogsledRuntimeError) throw err;
        tracker.failed(entry);
        // The new version was not read, so its last good rows stay; only the error is current.
        await replaceFileRows(documentId(file.uri), [parseErrorsStream]);
        const rawMessage = err instanceof Error ? err.message : String(err);
        // Storage clients may surface the pre-signed URL inside their own error
        // messages; scrub any occurrence before persisting or rethrowing.
        const scrubbedMessage = rawMessage.split(file.uri).join(safeUri);
        await emitParseError(emitter, parseErrorsStream, {
          document_id: documentId(file.uri),
          source_uri: safeUri,
          format: 'unknown',
          error_code: 'download_failed',
          error_message: scrubbedMessage,
          parser_version: 'runtime:1.0.0',
        });
        parseErrorsEmitted += 1;
        if (onError === 'fail') {
          throw new ExtractorDataError(
            `Download failed for ${safeUri}; on_error=fail: ${scrubbedMessage}`
          );
        }
        continue;
      } finally {
        // Free disk immediately — staged files can pile up to max_files_per_run × file_size
        // (10k × 100 MB = 1 TB worst case) under the temp dir before the final cleanup.
        await rm(stagedPath, { force: true });
      }

      const contentHash = sha256Hex(bytes);
      const docId = documentId(file.uri);
      const docVerId = documentVersionId({
        sourceUri: file.uri,
        contentHash,
        sourceRevision: file.etag,
      });

      const parser = registry.parserForUri(file.uri);
      if (parser?.format === 'pdf') await logPdfIsolationOnce(parser, logger);
      let result: ParseResult;
      if (parser && allowedFormatSet && !allowedFormatSet.has(parser.format)) {
        result = {
          status: 'error',
          format: parser.format,
          errorCode: 'unsupported_format',
          message:
            `File format "${parser.format}" not in source.parse.formats: ` +
            `${[...allowedFormatSet].join(', ')}`,
          parserVersion: 'runtime:1.0.0',
        };
      } else {
        // Delegate to registry.parse so the unsupported_format path uses the registry's
        // sanitizeUriForError (pre-signed S3/GCS query strings carry credentials and must
        // not land in __parse_errors).
        result = await registry.parse(file.uri, bytes, {
          sourceUri: file.uri,
          contentHash,
          sourceRevision: file.etag,
          maxFileSizeBytes: maxBytes,
        });
      }

      await replaceFileRows(docId);

      const extractedAt = new Date().toISOString();
      if (result.status === 'error') {
        await emitParseError(emitter, parseErrorsStream, {
          document_id: docId,
          source_uri: safeUri,
          format: result.format,
          error_code: result.errorCode,
          error_message: result.message,
          parser_version: result.parserVersion,
          failed_at: extractedAt,
        });
        parseErrorsEmitted += 1;
        if (onError === 'fail') {
          // result.message comes from registry.parse and is already URI-sanitized;
          // do not re-introduce the raw file.uri (pre-signed URLs leak credentials).
          throw new ExtractorDataError(`Parse error: ${result.errorCode} — ${result.message}`);
        }
        if (onError === 'skip') {
          // Leave it eligible so a later run tries it again.
          tracker.failed(entry);
          continue;
        }
      } else {
        await emitter.emitRecord(
          documentsStream,
          {
            document_id: docId,
            document_version_id: docVerId,
            source_uri: file.uri,
            content_hash: contentHash,
            source_revision: file.etag ?? null,
            parser_version: result.parserVersion,
            format: result.format,
            text: result.text,
            byte_length: bytes.byteLength,
            extracted_at: extractedAt,
          },
          extractedAt
        );
        documentsEmitted += 1;
        const warnings = result.metadata['warnings'];
        if (Array.isArray(warnings)) {
          for (const warning of warnings) {
            if (typeof warning !== 'string') continue;
            await logger.warn(`${sanitizeUriForError(file.uri)}: ${warning}`);
            // The document loaded, but part of its text is missing: keep a durable record.
            await emitParseError(emitter, parseErrorsStream, {
              document_id: docId,
              source_uri: sanitizeUriForError(file.uri),
              format: result.format,
              error_code: 'partial_text',
              error_message: warning,
              parser_version: result.parserVersion,
              failed_at: extractedAt,
            });
            parseErrorsEmitted += 1;
          }
        }

        const chunks = chunkText(result.text, chunkOpts);
        let limitTruncated = false;
        for (const chunk of chunks) {
          if (opts.limit !== undefined && chunksEmitted >= opts.limit) {
            limitTruncated = true;
            break;
          }
          const id = chunkId({
            documentVersionId: docVerId,
            chunkerConfigHash: cfgHash,
            chunkIndex: chunk.chunkIndex,
            chunkText: chunk.text,
          });
          await emitter.emitRecord(
            chunksStream,
            {
              chunk_id: id,
              document_version_id: docVerId,
              document_id: docId,
              chunk_index: chunk.chunkIndex,
              text: chunk.text,
              token_count: chunk.tokenCount,
              chunker_config_hash: cfgHash,
            },
            extractedAt
          );
          chunksEmitted += 1;
        }
        if (limitTruncated) {
          // Don't mark a file as read when --limit cut its chunks short; otherwise a later
          // run would skip the file even though some chunks were never emitted. Mirror the
          // file-storage extractor's behavior.
          break;
        }
      }

      // ACL evidence capture — `capturePermissions` already gates on registered
      // backends. Look up by the integration's typed source-type (no unsafe cast).
      if (capturePermissions) {
        const provider = getFileStorageSourceType(integration);
        const backend = aclBackendFor(provider);
        if (backend) {
          let aclRows: AclEvidenceRow[] = [];
          try {
            aclRows = await backend.captureForFile({ documentId: docId, file });
          } catch (err) {
            await logger.warn(
              `ACL capture for ${safeUri} failed (${err instanceof Error ? err.message : String(err)}); continuing without evidence rows.`
            );
          }
          for (const row of aclRows) {
            await emitter.emitRecord(aclStream, { ...row, document_id: docId }, row.captured_at);
          }
        }
      }

      tracker.read(entry);
      await disk?.fileRead(file, bytes.byteLength);
      filesProcessed += 1;
      if (opts.limit !== undefined && chunksEmitted >= opts.limit) break;
    }

    // Empty-state flush: downstream consumers wire on schema presence, so the full
    // schema set must be declared even when no files matched.
    await ensureSchemasEmitted();

    await logger.metric(resource.name, {
      files_processed: filesProcessed,
      files_deferred: filesDeferred,
      documents_emitted: documentsEmitted,
      chunks_emitted: chunksEmitted,
      parse_errors_emitted: parseErrorsEmitted,
      records_emitted: documentsEmitted + chunksEmitted + parseErrorsEmitted,
    });

    const bookmark: StreamBookmark = {
      last_run_at: new Date().toISOString(),
      record_count: documentsEmitted + chunksEmitted + parseErrorsEmitted,
    };
    // A full_refresh Resource reads every file on each run, so it keeps no state per file.
    if (!alwaysStartsOver) {
      const next = tracker.next();
      for (const warning of next.warnings) await logger.warn(warning);
      Object.assign(bookmark, next.state);
    }
    if (opts.advanceState && opts.limit == null) {
      state.streams[streamKey(integrationName, resource.name)] = bookmark;
      await stateStore.save(state);
    }
    // The STATE message leaves out which files were read. The loader ignores it, and the state
    // file keeps it.
    await emitter.emitState(resource.name, {
      last_run_at: bookmark.last_run_at,
      record_count: bookmark.record_count,
    });

    return { documentsEmitted, chunksEmitted, parseErrorsEmitted, bookmark };
  } finally {
    await client.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function emitParseError(
  emitter: Emitter,
  stream: string,
  row: {
    document_id: string;
    source_uri: string;
    format: string;
    error_code: string;
    error_message: string;
    parser_version: string;
    failed_at?: string;
  }
): Promise<void> {
  const failedAt = row.failed_at ?? new Date().toISOString();
  await emitter.emitRecord(stream, { ...row, failed_at: failedAt }, failedAt);
}
