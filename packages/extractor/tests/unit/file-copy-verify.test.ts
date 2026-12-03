import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FileCopyResourceSpecSchema } from '../../src/framework/extractor/file-copy-resource.js';
import { GcsFileStorageClient } from '../../src/runtime/clients/gcs-file-client.js';
import { LocalFileStorageClient } from '../../src/runtime/clients/local-file-client.js';
import { S3FileStorageClient } from '../../src/runtime/clients/s3-file-client.js';
import { sftpError } from '../../src/runtime/clients/sftp-errors.js';
import { ControlLogger } from '../../src/runtime/control.js';
import { SourceChangedError } from '../../src/runtime/errors.js';
import { Emitter } from '../../src/runtime/emitter.js';
import { COPY_REPORT_MAX_ENTRIES, writeCopyReport } from '../../src/runtime/copy-report.js';
import { extractFileCopyResource } from '../../src/runtime/file-copy-extractor.js';
import { createFileStorageClient } from '../../src/runtime/file-storage-client.js';
import { FakeWritable } from '../helpers/fixtures.js';

import type {
  DownloadFileOptions,
  FileStorageClient,
  ListedFile,
} from '../../src/framework/core/index.js';
import type { StateStore } from '../../src/runtime/state.js';
import type { ExtractorState, IntegrationSpec } from '../../src/types/index.js';

vi.mock('../../src/runtime/file-storage-client.js', () => ({
  createFileStorageClient: vi.fn(),
}));

afterEach(() => {
  vi.mocked(createFileStorageClient).mockReset();
});

/** Minutes after noon UTC on a day well before the run's clock. */
const at = (minutes: number): string => new Date(Date.UTC(2026, 10, 19, 12, minutes)).toISOString();
const md5Hex = (body: Buffer | string): string => createHash('md5').update(body).digest('hex');
const b64 = (algorithm: 'md5' | 'sha256', body: Buffer | string): string =>
  createHash(algorithm).update(body).digest('base64');
/** The published check values of CRC-64/NVME and CRC-32C for "123456789". */
const CRC64NVME_123456789 = Buffer.from('ae8b14860a799888', 'hex').toString('base64');
const CRC32C_123456789 = Buffer.from('e3069283', 'hex').toString('base64');

const integration = (source_type: 's3' | 'gcs' | 'sftp' | 'local') =>
  ({
    spec_version: '1',
    type: 'integration',
    name: 'landing',
    source_type,
    connection: { bucket: 'landing-bucket' },
    auth: { type: 'none' },
  }) as IntegrationSpec;

const resource = (overrides: Record<string, unknown> = {}) =>
  FileCopyResourceSpecSchema.parse({
    spec_version: '1',
    type: 'resource',
    name: 'drops',
    integration: 'landing',
    source: { kind: 'copy', path: 'incoming/**/*' },
    replication: { method: 'incremental_append', cursor: { field: 'last_modified' } },
    ...overrides,
  });

/** Reads each FILE's temp file and deletes it, as the loader does once it has written it. */
class LoaderStandIn extends FakeWritable {
  readonly copies = new Map<string, Buffer>();
  private readonly consuming: Promise<void>[] = [];

  override write(chunk: string): boolean {
    super.write(chunk);
    if (chunk.trim() === '') return true;
    const message = JSON.parse(chunk) as Record<string, unknown>;
    if (message['type'] === 'FILE') this.consuming.push(this.consume(message));
    return true;
  }

  async settled(): Promise<void> {
    await Promise.all(this.consuming);
  }

  private async consume(message: Record<string, unknown>): Promise<void> {
    const file = fileURLToPath(message['uri'] as string);
    this.copies.set(message['relative_key'] as string, await readFile(file));
    await rm(file, { force: true });
  }
}

function memoryStateStore(state: ExtractorState): StateStore {
  return {
    load: vi.fn().mockResolvedValue(state),
    save: vi.fn().mockImplementation(async (next: ExtractorState) => {
      state.streams = next.streams;
    }),
  };
}

interface RunOptions {
  source?: IntegrationSpec;
  spec?: ReturnType<typeof resource>;
  runDir?: string;
  limit?: number;
}

async function run(client: FileStorageClient, state: ExtractorState, options: RunOptions = {}) {
  vi.mocked(createFileStorageClient).mockResolvedValueOnce(client);
  const loader = new LoaderStandIn();
  const stderr = new FakeWritable();
  const store = memoryStateStore(state);
  const outcome = extractFileCopyResource({
    integration: options.source ?? integration('s3'),
    resource: options.spec ?? resource(),
    integrationName: 'landing',
    emitter: new Emitter('stdout', 'output', { stdoutStream: loader }),
    logger: new ControlLogger({ stream: stderr }),
    state,
    stateStore: store,
    advanceState: true,
    pollMs: 2,
    nowMs: () => Date.UTC(2030, 0, 1),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.runDir
      ? { report: { runDir: options.runDir, stateDir: path.join(options.runDir, '.extractor') } }
      : {}),
  });
  const result = await outcome.finally(() => loader.settled());
  const lines = stderr.chunks.map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    result,
    loader,
    store,
    warnings: lines.filter((line) => line['level'] === 'warn').map((line) => line['message']),
    metrics: lines.find((line) => line['type'] === 'METRIC')?.['metrics'] as
      Record<string, unknown> | undefined,
  };
}

/** Like `run`, for a run that must fail: returns its error and what the loader got. */
async function runFailing(client: FileStorageClient, state: ExtractorState, options?: RunOptions) {
  const loader = new LoaderStandIn();
  vi.mocked(createFileStorageClient).mockResolvedValueOnce(client);
  const store = memoryStateStore(state);
  const error = await extractFileCopyResource({
    integration: options?.source ?? integration('s3'),
    resource: options?.spec ?? resource(),
    integrationName: 'landing',
    emitter: new Emitter('stdout', 'output', { stdoutStream: loader }),
    logger: new ControlLogger({ stream: new FakeWritable() }),
    state,
    stateStore: store,
    advanceState: true,
    pollMs: 2,
    nowMs: () => Date.UTC(2030, 0, 1),
    ...(options?.runDir
      ? { report: { runDir: options.runDir, stateDir: path.join(options.runDir, '.extractor') } }
      : {}),
  }).then(
    () => undefined,
    (failure: unknown) => failure as Error
  );
  await loader.settled();
  return { error, loader, store };
}

interface S3Object {
  key: string;
  body: Buffer;
  etag: string;
  modified: string;
  /** Extra GetObject response fields, such as stored checksums and encryption. */
  headers?: Record<string, string>;
}

/**
 * An S3 bucket behind the real client. `listed` is what ListObjectsV2 returns; `stored` is what
 * GetObject finds, which a test changes to stand for a write after the listing. `serve` can
 * replace the bytes of one GET, to stand for a read that went wrong.
 */
function fakeS3(
  listed: S3Object[],
  options: {
    stored?: S3Object[];
    serve?: (object: S3Object, attempt: number) => Buffer;
    /** Fails the body stream of one GET, as the SDK does when its own checksum check fails. */
    breakBody?: (object: S3Object, attempt: number) => Error | undefined;
    /** Fails every GET with this S3 error name and HTTP status. */
    failGet?: { name: string; status: number };
    endpoint?: string;
    bucket?: string;
  } = {}
) {
  const gets: Array<Record<string, unknown>> = [];
  const attempts = new Map<string, number>();
  class ListObjectsV2Command {
    constructor(readonly input: Record<string, unknown>) {}
  }
  class GetObjectCommand {
    constructor(readonly input: Record<string, unknown>) {}
  }
  const failure = (name: string, status: number) =>
    Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
  const send = async (command: unknown): Promise<unknown> => {
    if (command instanceof ListObjectsV2Command) {
      return {
        Contents: listed.map((object) => ({
          Key: object.key,
          LastModified: new Date(object.modified),
          ETag: `"${object.etag}"`,
          Size: object.body.length,
        })),
      };
    }
    const { input } = command as GetObjectCommand;
    gets.push(input);
    if (options.failGet) throw failure(options.failGet.name, options.failGet.status);
    const object = (options.stored ?? listed).find((candidate) => candidate.key === input['Key']);
    if (!object) throw failure('NoSuchKey', 404);
    if (input['IfMatch'] !== undefined && input['IfMatch'] !== `"${object.etag}"`) {
      throw failure('PreconditionFailed', 412);
    }
    const attempt = (attempts.get(object.key) ?? 0) + 1;
    attempts.set(object.key, attempt);
    const body = options.serve?.(object, attempt) ?? object.body;
    const broken = options.breakBody?.(object, attempt);
    return {
      Body: broken
        ? new Readable({
            read() {
              this.destroy(broken);
            },
          })
        : Readable.from([body]),
      ContentLength: body.length,
      ETag: `"${object.etag}"`,
      ...object.headers,
    };
  };
  const client = new S3FileStorageClient(
    {
      bucket: options.bucket ?? 'landing-bucket',
      region: 'us-east-1',
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    },
    { type: 'default' },
    { client: { send }, ListObjectsV2Command, GetObjectCommand }
  );
  return { client, gets, attempts };
}

const s3Object = (name: string, minutes: number, body: string, etag?: string): S3Object => ({
  key: `incoming/${name}`,
  body: Buffer.from(body),
  etag: etag ?? md5Hex(body),
  modified: at(minutes),
});

async function tempRunDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copy-verify-'));
  dirs.push(dir);
  return dir;
}
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function readReport(runDir: string, relative: unknown): Promise<unknown[]> {
  const text = await readFile(path.join(runDir, relative as string), 'utf8');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown);
}

describe('copy extractor: S3 downloads are pinned to the listed version', () => {
  it('sends If-Match with the listed ETag and asks for the stored checksum', async () => {
    const s3 = fakeS3([s3Object('a.csv', 0, 'alpha')]);

    await run(s3.client, { streams: {} });

    expect(s3.gets).toEqual([
      {
        Bucket: 'landing-bucket',
        Key: 'incoming/a.csv',
        IfMatch: `"${md5Hex('alpha')}"`,
        ChecksumMode: 'ENABLED',
      },
    ]);
  });

  it('skips a file that changed after the listing, warns, and copies it on the next run', async () => {
    const listed = [s3Object('a.csv', 0, 'alpha'), s3Object('b.csv', 1, 'bravo')];
    const rewritten = s3Object('b.csv', 600, 'bravo, rewritten');
    const state: ExtractorState = { streams: {} };

    const first = await run(fakeS3(listed, { stored: [listed[0]!, rewritten] }).client, state);

    expect([...first.loader.copies.keys()]).toEqual(['a.csv']);
    expect(first.warnings).toEqual([
      expect.stringMatching(
        /^Skipping s3:\/\/landing-bucket\/incoming\/b\.csv: it changed at the source after it was listed \(S3 has another version of the object \(HTTP 412\)\)/
      ),
    ]);
    expect(first.metrics).toMatchObject({ files_processed: 1, files_changed_at_source: 1 });
    expect(first.result.filesChangedAtSource).toBe(1);

    const second = await run(fakeS3([listed[0]!, rewritten]).client, state);
    expect(second.loader.copies.get('b.csv')?.toString()).toBe('bravo, rewritten');
    expect([...second.loader.copies.keys()]).toEqual(['b.csv']);
  });

  it('keeps a retry token for a changed file that the settled point moves past', async () => {
    // Four old files and room for one token: the settled point moves on as far as it can.
    const listed = ['a', 'b', 'c', 'd'].map((name, index) => s3Object(`${name}.csv`, index, name));
    const spec = resource({ limits: { max_tracked_files: 1 } });
    const state: ExtractorState = { streams: {} };
    // b's GET finds another ETag this once, then the listed version again (a restore).
    const flicker = { ...listed[1]!, etag: md5Hex('other') };

    const first = await run(
      fakeS3(listed, { stored: [listed[0]!, flicker, listed[2]!, listed[3]!] }).client,
      state,
      { spec }
    );
    expect([...first.loader.copies.keys()].sort()).toEqual(['a.csv', 'c.csv', 'd.csv']);
    const saved = state.streams['landing/drops'];
    expect(saved?.settled).toBeDefined();
    expect(saved?.retry).toHaveLength(11);

    const second = await run(fakeS3(listed).client, state, { spec });
    expect([...second.loader.copies.keys()]).toEqual(['b.csv']);
    expect(state.streams['landing/drops']?.retry).toBeUndefined();
  });

  it('sends the ETag back exactly as S3 listed it, uppercase included', async () => {
    const runDir = await tempRunDir();
    const upper = s3Object('a.csv', 0, 'alpha', md5Hex('alpha').toUpperCase());
    const s3 = fakeS3([upper]);

    const { loader, metrics } = await run(s3.client, { streams: {} }, { runDir });

    expect(s3.gets[0]?.['IfMatch']).toBe(`"${md5Hex('alpha').toUpperCase()}"`);
    expect(loader.copies.get('a.csv')?.toString()).toBe('alpha');
    const [line] = await readReport(runDir, metrics?.['copy_report']);
    expect(line).toMatchObject({
      source_version: `etag:${md5Hex('alpha').toUpperCase()}`,
      check: 'md5',
      source_checksum: `md5:${b64('md5', 'alpha')}`,
    });
  });

  it.each([
    ['NoSuchBucket', 404],
    ['NotFound', 404],
  ])('fails the run on %s, which is not a change to one file', async (name, status) => {
    const s3 = fakeS3([s3Object('a.csv', 0, 'alpha')], { failGet: { name, status } });

    const { error, store } = await runFailing(s3.client, { streams: {} });

    expect(error?.name).toBe(name);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('fails the run when every file it chose changed at the source', async () => {
    const listed = [s3Object('a.csv', 0, 'alpha'), s3Object('b.csv', 1, 'bravo')];
    const stored = listed.map((object) => ({ ...object, etag: md5Hex(`${object.key} 2`) }));

    const { error, loader, store } = await runFailing(fakeS3(listed, { stored }).client, {
      streams: {},
    });

    expect(error?.message).toMatch(
      /^Every file that drops chose to copy \(2\) changed at the source after it was listed/
    );
    expect(loader.copies.size).toBe(0);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('skips a file deleted after the listing instead of failing the run', async () => {
    const listed = [s3Object('a.csv', 0, 'alpha'), s3Object('gone.csv', 1, 'gone')];

    const { loader, warnings } = await run(fakeS3(listed, { stored: [listed[0]!] }).client, {
      streams: {},
    });

    expect([...loader.copies.keys()]).toEqual(['a.csv']);
    expect(warnings[0]).toMatch(/S3 no longer has the object \(NoSuchKey\)/);
  });
});

describe('copy extractor: size and checksum checks', () => {
  it('downloads a file of the wrong size twice more, then fails before sending it', async () => {
    const listed = [s3Object('a.csv', 0, 'alpha'), s3Object('short.csv', 1, 'complete')];
    const s3 = fakeS3(listed, {
      serve: (object) => (object.key.endsWith('short.csv') ? Buffer.from('compl') : object.body),
    });
    const state: ExtractorState = { streams: {} };

    const { error, loader, store } = await runFailing(s3.client, state);

    expect(error?.message).toMatch(
      /incoming\/short\.csv: downloaded 5 bytes where the listing gives 8, in 3 downloads of the same version/
    );
    expect(s3.attempts.get('incoming/short.csv')).toBe(3);
    expect(loader.copies.has('short.csv')).toBe(false);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('copies a file whose second download has the right size', async () => {
    const s3 = fakeS3([s3Object('a.csv', 0, 'alpha')], {
      serve: (object, attempt) => (attempt === 1 ? Buffer.from('alp') : object.body),
    });

    const { loader, warnings } = await run(s3.client, { streams: {} });

    expect(loader.copies.get('a.csv')?.toString()).toBe('alpha');
    expect(warnings).toEqual([expect.stringMatching(/Downloading it again \(2 of 3\)/)]);
  });

  it('downloads again when the S3 SDK finds a checksum mismatch, and fails after three', async () => {
    const mismatch = () =>
      new Error('Checksum mismatch: expected "a" but received "b" in response header "x"');
    const recovers = fakeS3([s3Object('a.csv', 0, 'alpha')], {
      breakBody: (_object, attempt) => (attempt === 1 ? mismatch() : undefined),
    });
    const { loader, warnings } = await run(recovers.client, { streams: {} });
    expect(loader.copies.get('a.csv')?.toString()).toBe('alpha');
    expect(warnings).toEqual([
      expect.stringMatching(
        /the S3 SDK found that its checksum does not match\. Downloading it again \(2 of 3\)/
      ),
    ]);

    const never = fakeS3([s3Object('a.csv', 0, 'alpha')], { breakBody: mismatch });
    const { error } = await runFailing(never.client, { streams: {} });
    expect(error?.message).toMatch(/does not match, in 3 downloads/);
    expect(never.attempts.get('incoming/a.csv')).toBe(3);
  });

  it('checks a stored full-object checksum and records it', async () => {
    const runDir = await tempRunDir();
    const object = {
      ...s3Object('a.csv', 0, '123456789', `${md5Hex('parts')}-1`),
      headers: { ChecksumCRC64NVME: CRC64NVME_123456789, ChecksumType: 'FULL_OBJECT' },
    };

    const { metrics } = await run(fakeS3([object]).client, { streams: {} }, { runDir });

    const [line] = await readReport(runDir, metrics?.['copy_report']);
    expect(line).toMatchObject({
      check: 'checksum',
      source_checksum: `crc64nvme:${CRC64NVME_123456789}`,
    });
  });

  it('fails a file whose bytes never match the stored checksum, after two more downloads', async () => {
    const object = {
      ...s3Object('a.csv', 0, 'alpha'),
      headers: { ChecksumSHA256: b64('sha256', 'alphA'), ChecksumType: 'FULL_OBJECT' },
    };
    const s3 = fakeS3([object]);

    const { error, loader } = await runFailing(s3.client, { streams: {} });

    expect(error?.message).toMatch(/sha256 .* where the source gives .*, in 3 downloads/);
    expect(s3.attempts.get('incoming/a.csv')).toBe(3);
    expect(loader.copies.size).toBe(0);
  });

  it.each([
    [
      'S3 says the type is COMPOSITE',
      { ChecksumSHA256: b64('sha256', 'parts'), ChecksumType: 'COMPOSITE' },
    ],
    // A store that leaves out the type still marks a composite value with its part count.
    ['the value ends in its part count', { ChecksumCRC32C: 'AAAAAA==-2' }],
  ])(
    'checks only the size of a multipart object whose checksum is composite: %s',
    async (_case, headers) => {
      const runDir = await tempRunDir();
      const object = { ...s3Object('a.csv', 0, 'alpha', `${md5Hex('parts')}-2`), headers };

      const { loader, metrics } = await run(fakeS3([object]).client, { streams: {} }, { runDir });

      expect(loader.copies.get('a.csv')?.toString()).toBe('alpha');
      const [line] = await readReport(runDir, metrics?.['copy_report']);
      expect(line).toMatchObject({ check: 'size', source_checksum: null });
    }
  );
});

describe('copy extractor: an S3 ETag read as MD5', () => {
  const checkOf = async (
    object: S3Object,
    options: { endpoint?: string; bucket?: string } = {}
  ): Promise<unknown> => {
    const runDir = await tempRunDir();
    const { metrics } = await run(fakeS3([object], options).client, { streams: {} }, { runDir });
    const [line] = (await readReport(runDir, metrics?.['copy_report'])) as Array<{
      check: string;
      source_checksum: string | null;
    }>;
    return line && [line.check, line.source_checksum];
  };

  it('compares the MD5 of a single-part object without KMS', async () => {
    await expect(checkOf(s3Object('a.csv', 0, 'alpha'))).resolves.toEqual([
      'md5',
      `md5:${b64('md5', 'alpha')}`,
    ]);
    await expect(
      checkOf({ ...s3Object('a.csv', 0, 'alpha'), headers: { ServerSideEncryption: 'AES256' } })
    ).resolves.toEqual(['md5', `md5:${b64('md5', 'alpha')}`]);
  });

  it.each([
    ['a multipart ETag', { ...s3Object('a.csv', 0, 'alpha', `${md5Hex('alpha')}-1`) }, {}],
    [
      'SSE-KMS',
      { ...s3Object('a.csv', 0, 'alpha'), headers: { ServerSideEncryption: 'aws:kms' } },
      {},
    ],
    [
      'DSSE-KMS',
      { ...s3Object('a.csv', 0, 'alpha'), headers: { ServerSideEncryption: 'aws:kms:dsse' } },
      {},
    ],
    [
      'SSE-C',
      { ...s3Object('a.csv', 0, 'alpha'), headers: { SSECustomerAlgorithm: 'AES256' } },
      {},
    ],
    ['a custom endpoint', s3Object('a.csv', 0, 'alpha'), { endpoint: 'https://s3.example.com' }],
    ['a directory bucket', s3Object('a.csv', 0, 'alpha'), { bucket: 'landing--use1-az4--x-s3' }],
  ])('checks only the size with %s', async (_case, object, options) => {
    await expect(checkOf(object, options)).resolves.toEqual(['size', null]);
  });

  it('fails a file whose bytes do not match a plain MD5 ETag', async () => {
    const s3 = fakeS3([s3Object('a.csv', 0, 'alpha', md5Hex('alphA'))]);

    const { error } = await runFailing(s3.client, { streams: {} });

    expect(error?.message).toMatch(/md5 .* where the source gives .*, in 3 downloads/);
  });
});

describe('copy extractor: GCS', () => {
  const gcsObject = (
    name: string,
    body: string,
    generation: string,
    checksums: { md5Hash?: string; crc32c?: string } = {}
  ) => ({
    name: `incoming/${name}`,
    metadata: {
      updated: at(0),
      timeCreated: at(0),
      etag: `etag-${generation}`,
      generation,
      size: Buffer.byteLength(body),
      ...checksums,
    },
    body,
  });

  function gcs(listed: ReturnType<typeof gcsObject>[], stored = listed) {
    const bucket = {
      getFiles: async () => [listed, undefined] as [typeof listed, undefined],
      file: (name: string, options?: { generation?: string }) => ({
        name,
        async download({ destination }: { destination: string }) {
          const object = stored.find(
            (candidate) =>
              candidate.name === name && candidate.metadata.generation === options?.generation
          );
          if (!object) throw Object.assign(new Error('No such object'), { code: 404 });
          await writeFile(destination, object.body);
        },
      }),
    };
    return GcsFileStorageClient.create({ bucket: 'landing-bucket' }, { type: 'adc' }, {
      bucket,
    } as unknown as Parameters<typeof GcsFileStorageClient.create>[2]);
  }

  it('compares the listed MD5 and records it', async () => {
    const runDir = await tempRunDir();
    const client = await gcs([
      gcsObject('a.csv', 'alpha', '7', {
        md5Hash: b64('md5', 'alpha'),
        crc32c: CRC32C_123456789,
      }),
    ]);

    const { metrics } = await run(client, { streams: {} }, { source: integration('gcs'), runDir });

    const [line] = await readReport(runDir, metrics?.['copy_report']);
    expect(line).toMatchObject({
      source_version: 'generation:7',
      check: 'checksum',
      source_checksum: `md5:${b64('md5', 'alpha')}`,
    });
  });

  it('compares CRC32C when the object has no MD5, and fails on a mismatch', async () => {
    // A composite object has a CRC32C but no MD5.
    const crc32c = { crc32c: CRC32C_123456789 };
    const good = await gcs([gcsObject('a.csv', '123456789', '7', crc32c)]);
    const runDir = await tempRunDir();
    const { metrics } = await run(good, { streams: {} }, { source: integration('gcs'), runDir });
    const [line] = await readReport(runDir, metrics?.['copy_report']);
    expect(line).toMatchObject({
      check: 'checksum',
      source_checksum: `crc32c:${CRC32C_123456789}`,
    });

    const bad = await gcs([gcsObject('a.csv', '123456780', '7', crc32c)]);
    const { error } = await runFailing(bad, { streams: {} }, { source: integration('gcs') });
    expect(error?.message).toContain(`where the source gives ${CRC32C_123456789}, in 3 downloads`);
  });

  it('skips an object whose listed generation is gone', async () => {
    const listed = [gcsObject('a.csv', 'alpha', '7'), gcsObject('b.csv', 'bravo', '8')];
    const client = await gcs(listed, [listed[0]!, gcsObject('b.csv', 'bravo 2', '9')]);

    const { loader, warnings } = await run(client, { streams: {} }, { source: integration('gcs') });

    expect([...loader.copies.keys()]).toEqual(['a.csv']);
    expect(warnings[0]).toMatch(/GCS no longer has generation 8 of the object \(HTTP 404\)/);
  });
});

/**
 * The extractor loads `@google-cloud/storage` only at run time and doesn't depend on it, so these
 * tests borrow the loader's copy and run it against a local server that answers as GCS does.
 */
const storageLibrary = createRequire(new URL('../../../loader/package.json', import.meta.url))(
  '@google-cloud/storage'
) as typeof import('@google-cloud/storage');

interface GcsServerObject {
  name: string;
  generation: string;
  body: Buffer;
}

async function gcsServer(
  objects: GcsServerObject[],
  options: {
    /** What downloads find, when it differs from the listing. */
    stored?: GcsServerObject[];
    /** Answers this GET with a stored hash that the bytes don't match. */
    wrongHash?: (object: GcsServerObject, attempt: number) => boolean;
    /** Answers every download as if the bucket had been deleted after the listing. */
    bucketGone?: boolean;
  } = {}
): Promise<{ client: FileStorageClient; attempts: Map<string, number> }> {
  const attempts = new Map<string, number>();
  const hashOf = (body: Buffer) => {
    const crc32c = new storageLibrary.CRC32C();
    crc32c.update(body);
    return `crc32c=${crc32c.toString()},md5=${b64('md5', body)}`;
  };
  const notFound = (res: import('node:http').ServerResponse, message: string) => {
    res.statusCode = 404;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: { code: 404, message } }));
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const objectPath = /^\/storage\/v1\/b\/landing-bucket\/o\/(.+)$/.exec(url.pathname);
    if (url.pathname === '/storage/v1/b/landing-bucket/o') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          items: objects.map((object) => ({
            name: object.name,
            generation: object.generation,
            size: String(object.body.length),
            md5Hash: b64('md5', object.body),
            updated: at(0),
            timeCreated: at(0),
          })),
        })
      );
      return;
    }
    if (objectPath && url.searchParams.get('alt') === 'media') {
      if (options.bucketGone) return notFound(res, 'The specified bucket does not exist.');
      const name = decodeURIComponent(objectPath[1]!);
      const object = (options.stored ?? objects).find(
        (candidate) =>
          candidate.name === name && candidate.generation === url.searchParams.get('generation')
      );
      if (!object) return notFound(res, `No such object: landing-bucket/${name}`);
      const attempt = (attempts.get(name) ?? 0) + 1;
      attempts.set(name, attempt);
      const wrong = options.wrongHash?.(object, attempt) === true;
      res.setHeader('x-goog-hash', hashOf(wrong ? Buffer.from('other') : object.body));
      res.setHeader('x-goog-stored-content-encoding', 'identity');
      res.end(object.body);
      return;
    }
    notFound(res, 'Not Found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const storage = new storageLibrary.Storage({
    apiEndpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    projectId: 'example-project',
    retryOptions: { autoRetry: false },
  });
  const client = await GcsFileStorageClient.create({ bucket: 'landing-bucket' }, { type: 'adc' }, {
    bucket: storage.bucket('landing-bucket'),
  } as unknown as Parameters<typeof GcsFileStorageClient.create>[2]);
  return { client, attempts };
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('copy extractor: GCS through @google-cloud/storage', () => {
  const object = (name: string, body: string, generation = '7'): GcsServerObject => ({
    name: `incoming/${name}`,
    generation,
    body: Buffer.from(body),
  });

  it('downloads again when the library finds a hash mismatch, and fails after three', async () => {
    const recovers = await gcsServer([object('a.csv', 'alpha')], {
      wrongHash: (_object, attempt) => attempt === 1,
    });
    const { loader, warnings } = await run(
      recovers.client,
      { streams: {} },
      {
        source: integration('gcs'),
      }
    );
    expect(loader.copies.get('a.csv')?.toString()).toBe('alpha');
    expect(warnings).toEqual([
      expect.stringMatching(
        /stored CRC32C or MD5 does not match\. Downloading it again \(2 of 3\)/
      ),
    ]);

    const never = await gcsServer([object('a.csv', 'alpha')], { wrongHash: () => true });
    const { error } = await runFailing(
      never.client,
      { streams: {} },
      {
        source: integration('gcs'),
      }
    );
    expect(error?.message).toMatch(/does not match, in 3 downloads/);
    expect(never.attempts.get('incoming/a.csv')).toBe(3);
  });

  it('skips an object whose listed generation is gone', async () => {
    // b.csv is replaced after the listing: only generation 8 is left.
    const listed = [object('a.csv', 'alpha'), object('b.csv', 'bravo')];
    const { client } = await gcsServer(listed, {
      stored: [listed[0]!, object('b.csv', 'bravo 2', '8')],
    });

    const { loader, warnings } = await run(client, { streams: {} }, { source: integration('gcs') });

    expect([...loader.copies.keys()]).toEqual(['a.csv']);
    expect(warnings[0]).toMatch(/GCS no longer has generation 7 of the object \(HTTP 404\)/);
  });

  it('fails the run when the bucket is gone, which is not a change to one file', async () => {
    const { client } = await gcsServer([object('a.csv', 'alpha')], { bucketGone: true });

    const { error, store } = await runFailing(
      client,
      { streams: {} },
      {
        source: integration('gcs'),
      }
    );

    expect(error?.message).toMatch(/The specified bucket does not exist/);
    expect(error).not.toBeInstanceOf(SourceChangedError);
    expect(store.save).not.toHaveBeenCalled();
  });
});

describe('copy extractor: SFTP', () => {
  /** An SFTP client stand-in that enforces `expected` as the real one does. */
  function fakeSftp(
    files: Array<{ name: string; body: string; mtime: number }>,
    changed?: string,
    unpinned = false
  ) {
    const options: DownloadFileOptions[] = [];
    const client: FileStorageClient = {
      async *list() {
        for (const file of files) {
          yield {
            path: `incoming/${file.name}`,
            uri: `sftp://sftp.example.com/incoming/${file.name}`,
            last_modified: new Date(file.mtime * 1000).toISOString(),
            etag: `${file.mtime}-${file.body.length}`,
            size: file.body.length,
          } satisfies ListedFile;
        }
      },
      async download(listed, target, downloadOptions) {
        options.push(downloadOptions ?? {});
        const file = files.find((candidate) => `incoming/${candidate.name}` === listed.path)!;
        if (listed.path === `incoming/${changed}`) throw sftpError('SFTP_FILE_CHANGED', 'download');
        await writeFile(target, file.body);
        return {
          file: listed,
          path: target,
          bytes_downloaded: file.body.length,
          ...(unpinned ? { pinned: false } : {}),
        };
      },
      async close() {},
    };
    return { client, options };
  }

  it('pins each download to the listed size and modified time', async () => {
    const sftp = fakeSftp([{ name: 'a.csv', body: 'alpha', mtime: 1_700_000_000 }]);

    await run(sftp.client, { streams: {} }, { source: integration('sftp') });

    expect(sftp.options[0]?.expected).toEqual({ size: 5, mtimeSeconds: 1_700_000_000 });
  });

  it('copies unpinned, checks size only, and says so once, when the server cannot pin', async () => {
    const runDir = await tempRunDir();
    const files = [
      { name: 'a.csv', body: 'alpha', mtime: 1_700_000_000 },
      { name: 'b.csv', body: 'bravo', mtime: 1_700_000_100 },
    ];

    const { loader, warnings, metrics } = await run(
      fakeSftp(files, undefined, true).client,
      { streams: {} },
      { source: integration('sftp'), runDir }
    );

    expect([...loader.copies.keys()].sort()).toEqual(['a.csv', 'b.csv']);
    expect(warnings).toEqual([expect.stringMatching(/cannot pin its downloads/)]);
    const lines = await readReport(runDir, metrics?.['copy_report']);
    expect(lines).toEqual([
      expect.objectContaining({ check: 'size', status: 'copied' }),
      expect.objectContaining({ check: 'size', status: 'copied' }),
    ]);
  });

  it('skips a file whose size or time changed, and copies it on the next run', async () => {
    const files = [
      { name: 'a.csv', body: 'alpha', mtime: 1_700_000_000 },
      { name: 'b.csv', body: 'bravo', mtime: 1_700_000_100 },
    ];
    const state: ExtractorState = { streams: {} };
    const source = integration('sftp');

    const first = await run(fakeSftp(files, 'b.csv').client, state, { source });
    expect([...first.loader.copies.keys()]).toEqual(['a.csv']);
    expect(first.warnings[0]).toMatch(/SFTP server gives another size or modified time/);

    const second = await run(fakeSftp(files).client, state, { source });
    expect([...second.loader.copies.keys()]).toEqual(['b.csv']);
  });
});

describe('copy extractor: local folder', () => {
  it('skips a file that changes after the listing instead of copying it part way', async () => {
    const base = await tempRunDir();
    await writeFile(path.join(base, 'growing.log'), 'line 1\n');
    await writeFile(path.join(base, 'done.log'), 'done\n');
    const local = new LocalFileStorageClient({ base_directory: base });
    // The listing finishes, then a writer appends to the file before the copy reads it.
    const client: FileStorageClient = {
      async *list(options) {
        yield* local.list(options);
        await writeFile(path.join(base, 'growing.log'), 'line 1\nline 2\n');
      },
      download: (file, target, options) => local.download(file, target, options),
      close: () => local.close(),
    };
    const source = {
      ...integration('local'),
      connection: { base_directory: base },
    } as IntegrationSpec;
    const spec = resource({ source: { kind: 'copy', path: '*.log' } });

    const { loader, warnings } = await run(client, { streams: {} }, { source, spec });

    expect([...loader.copies.keys()]).toEqual(['done.log']);
    expect(warnings[0]).toMatch(/its size or modified time is not what the listing gave/);
  });

  it('reports a file removed while it is copied as a change at the source', async () => {
    const base = await tempRunDir();
    const local = new LocalFileStorageClient({ base_directory: base });
    // Unpinned, nothing looks at the file before the copy reads it.
    const download = local.download(
      { path: 'gone.log', uri: 'file:///gone.log', size: 4 },
      path.join(base, 'out', 'gone.log')
    );
    await expect(download).rejects.toThrow(SourceChangedError);
    await expect(download).rejects.toMatchObject({ reason: 'the folder no longer has the file' });
  });
});

describe('copy extractor: the per-file report and the METRIC counts', () => {
  it('writes one sorted line per file, names it in METRIC, and counts every listed file', async () => {
    const runDir = await tempRunDir();
    const state: ExtractorState = { streams: {} };
    const old = s3Object('0-old.csv', 0, 'old');
    // An earlier run copied `0-old.csv`.
    await run(fakeS3([old]).client, state);

    const listed = [
      s3Object('z.csv', 1, 'zulu'),
      s3Object('m.csv', 2, 'mike'),
      s3Object('2026/a.csv', 3, 'alpha'),
      s3Object('later.csv', 4, 'later'),
      old,
      { ...s3Object('folder/', 0, ''), etag: md5Hex('') },
    ];
    const stored = listed.map((object) =>
      object.key.endsWith('m.csv') ? { ...object, etag: md5Hex('mike 2') } : object
    );
    const spec = resource({ limits: { max_files_per_run: 3 } });

    const { metrics } = await run(fakeS3(listed, { stored }).client, state, { runDir, spec });

    expect(metrics).toEqual({
      files_listed: 6,
      files_skipped: 4,
      files_processed: 2,
      bytes_downloaded: 9,
      files_selected: 3,
      files_deferred: 1,
      files_already_copied: 1,
      files_changed_at_source: 1,
      copy_report: '.extractor/copy-reports/landing/drops.ndjson',
      copy_report_omitted: 0,
      records_emitted: 0,
    });
    const text = await readFile(path.join(runDir, metrics!['copy_report'] as string), 'utf8');
    expect(text.split('\n')).toEqual([
      JSON.stringify({
        source_key: 'incoming/2026/a.csv',
        relative_key: '2026/a.csv',
        size: 5,
        source_version: `etag:${md5Hex('alpha')}`,
        check: 'md5',
        source_checksum: `md5:${b64('md5', 'alpha')}`,
        destination_checksum: null,
        status: 'copied',
        reason: null,
      }),
      JSON.stringify({
        source_key: 'incoming/m.csv',
        relative_key: 'm.csv',
        size: 4,
        source_version: `etag:${md5Hex('mike')}`,
        check: null,
        source_checksum: null,
        destination_checksum: null,
        status: 'skipped_changed_at_source',
        reason: 'S3 has another version of the object (HTTP 412)',
      }),
      JSON.stringify({
        source_key: 'incoming/z.csv',
        relative_key: 'z.csv',
        size: 4,
        source_version: `etag:${md5Hex('zulu')}`,
        check: 'md5',
        source_checksum: `md5:${b64('md5', 'zulu')}`,
        destination_checksum: null,
        status: 'copied',
        reason: null,
      }),
      '',
    ]);
    expect(text).not.toContain('landing-bucket');
  });

  it('keeps at most 10,000 lines, the first by source key, and counts the rest', async () => {
    const runDir = await tempRunDir();
    const file = path.join(runDir, 'report.ndjson');
    const entries = Array.from({ length: COPY_REPORT_MAX_ENTRIES + 1 }, (_, index) => ({
      source_key: `k${String(COPY_REPORT_MAX_ENTRIES - index).padStart(5, '0')}`,
      relative_key: 'x',
      size: 1,
      source_version: null,
      check: 'size' as const,
      source_checksum: null,
      destination_checksum: null,
      status: 'copied' as const,
      reason: null,
    }));

    await expect(writeCopyReport(file, entries)).resolves.toEqual({
      written: COPY_REPORT_MAX_ENTRIES,
      omitted: 1,
    });
    const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => line !== '');
    expect(lines).toHaveLength(COPY_REPORT_MAX_ENTRIES);
    expect(JSON.parse(lines[0]!)).toMatchObject({ source_key: 'k00000' });
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ source_key: 'k09999' });
  });

  it('leaves the last report alone in a --limit preview, and counts what the limit leaves', async () => {
    const runDir = await tempRunDir();
    const state: ExtractorState = { streams: {} };
    const listed = ['a', 'b', 'c', 'd'].map((name, index) => s3Object(`${name}.csv`, index, name));
    const first = await run(fakeS3([listed[0]!]).client, state, { runDir });
    const report = path.join(runDir, first.metrics!['copy_report'] as string);
    const durable = await readFile(report, 'utf8');

    const preview = await run(fakeS3(listed).client, state, { runDir, limit: 1 });

    expect([...preview.loader.copies.keys()]).toEqual(['b.csv']);
    expect(preview.metrics).toMatchObject({
      files_listed: 4,
      files_already_copied: 1,
      files_selected: 1,
      files_deferred: 2,
      files_processed: 1,
      files_skipped: 3,
    });
    expect(preview.metrics).not.toHaveProperty('copy_report');
    await expect(readFile(report, 'utf8')).resolves.toBe(durable);
  });

  it('removes an earlier report when a run fails, so a host never reads a stale one', async () => {
    const runDir = await tempRunDir();
    const first = await run(
      fakeS3([s3Object('a.csv', 0, 'alpha')]).client,
      { streams: {} },
      {
        runDir,
      }
    );
    const report = path.join(runDir, first.metrics!['copy_report'] as string);
    expect(existsSync(report)).toBe(true);

    const broken = fakeS3([s3Object('a.csv', 0, 'alpha')], { serve: () => Buffer.from('a') });
    const { error } = await runFailing(broken.client, { streams: {} }, { runDir });

    expect(error).toBeDefined();
    expect(existsSync(report)).toBe(false);
  });
});
