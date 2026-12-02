import { spawn as spawnChild } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  runProjectPipeline,
  type PipelineExecutionState,
  type RunProjectPipelineOptions,
} from '../../../src/pipeline/index.js';
import { createThrowawayCertificate } from '../../helpers/throwaway-certificate.js';
import { queryPersistentDb } from '../../integration/helpers/duckdb.js';

type Stage = 'extract' | 'load' | 'commit-state';

const EMPTY: PipelineExecutionState = { streams: {} };
const FAILING_LOADER = "process.stdin.resume().on('end', () => process.exit(3))";

let server: Server;
let origin: string;
let caCertPath: string;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  const { cert, key } = createThrowawayCertificate();
  caCertPath = path.join(makeTempDir('dogsled-destinations-ca-'), 'ca.pem');
  fs.writeFileSync(caCertPath, cert);
  server = createServer({ cert, key }, (_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(
      '{"orders":[{"id":1,"updated_at":"2026-01-01T00:00:00Z"},' +
        '{"id":2,"updated_at":"2026-01-02T00:00:00Z"}]}'
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function write(root: string, file: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), body);
}

/** A project whose pipeline appends the rows of CSV files to two DuckDB databases. */
function makeProject(): string {
  const root = makeTempDir('dogsled-destinations-state-');
  write(root, 'data/orders/orders.csv', 'id,amount\n1,10\n2,20\n3,30\n4,40\n5,50\n');
  write(
    root,
    'integrations/files.yml',
    `spec_version: '1'
type: integration
name: files
source_type: local
connection: { base_directory: data }
auth: { type: none }
`
  );
  write(
    root,
    'resources/files/orders.yml',
    `spec_version: '1'
type: resource
name: orders
integration: files
source: { path: 'orders/*.csv', format: csv, options: { header: true } }
replication:
  method: incremental_append
  cursor: { field: etag }
output:
  id: { type: integer }
  amount: { type: integer }
`
  );
  write(
    root,
    'dogsled.yml',
    `destinations:
  wh: { type: duckdb, db_path: ./wh.duckdb }
  arch: { type: duckdb, db_path: ./arch.duckdb }
pipelines:
  shop:
    schedule: manual
    source: files
    destinations: [wh, arch]
    table_prefix: ''
    resources: [orders]
`
  );
  return root;
}

/** The same project, but its pipeline reads an API with a cursor. */
function makeApiProject(): string {
  const root = makeProject();
  write(
    root,
    'integrations/files.yml',
    `spec_version: '2'
type: source
name: files
transports:
  - { id: api, type: http, base_url: '${origin}/api', auth: { type: none } }
`
  );
  write(
    root,
    'resources/files/orders.yml',
    `spec_version: '1'
type: resource
name: orders
integration: files
description: Example orders.
input: {}
api: { method: GET, endpoint: /orders }
extract:
  record_path: $.orders
  incremental: { cursor_field: updated_at, cursor_param: since }
output:
  id: { type: integer, path: $.id }
  updated_at: { type: timestamp, path: $.updated_at }
`
  );
  return root;
}

/** The same project, but its pipeline writes files to two local destinations, which can stage. */
function makeStagedProject(): string {
  const root = makeProject();
  write(
    root,
    'dogsled.yml',
    `destinations:
  landing: { type: local, format: jsonl }
  archive: { type: local, format: csv }
pipelines:
  shop:
    schedule: manual
    source: files
    destinations: [landing, archive]
    resources: [orders]
`
  );
  return root;
}

function stageOf(args: readonly string[]): Stage {
  if (args.includes('commit-state')) return 'commit-state';
  return args.includes('--integration') ? 'extract' : 'load';
}

interface RunOptions extends Partial<RunProjectPipelineOptions> {
  /** The load, counted from 1, that a script which fails takes the place of. */
  failingLoad?: number;
  /** Called as each load starts. */
  onLoad?: () => void;
}

/** Run the real stages of the pipeline. */
function start(projectRoot: string, { failingLoad, onLoad, env, ...options }: RunOptions = {}) {
  const children: Array<{ stage: Stage; args: readonly string[] }> = [];
  const spawn = (command: string, args: readonly string[], spawned: SpawnOptions): ChildProcess => {
    const stage = stageOf(args);
    children.push({ stage, args });
    if (stage !== 'load') return spawnChild(command, args, spawned);
    onLoad?.();
    const load = children.filter((child) => child.stage === 'load').length;
    return load === failingLoad
      ? spawnChild(process.execPath, ['-e', FAILING_LOADER], spawned)
      : spawnChild(command, args, spawned);
  };
  const result = runProjectPipeline(
    {
      projectRoot,
      pipelineName: 'shop',
      ...options,
      env: {
        NODE_EXTRA_CA_CERTS: caCertPath,
        DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS: '1',
        ...env,
      },
    },
    { spawn }
  );
  return { result, children };
}

const stages = (children: Array<{ stage: Stage }>): Stage[] => children.map(({ stage }) => stage);

/**
 * The files in `data/orders` that the saved state marks as read. Version 2 of file state keeps a
 * token per file read, not a map of files: the first 8 bytes of SHA-256 of the key and version,
 * where a local file's version is its ETag, modified time and size.
 */
function filesOf(root: string, state: PipelineExecutionState | undefined): string[] {
  const stream = state?.streams['files/orders'];
  expect(stream).toMatchObject({ file_state: 2 });
  expect(stream).not.toHaveProperty('files');
  const tokens = new Set(stream?.seen?.match(/.{11}/g) ?? []);
  const folder = path.join(root, 'data/orders');
  return fs
    .readdirSync(folder)
    .filter((name) => {
      const info = fs.statSync(path.join(folder, name));
      const etag = `${info.size}-${Math.trunc(info.mtimeMs)}`;
      const version = `${etag}|${info.mtime.toISOString()}|${info.size}`;
      const token = createHash('sha256')
        .update(`orders/${name}\0${version}`)
        .digest()
        .subarray(0, 8)
        .toString('base64url');
      return tokens.has(token);
    })
    .sort();
}

async function rows(root: string, database: string): Promise<{ rows: number; ids: number }> {
  const [counts] = await queryPersistentDb(
    path.join(root, `${database}.duckdb`),
    'SELECT count(*)::INTEGER AS n, count(DISTINCT id)::INTEGER AS ids FROM orders'
  );
  return { rows: Number(counts!['n']), ids: Number(counts!['ids']) };
}

describe('the state of files that a pipeline with several destinations reads', () => {
  it('is saved after every destination loads, so the next run reads no file twice', async () => {
    const root = makeProject();
    const statePath = path.join(root, '.extractor', 'state.json');
    const savedWhenLoading: boolean[] = [];
    const first = start(root, { onLoad: () => savedWhenLoading.push(fs.existsSync(statePath)) });
    const firstResult = await first.result;
    expect(firstResult).toMatchObject({ status: 'success', exitCode: 0 });
    expect(firstResult.metrics.totalRecordsExtracted).toBe(5);
    expect(stages(first.children)).toEqual(['extract', 'load', 'load', 'commit-state']);
    expect(savedWhenLoading).toEqual([false, false]);
    expect(filesOf(root, JSON.parse(fs.readFileSync(statePath, 'utf8')))).toEqual(['orders.csv']);

    const { args } = first.children.at(-1)!;
    const stagedPath = args[args.indexOf('--staged-state') + 1]!;
    expect(args).toContain('--staged-state');
    expect(first.children[0]!.args).toContain(stagedPath);
    expect(fs.existsSync(path.dirname(stagedPath))).toBe(false);

    const second = await start(root).result;
    expect(second).toMatchObject({ status: 'success', exitCode: 0 });
    expect(second.metrics.totalRecordsExtracted).toBe(0);
    expect(filesOf(root, JSON.parse(fs.readFileSync(statePath, 'utf8')))).toEqual(['orders.csv']);
    for (const database of ['wh', 'arch']) {
      expect(await rows(root, database)).toEqual({ rows: 5, ids: 5 });
    }
  }, 240_000);

  it('stays when one destination fails, and the retry reads the file again', async () => {
    const root = makeProject();
    const failed = start(root, { state: EMPTY, failingLoad: 2 });
    const { status, exitCode, state } = await failed.result;
    expect({ status, exitCode, state }).toEqual({ status: 'failure', exitCode: 3, state: EMPTY });
    expect(stages(failed.children)).toEqual(['extract', 'load', 'load']);

    const retry = await start(root, { state: EMPTY }).result;
    expect(retry).toMatchObject({ status: 'success', exitCode: 0 });
    expect(retry.metrics.totalRecordsExtracted).toBe(5);
    expect(filesOf(root, retry.state)).toEqual(['orders.csv']);
    expect(await rows(root, 'arch')).toEqual({ rows: 5, ids: 5 });

    const next = await start(root, { state: retry.state! }).result;
    expect(next.metrics.totalRecordsExtracted).toBe(0);
    expect(filesOf(root, next.state)).toEqual(['orders.csv']);
  }, 240_000);
});

describe('the state of files that a staged pipeline with several destinations reads', () => {
  // A staged load keeps 8 GB of disk free, so this test needs that much.
  it('waits for publish, and is saved as version 2 then', async () => {
    const root = makeStagedProject();
    const { result, children } = start(root, {
      state: EMPTY,
      staged: {},
      outputDir: path.join(root, 'output'),
    });
    const run = await result;
    expect(run).toMatchObject({ status: 'success', exitCode: 0 });
    expect(run.state).toBeUndefined();
    expect(stages(children)).not.toContain('commit-state');

    const published = await run.staged!.publish().done;
    expect(published).toMatchObject({ status: 'published', errors: [] });
    const commit = children.at(-1)!;
    expect(commit.stage).toBe('commit-state');
    expect(commit.args).toContain('--staged-state');
    expect(filesOf(root, published.state)).toEqual(['orders.csv']);
  }, 240_000);
});

describe('the cursor of an API that a pipeline with several destinations reads', () => {
  it('is saved from the captured output, as before', async () => {
    const { result, children } = start(makeApiProject(), { state: EMPTY });
    const { status, state } = await result;
    expect(status).toBe('success');
    expect(stages(children)).toEqual(['extract', 'load', 'load', 'commit-state']);
    expect(children.at(-1)!.args).toContain('--capture-file');
    expect(state?.streams['files/orders']).toMatchObject({
      cursor_value: '2026-01-02T00:00:00Z',
    });
  }, 120_000);
});
