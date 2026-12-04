import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runProjectPipeline } from '../../../src/pipeline/index.js';
import { loadDogsledConfig, validateDogsledConfig } from '../../../src/runner/config/loader.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const S3_LANDING = `  landing:
    type: s3
    bucket: example-bucket
    prefix: landing/
    format: parquet
`;

const DUCKDB_WAREHOUSE = `  warehouse:
    type: duckdb
    db_path: out.duckdb
`;

const GCS_ARCHIVE = `  archive:
    type: gcs
    bucket: example-archive
    prefix: archive/
    format: parquet
`;

const MANAGED_WAREHOUSE = `  warehouse:
    type: dogsled_managed
    dogsled_connection_ref: warehouse-prod
`;

function makeProject(
  destinations: string,
  destinationNames: string[],
  limits = '',
  pipelineExtras = ''
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-copy-dest-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'integrations'));
  fs.mkdirSync(path.join(root, 'resources'));
  fs.writeFileSync(
    path.join(root, 'integrations/files.yml'),
    `spec_version: '1'
type: integration
name: files
source_type: local
connection:
  base_directory: data
auth:
  type: none
`
  );
  fs.writeFileSync(
    path.join(root, 'resources/drops.yml'),
    `spec_version: '1'
type: resource
name: drops
integration: files
source:
  kind: copy
  path: incoming/**/*
replication:
  method: incremental_append
  cursor: { field: last_modified }
${limits}`
  );
  const destination =
    destinationNames.length === 1
      ? `destination: ${destinationNames[0]}`
      : `destinations: [${destinationNames.join(', ')}]`;
  fs.writeFileSync(
    path.join(root, 'dogsled.yml'),
    `destinations:
${destinations}
pipelines:
  drops:
    schedule: manual
    source: files
    ${destination}
    resources: [drops]
${pipelineExtras}`
  );
  return root;
}

function fakeChild(consumesInput: boolean, stderrLines: string[] = []): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdin = new PassThrough();
  child.stdin = stdin;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  stdin.resume();
  const finish = () => {
    for (const line of stderrLines) (child.stderr as PassThrough).write(`${line}\n`);
    (child.stdout as PassThrough).end();
    (child.stderr as PassThrough).end();
    setImmediate(() => child.emit('close', 0, null));
  };
  if (consumesInput) stdin.on('end', finish);
  else setImmediate(finish);
  return child;
}

async function run(projectRoot: string) {
  const spawned: string[][] = [];
  const result = await runProjectPipeline(
    { projectRoot, pipelineName: 'drops', quiet: true },
    {
      spawn: (_command, args) => {
        spawned.push([...args]);
        return fakeChild(!args.includes('--integration'));
      },
    }
  );
  return { result, spawned };
}

const REFUSAL =
  'Resource "drops" copies files, so it needs one destination, not a list of destinations (landing, archive).';

describe('a copy Resource in a pipeline', () => {
  it('runs with one destination and hands the loader its destination arguments', async () => {
    const { result, spawned } = await run(makeProject(S3_LANDING, ['landing']));

    expect(result).toMatchObject({ exitCode: 0 });
    const loader = spawned.find((args) => !args.includes('--integration'))!;
    expect(loader).toEqual(
      expect.arrayContaining([
        '--dest',
        's3',
        '--s3-bucket',
        'example-bucket',
        '--s3-prefix',
        'landing/',
      ])
    );
  });

  it('is refused with several destinations, before any process starts', async () => {
    const projectRoot = makeProject(`${S3_LANDING}${GCS_ARCHIVE}`, ['landing', 'archive']);
    const spawned: string[][] = [];

    await expect(
      runProjectPipeline(
        { projectRoot, pipelineName: 'drops', quiet: true },
        {
          spawn: (_command, args) => {
            spawned.push([...args]);
            return fakeChild(true);
          },
        }
      )
    ).rejects.toThrow(REFUSAL);
    expect(spawned).toEqual([]);
  });

  it('is refused when its largest file cannot go to S3 in one write, before any process starts', async () => {
    const projectRoot = makeProject(
      S3_LANDING,
      ['landing'],
      'limits: { max_file_size_bytes: 6000000000 }\n'
    );
    const spawned: string[][] = [];

    await expect(
      runProjectPipeline(
        { projectRoot, pipelineName: 'drops', quiet: true },
        {
          spawn: (_command, args) => {
            spawned.push([...args]);
            return fakeChild(true);
          },
        }
      )
    ).rejects.toThrow(/allows files of up to 6000000000 bytes, but S3 takes at most 5368709120/);
    expect(spawned).toEqual([]);
  });

  it('is refused with a table destination, before any process starts', async () => {
    const projectRoot = makeProject(DUCKDB_WAREHOUSE, ['warehouse']);
    const spawned: string[][] = [];

    await expect(
      runProjectPipeline(
        { projectRoot, pipelineName: 'drops', quiet: true },
        {
          spawn: (_command, args) => {
            spawned.push([...args]);
            return fakeChild(true);
          },
        }
      )
    ).rejects.toThrow(
      'Resource "drops" copies files, so its destination must be local, s3, gcs or dogsled_managed, but "warehouse" is duckdb.'
    );
    expect(spawned).toEqual([]);
  });
});

describe('the copy report of a pipeline run', () => {
  const REPORT = '.extractor/copy-reports/files/drops.ndjson';
  const entry = (key: string, status: string, reason: string | null = null) => ({
    source_key: `incoming/${key}`,
    relative_key: key,
    size: 5,
    source_version: `etag:${key}`,
    check: status === 'copied' ? 'size' : null,
    source_checksum: null,
    destination_checksum: null,
    status,
    reason,
  });
  const entries = [
    entry('2026/a.pdf', 'copied'),
    entry('b.pdf', 'skipped_changed_at_source', 'S3 has another version of the object (HTTP 412)'),
    entry('c.pdf', 'copied'),
  ];
  const metric = JSON.stringify({
    _v: 1,
    type: 'METRIC',
    stream: 'drops',
    metrics: { files_processed: 2, copy_report: REPORT, records_emitted: 0 },
    time: '2026-12-01T16:00:00.000Z',
  });
  const wrote = (key: string, checksum: string | null) =>
    JSON.stringify({
      stream: 'drops',
      relative_key: key,
      destination_checksum: checksum,
      level: 'info',
      event: `drops: wrote s3://example-bucket/landing/drops/${key}`,
      ts: '2026-12-01T16:00:00.000Z',
    });

  it('fills in what the destination stored for each copied file and returns the report path', async () => {
    const projectRoot = makeProject(S3_LANDING, ['landing']);

    const result = await runProjectPipeline(
      { projectRoot, pipelineName: 'drops', quiet: true },
      {
        spawn: (_command, args) => {
          if (!args.includes('--integration')) {
            return fakeChild(true, [wrote('2026/a.pdf', 'sha256:AAAA'), wrote('c.pdf', null)]);
          }
          // The extractor writes its report, then names it in METRIC.
          fs.mkdirSync(path.dirname(path.join(projectRoot, REPORT)), { recursive: true });
          fs.writeFileSync(
            path.join(projectRoot, REPORT),
            entries.map((line) => `${JSON.stringify(line)}\n`).join('')
          );
          return fakeChild(false, [metric]);
        },
      }
    );

    expect(result).toMatchObject({ exitCode: 0, status: 'success' });
    expect(result.metrics.resources['drops']?.copyReport).toBe(REPORT);
    const lines = fs
      .readFileSync(path.join(projectRoot, REPORT), 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    expect(lines).toEqual([
      JSON.stringify({ ...entries[0], destination_checksum: 'sha256:AAAA' }),
      JSON.stringify(entries[1]),
      JSON.stringify(entries[2]),
    ]);
  });

  it('warns and keeps the run successful when it cannot fill in the report', async () => {
    const projectRoot = makeProject(S3_LANDING, ['landing']);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await runProjectPipeline(
        { projectRoot, pipelineName: 'drops', quiet: true },
        {
          spawn: (_command, args) => {
            if (!args.includes('--integration')) {
              return fakeChild(true, [wrote('2026/a.pdf', 'sha256:AAAA')]);
            }
            // A report that is not JSON Lines cannot be read back.
            fs.mkdirSync(path.dirname(path.join(projectRoot, REPORT)), { recursive: true });
            fs.writeFileSync(path.join(projectRoot, REPORT), 'not json\n');
            return fakeChild(false, [metric]);
          },
        }
      );

      expect(result).toMatchObject({ exitCode: 0, status: 'success', errors: [] });
      expect(fs.readFileSync(path.join(projectRoot, REPORT), 'utf8')).toBe('not json\n');
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(written).toContain('Could not add the destination checksums to the copy report');
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('validating a copy Resource with a managed destination', () => {
  // Dogsled Cloud validates a project before it turns a dogsled_managed destination into a
  // concrete one, so validation has to let a copy through there.
  const validate = async (projectRoot: string) =>
    validateDogsledConfig(loadDogsledConfig(path.join(projectRoot, 'dogsled.yml')), projectRoot);

  it('accepts a dogsled_managed destination on a managed runner', async () => {
    const projectRoot = makeProject(MANAGED_WAREHOUSE, ['warehouse'], '', '    runner: managed\n');

    const result = await validate(projectRoot);

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('still refuses a concrete destination that cannot write a file', async () => {
    const projectRoot = makeProject(DUCKDB_WAREHOUSE, ['warehouse'], '', '    runner: managed\n');

    const result = await validate(projectRoot);

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        message:
          'Resource "drops" copies files, so its destination must be local, s3, gcs or dogsled_managed, but "warehouse" is duckdb.',
      })
    );
  });
});
