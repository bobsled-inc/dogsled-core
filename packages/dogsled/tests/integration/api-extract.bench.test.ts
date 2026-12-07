import { spawn as spawnChild } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { listValue } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runProjectPipeline, type PipelineResourceMetrics } from '../../src/pipeline/index.js';
import { createThrowawayCertificate } from '../helpers/throwaway-certificate.js';
import { queryPersistentDb } from './helpers/duckdb.js';
import { startPagedApi, type PagedApiPagination, type PagedApiStats } from './helpers/paged-api.js';

interface Scenario {
  pagination: PagedApiPagination;
  /** Rows the API holds. */
  rows: number;
  rowBytes: number;
  /** The `limit` that the Resource requests. */
  limit: number;
  /** Most rows the server returns in a page. */
  serverCap: number;
  latencyMs: number;
  jitterMs: number;
  /** The integration's `rate_limit` (requests per second and burst); unset uses the default. */
  rateLimit?: number;
  /** Whether every row should arrive; a known skip reports instead of failing. */
  complete: boolean;
}

const env = process.env;
/** `discard` replaces the loader with a process that drops its input. */
const discardLoad = env.API_EXTRACT_BENCHMARK_LOAD === 'discard';
const keepProjects = env.API_EXTRACT_BENCHMARK_KEEP === '1';
/** A folder for one V8 CPU profile per stage process. */
const profileDir = env.API_EXTRACT_BENCHMARK_PROFILE;
/** A `rate_limit` far above what the run reaches, so the client never waits for a token. */
const UNTHROTTLED = 100_000;
const scenario = (
  fields: Omit<Scenario, 'serverCap' | 'jitterMs' | 'complete'> & Partial<Scenario>
) => ({ serverCap: fields.limit, jitterMs: 0, complete: true, ...fields }) satisfies Scenario;

/** Preset suites. Each name runs as one test; `API_EXTRACT_BENCHMARK_SUITE` takes a list. */
const suites: Record<string, Record<string, Scenario>> = {
  quick: {
    'request-bound': scenario({
      pagination: 'offset',
      rows: 30_000,
      rowBytes: 256,
      limit: 100,
      latencyMs: 50,
      rateLimit: UNTHROTTLED,
    }),
    'loader-bound': scenario({
      pagination: 'cursor',
      rows: 200_000,
      rowBytes: 512,
      limit: 1_000,
      latencyMs: 0,
      rateLimit: UNTHROTTLED,
    }),
    'default-rate-limit': scenario({
      pagination: 'cursor',
      rows: 10_000,
      rowBytes: 256,
      limit: 100,
      latencyMs: 0,
    }),
  },
  full: {
    'request-bound-full': scenario({
      pagination: 'cursor',
      rows: 200_000,
      rowBytes: 256,
      limit: 100,
      latencyMs: 200,
      jitterMs: 50,
      rateLimit: UNTHROTTLED,
    }),
    'loader-bound-full': scenario({
      pagination: 'cursor',
      rows: 1_000_000,
      rowBytes: 512,
      limit: 1_000,
      latencyMs: 0,
      rateLimit: UNTHROTTLED,
    }),
  },
  pages: {
    'page-count': scenario({
      pagination: 'cursor',
      rows: 105_000,
      rowBytes: 128,
      limit: 10,
      latencyMs: 0,
      rateLimit: UNTHROTTLED,
    }),
  },
  capped: {
    'capped-offset': scenario({
      pagination: 'offset',
      rows: 5_000,
      rowBytes: 256,
      limit: 1_000,
      serverCap: 500,
      latencyMs: 0,
      rateLimit: UNTHROTTLED,
      // Offset paging that moves by the requested limit skips rows here; report, don't fail.
      complete: false,
    }),
  },
};

function number(name: string, fallback: number): number {
  const value = Number(env[`API_EXTRACT_BENCHMARK_${name}`] ?? fallback);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid API_EXTRACT_BENCHMARK_${name}`);
  }
  return value;
}

function customScenario(): Scenario {
  const pagination = env.API_EXTRACT_BENCHMARK_PAGINATION ?? 'cursor';
  if (pagination !== 'offset' && pagination !== 'cursor') {
    throw new Error('API_EXTRACT_BENCHMARK_PAGINATION must be offset or cursor');
  }
  const limit = number('LIMIT', 100);
  const rateLimit = env.API_EXTRACT_BENCHMARK_RATE_LIMIT;
  return {
    pagination,
    rows: number('ROWS', 30_000),
    rowBytes: number('ROW_BYTES', 256),
    limit,
    serverCap: number('SERVER_CAP', limit),
    latencyMs: number('LATENCY_MS', 50),
    jitterMs: number('JITTER_MS', 0),
    ...(rateLimit === undefined || rateLimit === 'default' ? {} : { rateLimit: Number(rateLimit) }),
    complete: pagination === 'cursor' || number('SERVER_CAP', limit) >= limit,
  };
}

function selectedScenarios(): Array<[string, Scenario]> {
  const names = (env.API_EXTRACT_BENCHMARK_SUITE ?? 'quick').split(',').map((name) => name.trim());
  return names.flatMap((name) => {
    if (name === 'custom') return [['custom', customScenario()] as [string, Scenario]];
    const suite = suites[name];
    if (!suite) throw new Error(`Unknown API_EXTRACT_BENCHMARK_SUITE entry "${name}"`);
    return Object.entries(suite);
  });
}

const write = (root: string, file: string, body: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), body);
};

/** A Project with one API Resource and a local Parquet destination. */
function writeProject(root: string, origin: string, s: Scenario): void {
  const rateLimit =
    s.rateLimit === undefined
      ? ''
      : `  rate_limit: { requests_per_second: ${s.rateLimit}, burst: ${s.rateLimit} }\n`;
  write(
    root,
    'integrations/acme.yml',
    `spec_version: '1'
type: integration
name: acme
description: Fictional paged API on loopback.
transport:
  type: http
  base_url: '${origin}'
  auth: { type: none }
${rateLimit}`
  );
  const pagination =
    s.pagination === 'offset'
      ? '{ type: offset }'
      : '{ type: cursor, cursor_path: $.next_cursor, cursor_param: cursor }';
  write(
    root,
    'resources/acme/items.yml',
    `spec_version: '1'
type: resource
name: items
integration: acme
description: Fictional items.
input: {}
api: { method: GET, endpoint: /items, query_params: { limit: '${s.limit}' } }
extract:
  record_path: $.data
  pagination: ${pagination}
output:
  id: { type: integer, path: $.id }
  name: { type: string, path: $.name }
  amount: { type: number, path: $.amount }
  active: { type: boolean, path: $.active }
  updated_at: { type: timestamp, path: $.updated_at }
  payload: { type: string, path: $.payload }
`
  );
  write(
    root,
    'dogsled.yml',
    `destinations:
  lake: { type: local, format: parquet }
pipelines:
  items:
    schedule: manual
    source: acme
    destination: lake
    resources: [items]
`
  );
}

interface ChildRecord {
  stage: 'extract' | 'load' | 'commit-state';
  startedAt: number;
  exitedAt?: number;
  cpuFile: string;
}

/** Reads the extractor's output and drops it, to time extraction without a loader. */
const DISCARD_LOADER = "process.stdin.resume().on('end', () => {})";

/**
 * Spawns the real stages, records when each starts and exits, and loads a module first that
 * writes the child's own CPU time when it exits. The stages run unchanged, except that
 * `discardLoad` replaces the loader with a process that reads and drops its input.
 */
function recordingSpawn(dir: string, children: ChildRecord[], discardLoad: boolean) {
  return (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
    const stage = args.includes('commit-state')
      ? 'commit-state'
      : args.includes('--integration')
        ? 'extract'
        : 'load';
    const cpuFile = path.join(dir, `cpu-${children.length}.json`);
    const hook = path.join(dir, `cpu-${children.length}.mjs`);
    fs.writeFileSync(
      hook,
      `import { writeFileSync } from 'node:fs';\n` +
        `process.on('exit', () => writeFileSync(${JSON.stringify(cpuFile)}, ` +
        `JSON.stringify(process.cpuUsage())));\n`
    );
    const stageArgs = discardLoad && stage === 'load' ? ['-e', DISCARD_LOADER] : args;
    const profile = profileDir
      ? [
          '--cpu-prof',
          '--cpu-prof-dir',
          profileDir,
          '--cpu-prof-name',
          `${stage}-${Date.now()}.cpuprofile`,
        ]
      : [];
    const measured = command === process.execPath;
    const child = spawnChild(
      command,
      measured ? [...profile, '--import', pathToFileURL(hook).href, ...stageArgs] : stageArgs,
      options
    );
    const record: ChildRecord = { stage, startedAt: performance.now(), cpuFile };
    children.push(record);
    child.once('exit', () => (record.exitedAt = performance.now()));
    return child;
  };
}

const round = (value: number, digits = 0) => Number(value.toFixed(digits));
const mb = (bytes: number) => bytes / 1_000_000;

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) => path.join(dir, f));
}

/** Sums loader METRIC lines and finds the PIPELINE_SUMMARY line in the run's log file. */
function readLog(logFile: string) {
  const loader: Record<string, number> = {};
  let summary: Record<string, unknown> | undefined;
  for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed['type'] === 'PIPELINE_SUMMARY') summary = parsed;
    if (parsed['level'] === 'metric' && typeof parsed['value'] === 'number') {
      const name = String(parsed['name']);
      loader[name] = (loader[name] ?? 0) + parsed['value'];
    }
  }
  return { loader, summary };
}

async function runOnce(
  name: string,
  s: Scenario,
  tls: { cert: string; key: string },
  caFile: string
) {
  // The apostrophe checks that no step of the run, the Parquet read included, splices a path
  // into SQL or YAML unquoted.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dogsled-api-bench-${name}-acme's-`));
  const api = await startPagedApi(
    {
      rows: s.rows,
      rowBytes: s.rowBytes,
      pagination: s.pagination,
      serverCap: s.serverCap,
      latencyMs: s.latencyMs,
      jitterMs: s.jitterMs,
    },
    tls
  );
  try {
    writeProject(root, api.origin, s);
    const outputDir = path.join(root, 'output');
    const logFile = path.join(root, 'pipeline.log');
    const children: ChildRecord[] = [];
    const startedAt = performance.now();
    const result = await runProjectPipeline(
      {
        projectRoot: root,
        pipelineName: 'items',
        outputDir,
        logFile,
        logFormat: 'json',
        state: { streams: {} },
        env: { NODE_EXTRA_CA_CERTS: caFile, DOGSLED_EXTRACTOR_ALLOW_PRIVATE_HOSTS: '1' },
      },
      { spawn: recordingSpawn(root, children, discardLoad) }
    );
    const endedAt = performance.now();
    expect(result.errors).toEqual([]);
    expect(result).toMatchObject({ status: 'success', exitCode: 0 });

    const parquet = filesUnder(outputDir).filter((file) => file.endsWith('.parquet'));
    const [loaded] =
      discardLoad || parquet.length === 0
        ? [{ n: 0, ids: 0 }]
        : await queryPersistentDb(
            ':memory:',
            'SELECT count(*)::BIGINT AS n, count(DISTINCT id)::BIGINT AS ids FROM read_parquet($1)',
            [listValue(parquet)]
          );
    const { loader, summary } = readLog(logFile);
    return report(name, s, {
      wallMs: endedAt - startedAt,
      startedAt,
      endedAt,
      stats: api.stats,
      rowsLoaded: Number(loaded!['n']),
      distinctIds: Number(loaded!['ids']),
      parquetBytes: parquet.reduce((sum, file) => sum + fs.statSync(file).size, 0),
      metrics: result.metrics.resources['items'],
      summary,
      loader,
      children,
    });
  } finally {
    await api.close();
    if (keepProjects) process.stdout.write(`Kept ${root}\n`);
    else fs.rmSync(root, { recursive: true, force: true });
  }
}

interface Measured {
  wallMs: number;
  startedAt: number;
  endedAt: number;
  stats: PagedApiStats;
  rowsLoaded: number;
  distinctIds: number;
  parquetBytes: number;
  metrics: PipelineResourceMetrics | undefined;
  summary: Record<string, unknown> | undefined;
  loader: Record<string, number>;
  children: ChildRecord[];
}

function report(name: string, s: Scenario, m: Measured) {
  const { stats } = m;
  const seconds = m.wallMs / 1000;
  const outsideHttpMs = m.wallMs - stats.busyMs;
  const overlappedMs = Math.max(stats.busyMs, outsideHttpMs);
  const listingMs = (stats.lastResponseAt ?? m.startedAt) - (stats.firstRequestAt ?? m.startedAt);
  const cpuMs: Record<string, number> = {};
  const spawnedAtMs: Record<string, number> = {};
  const lifetimeMs: Record<string, number> = {};
  for (const child of m.children) {
    spawnedAtMs[child.stage] = round(child.startedAt - m.startedAt);
    lifetimeMs[child.stage] = round((child.exitedAt ?? m.endedAt) - child.startedAt);
    if (!fs.existsSync(child.cpuFile)) continue;
    const usage = JSON.parse(fs.readFileSync(child.cpuFile, 'utf8')) as {
      user: number;
      system: number;
    };
    cpuMs[child.stage] = round((cpuMs[child.stage] ?? 0) + (usage.user + usage.system) / 1000);
  }
  // The client's time between one response and the next request: steady work per page, plus
  // stalls, such as a loader flush that stops the extractor through backpressure.
  const clientGaps = stats.arrivals.slice(1).map((arrival, index) => arrival - stats.ends[index]!);
  const sortedGaps = [...clientGaps].sort((a, b) => a - b);
  const medianGapMs = sortedGaps[Math.floor(sortedGaps.length / 2)] ?? 0;
  const steadyGapsMs = Math.min(medianGapMs * clientGaps.length, listingMs - stats.busyMs);
  const streams = (m.summary?.['streams'] ?? {}) as Record<string, Record<string, number>>;
  return {
    scenario: name,
    pagination: s.pagination,
    latencyMs: s.latencyMs,
    jitterMs: s.jitterMs,
    limit: s.limit,
    serverCap: s.serverCap,
    rowBytes: s.rowBytes,
    rateLimit: s.rateLimit ?? 'default',
    load: discardLoad ? 'discard' : 'parquet',
    rows: s.rows,
    pages: stats.requests,
    rowsServed: stats.rowsServed,
    rowsLoaded: m.rowsLoaded,
    distinctIds: m.distinctIds,
    // Without a loader there is no output to read, so count the rows the extractor emitted.
    complete: discardLoad ? m.metrics?.recordsExtracted === s.rows : m.distinctIds === s.rows,
    servedRanges: stats.servedRanges.length <= 8 ? stats.servedRanges : stats.servedRanges.length,
    mbServed: round(mb(stats.bytesServed), 1),
    parquetMb: round(mb(m.parquetBytes), 1),
    wallMs: round(m.wallMs),
    serverMs: round(stats.busyMs),
    serverSumMs: round(stats.serveMs),
    maxInFlight: stats.maxInFlight,
    outsideHttpMs: round(outsideHttpMs),
    outsideHttpShare: round(outsideHttpMs / m.wallMs, 2),
    startupMs: round((stats.firstRequestAt ?? m.endedAt) - m.startedAt),
    gapsMs: round(listingMs - stats.busyMs),
    medianGapMs: round(medianGapMs, 2),
    maxGapMs: round(sortedGaps.at(-1) ?? 0),
    stallMs: round(listingMs - stats.busyMs - steadyGapsMs),
    tailMs: round(m.endedAt - (stats.lastResponseAt ?? m.endedAt)),
    overlappedMs: round(overlappedMs),
    headroomMs: round(m.wallMs - overlappedMs),
    summary: {
      extract_ms: streams['items']?.['extract_ms'],
      output_wait_ms: streams['items']?.['output_wait_ms'] ?? 0,
      load_ms: streams['items']?.['load_ms'],
      api_calls: streams['items']?.['api_calls'],
    },
    metrics: m.metrics,
    loaderMs: { conversion: m.loader['conversion_ms'], publish: m.loader['publish_ms'] },
    cpuMs,
    spawnedAtMs,
    lifetimeMs,
    pagesPerSec: round(stats.requests / seconds, 1),
    rowsPerSec: round(stats.rowsServed / seconds),
    mbPerSec: round(mb(stats.bytesServed) / seconds, 2),
  };
}

type Report = ReturnType<typeof report>;
const samples = Math.max(1, Math.floor(number('SAMPLES', 1)));
const enabled = env.API_EXTRACT_BENCHMARK === '1';
const reports: Report[] = [];
let tls: { cert: string; key: string };
let caDir: string;

// Opt-in measurement, not a regression gate. The pipeline, extractor, and loader are real; only
// the API is a local double. Times vary by machine and load.
describe.skipIf(!enabled)('API extraction throughput benchmark', () => {
  beforeAll(() => {
    tls = createThrowawayCertificate();
    caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-api-bench-ca-'));
    fs.writeFileSync(path.join(caDir, 'ca.pem'), tls.cert);
    // The pipeline echoes every child log line to standard error; the log file keeps them.
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterAll(() => {
    vi.restoreAllMocks();
    if (caDir) fs.rmSync(caDir, { recursive: true, force: true });
    if (reports.length === 0) return;
    const rows = reports.map(
      (r) =>
        `| ${r.scenario} | ${r.pages} | ${r.rowsServed} | ${r.mbServed} | ${r.wallMs} | ` +
        `${r.serverMs} | ${r.outsideHttpMs} (${Math.round(r.outsideHttpShare * 100)}%) | ` +
        `${r.startupMs} / ${r.gapsMs - r.stallMs} / ${r.stallMs} / ${r.tailMs} | ` +
        `${r.overlappedMs} | ` +
        `${r.summary.extract_ms} | ${r.summary.output_wait_ms} | ${r.summary.load_ms} | ` +
        `${r.summary.api_calls} | ` +
        `${r.cpuMs['extract'] ?? '-'} / ${r.cpuMs['load'] ?? '-'} | ` +
        `${r.pagesPerSec} | ${r.rowsPerSec} | ${r.mbPerSec} |`
    );
    process.stdout.write(
      [
        '| Scenario | Pages | Rows | MB | Wall ms | Server ms | Outside HTTP ms | Startup / steady / stalls / tail ms | Overlapped ms | extract_ms | output_wait_ms | load_ms | api_calls | CPU extract / load ms | Pages/s | Rows/s | MB/s |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
        ...rows,
        '',
      ].join('\n')
    );
  });

  it.each(selectedScenarios())(
    '%s',
    async (name, s) => {
      const runs: Report[] = [];
      for (let sample = 0; sample < samples; sample++) {
        runs.push(await runOnce(name, s, tls, path.join(caDir, 'ca.pem')));
      }
      const sorted = [...runs].sort((a, b) => a.wallMs - b.wallMs);
      const median = { ...sorted[Math.floor(sorted.length / 2)]! };
      reports.push(median);
      process.stdout.write(
        `${JSON.stringify({ ...median, samples, wallSamplesMs: runs.map((r) => r.wallMs) })}\n`
      );
      for (const run of runs) {
        expect(run.metrics?.recordsExtracted).toBe(run.rowsServed);
        if (!discardLoad) expect(run.rowsLoaded).toBe(run.rowsServed);
        if (s.complete) expect(run.complete).toBe(true);
      }
    },
    3_600_000
  );
});
