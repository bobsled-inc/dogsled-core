import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';

import { DEFAULT_STAGED_DISK_RESERVE_BYTES, formatBytes } from '@bobsled-inc/loader';
import { afterEach, describe, expect, it } from 'vitest';

import {
  runProjectPipeline,
  STAGING_DEADLINE,
  STAGING_DISK_FULL,
} from '../../../src/pipeline/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const LANDING = `  landing:
    type: s3
    bucket: example-bucket
    prefix: landing/
    format: parquet
`;
const ARCHIVE = `  archive:
    type: gcs
    bucket: example-archive
    prefix: archive/
    format: parquet
`;
const KENNEL = `  kennel:
    type: duckdb
    db_path: kennel.duckdb
`;
const WAREHOUSE = `  warehouse:
    type: bigquery
    project: example-project
    dataset: example_dataset
    credentials_access_token: \${{ env.WAREHOUSE_TOKEN }}
`;

function makeProject(destinations: string, names: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-staged-run-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'integrations'));
  fs.mkdirSync(path.join(root, 'resources'));
  fs.writeFileSync(
    path.join(root, 'integrations/custom.yml'),
    `spec_version: '1'
type: integration
name: custom
transport:
  type: http
  base_url: https://api.example.com
  auth:
    type: bearer
    token: \${{ env.HOST_SOURCE_TOKEN }}
`
  );
  fs.writeFileSync(
    path.join(root, 'resources/items.yml'),
    `spec_version: '1'
type: resource
name: items
integration: custom
description: Items
api:
  endpoint: /items
  method: GET
input: {}
output:
  id: { type: integer, path: $.id }
extract:
  record_path: $
  table:
    primary_key: [id]
`
  );
  const destination =
    names.length === 1 ? `destination: ${names[0]}` : `destinations: [${names.join(', ')}]`;
  fs.writeFileSync(
    path.join(root, 'dogsled.yml'),
    `destinations:
${destinations}
pipelines:
  items:
    schedule: manual
    source: custom
    ${destination}
    resources: [items]
`
  );
  return root;
}

/** Sets `setting` on the project's pipeline, or replaces its Resource list with it. */
function withPipeline(root: string, setting: string): void {
  const file = path.join(root, 'dogsled.yml');
  const yaml = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(
    file,
    yaml.replace(
      'resources: [items]',
      setting.startsWith('resources:') ? setting : `${setting}\n    resources: [items]`
    )
  );
}

interface Spawned {
  kind: 'extract' | 'commit' | 'run' | 'publish' | 'discard';
  args: string[];
  stdinLines: string[];
  env?: NodeJS.ProcessEnv;
}

/** A publish child: waits for its first lease, publishes one unit per lease line until STOP. */
function publishChild(
  spawned: Spawned,
  units: string[],
  gone: string[],
  unresolved = false
): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = new PassThrough();
  child.kill = () => true;
  const fenced = spawned.args.includes('--fence');
  const write = (event: Record<string, unknown>) => stdout.write(`${JSON.stringify(event)}\n`);
  let left = [...units];
  let done = 0;
  const end = (status: string) => {
    write({ type: 'END', status, done, failed: unresolved ? 1 : 0, left: left.length });
    stdout.end();
    (child.stderr as PassThrough).end();
    setImmediate(() => child.emit('close', status === 'complete' ? 0 : 1, null));
  };
  if (unresolved) {
    setImmediate(() => {
      const unit = left.shift();
      write({ type: 'START', unit, stream: 'items' });
      write({
        type: 'FAIL',
        unit,
        stream: 'items',
        outcome: 'unknown',
        jobId: 'dogsled-publish-example',
        error: 'BigQuery publish outcome is unknown for job dogsled-publish-example.',
      });
      end('failed');
    });
    return child;
  }
  const publishNext = () => {
    const unit = left.shift();
    if (!unit) return;
    write({ type: 'START', unit, stream: 'items' });
    write({
      type: 'DONE',
      unit,
      stream: 'items',
      target: `s3://example-bucket/${unit}`,
      bytes: 3,
      ...(gone.includes(unit) ? { alreadyPublished: true } : {}),
      ms: 1,
    });
    done += 1;
  };
  if (!fenced) {
    setImmediate(() => {
      while (left.length > 0) publishNext();
      end('complete');
    });
    return child;
  }
  let ended = false;
  createInterface({ input: stdin }).on('line', (line) => {
    spawned.stdinLines.push(line);
    if (ended) return;
    const event = JSON.parse(line) as { type: string };
    if (event.type === 'STOP') {
      ended = true;
      end(left.length === 0 ? 'complete' : 'stopped');
      return;
    }
    publishNext();
    if (left.length === 0) {
      ended = true;
      end('complete');
    }
  });
  stdin.on('end', () => {
    if (!ended) {
      ended = true;
      left = left.length === 0 ? left : left;
      end(left.length === 0 ? 'complete' : 'stopped');
    }
  });
  return child;
}

function simpleChild(
  exitCode: number,
  consumesInput: boolean,
  stderrLines: readonly string[] = []
): ChildProcess {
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
    setImmediate(() => child.emit('close', exitCode, null));
  };
  if (consumesInput) stdin.on('end', finish);
  else setImmediate(finish);
  return child;
}

/** A child that runs until it is killed, as a long extraction does. */
function hangingChild(onKill: () => void): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let closed = false;
  child.kill = () => {
    onKill();
    if (!closed) {
      closed = true;
      (child.stdout as PassThrough).end();
      (child.stderr as PassThrough).end();
      setImmediate(() => child.emit('close', 143, 'SIGTERM'));
    }
    return true;
  };
  return child;
}

const argValue = (args: readonly string[], name: string): string | undefined =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

function harness(
  options: {
    extractExitCode?: number;
    units?: string[];
    failLoadFor?: string;
    failDiscard?: boolean;
    /** What a failed load prints on stderr before it exits. */
    failLoadLines?: string[];
    /** The state the extractor holds back, by stream, at the path `--staged-state` names. */
    heldState?: Record<string, unknown>;
    /** The extractor runs until it is killed. */
    hangingExtract?: boolean;
    /** Units whose DONE line says the destination found no staging table. */
    gone?: string[];
    unresolved?: boolean;
  } = {}
) {
  const spawned: Spawned[] = [];
  const killed: string[] = [];
  const spawn = (
    _command: string,
    args: readonly string[],
    spawnOptions?: { env?: NodeJS.ProcessEnv }
  ) => {
    const kind: Spawned['kind'] = args.includes('commit-state')
      ? 'commit'
      : args.includes('--dest')
        ? args.includes('publish')
          ? 'publish'
          : args.includes('discard')
            ? 'discard'
            : 'run'
        : 'extract';
    const entry: Spawned = { kind, args: [...args], stdinLines: [], env: spawnOptions?.env };
    spawned.push(entry);
    if (kind === 'publish') {
      return publishChild(
        entry,
        options.units ?? ['file:a', 'file:b'],
        options.gone ?? [],
        options.unresolved
      );
    }
    if (kind === 'extract') {
      const held = argValue(args, '--staged-state');
      if (held && options.heldState) {
        fs.writeFileSync(held, JSON.stringify({ streams: options.heldState }), { mode: 0o600 });
      }
      return options.hangingExtract
        ? hangingChild(() => killed.push('extract'))
        : simpleChild(options.extractExitCode ?? 0, false);
    }
    if (kind === 'commit') {
      // The commit saves what the extractor held into the run's state folder, as the real one does.
      const held = argValue(args, '--staged-state');
      const backend = argValue(args, '--state-backend');
      if (held && backend && fs.existsSync(held)) {
        const file = path.join(backend, 'state.json');
        const saved = JSON.parse(fs.readFileSync(held, 'utf8')) as { streams: object };
        const current = JSON.parse(fs.readFileSync(file, 'utf8')) as { streams: object };
        fs.writeFileSync(
          file,
          JSON.stringify({ streams: { ...current.streams, ...saved.streams } })
        );
      }
      return simpleChild(0, false);
    }
    const failed =
      (kind === 'discard' && options.failDiscard) ||
      (kind === 'run' && options.failLoadFor !== undefined && args.includes(options.failLoadFor));
    return simpleChild(failed ? 1 : 0, kind === 'run', failed ? options.failLoadLines : undefined);
  };
  return { spawned, spawn, killed };
}

const run = (
  projectRoot: string,
  spawn: ReturnType<typeof harness>['spawn'],
  extra: Record<string, unknown> = {},
  seams: { freeDiskBytes?: (folder: string) => Promise<number>; diskCheckIntervalMs?: number } = {}
) =>
  runProjectPipeline(
    {
      projectRoot,
      pipelineName: 'items',
      quiet: true,
      env: { HOST_SOURCE_TOKEN: 'synthetic-token' },
      declaredEnvNames: ['HOST_SOURCE_TOKEN'],
      staged: { attempt: 'attempt-1', deadlineAt: '2026-12-01T22:00:00.000Z' },
      ...extra,
    },
    { spawn, ...seams }
  );

const flag = (args: readonly string[], name: string) => args[args.indexOf(name) + 1];

describe('staged runs through runProjectPipeline', () => {
  it('stages every loader and holds the extractor state, on both argv paths', async () => {
    const single = harness();
    const result = await run(makeProject(LANDING, ['landing']), single.spawn);
    expect(result.status).toBe('success');
    const extract = single.spawned.find((entry) => entry.kind === 'extract')!;
    const load = single.spawned.find((entry) => entry.kind === 'run')!;
    const root = path.dirname(flag(load.args, '--staged-dir')!);
    expect(flag(extract.args, '--staged-state')).toBe(path.join(root, 'extractor-state.json'));
    expect(extract.args).toContain('--advance-state');
    // A staged run discards what it staged when it fails, so every source's state waits for publish.
    expect(extract.args).toContain('--hold-all-state');
    expect(flag(load.args, '--staged-attempt')).toBe('attempt-1');
    expect(flag(load.args, '--staged-deadline')).toBe('2026-12-01T22:00:00.000Z');
    expect((fs.statSync(root).mode & 0o777).toString(8)).toBe('700');
    await result.staged!.discard();

    const fanOut = harness();
    const fanned = await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      fanOut.spawn
    );
    const loads = fanOut.spawned.filter((entry) => entry.kind === 'run');
    expect(loads).toHaveLength(2);
    const dirs = loads.map((entry) => flag(entry.args, '--staged-dir'));
    expect(new Set(dirs).size).toBe(2);
    expect(fanOut.spawned.find((entry) => entry.kind === 'extract')!.args).toContain(
      '--no-state-write'
    );
    expect(fanOut.spawned.find((entry) => entry.kind === 'extract')!.args).not.toContain(
      '--hold-all-state'
    );
    expect(fanned.staged?.destinations.map((destination) => destination.name).sort()).toEqual([
      'archive',
      'landing',
    ]);
    await fanned.staged!.discard();
  });

  it('publishes only under a lease, then saves the state the extractor held and returns it', async () => {
    const held = { 'custom/items': { last_run_at: '2026-12-01T00:00:00.000Z', record_count: 7 } };
    const { spawned, spawn } = harness({ heldState: held });
    const state = {
      streams: { 'custom/items': { last_run_at: '2026-11-30T00:00:00.000Z', record_count: 1 } },
    };
    const project = makeProject(LANDING, ['landing']);
    const result = await run(project, spawn, { state });
    expect(result.status).toBe('success');
    expect(result.state).toBeUndefined();
    expect(spawned.some((entry) => entry.kind === 'commit')).toBe(false);
    // Until publish, the run's own state is what it was given.
    const stateFolder = fs
      .readdirSync(project)
      .find((name) => name.startsWith('.dogsled-runtime-state-'))!;
    const stateFile = path.join(project, stateFolder, 'state.json');
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).streams['custom/items']).toMatchObject({
      record_count: 1,
    });

    const events: string[] = [];
    const control = result.staged!.publish({
      fenced: true,
      onEvent: (event) => events.push(`${event.type} ${event.unit}`),
    });
    const root = path.dirname(
      flag(spawned.find((entry) => entry.kind === 'run')!.args, '--staged-dir')!
    );
    expect(JSON.parse(fs.readFileSync(path.join(root, 'extractor-state.json'), 'utf8'))).toEqual({
      streams: held,
    });
    control.grant(30_000);
    control.grant(30_000);
    const published = await control.done;
    expect(published.status).toBe('published');
    expect(published.published.map((unit) => unit.unit)).toEqual(['file:a', 'file:b']);
    expect(events).toEqual(['START file:a', 'DONE file:a', 'START file:b', 'DONE file:b']);
    // The commit saved what the extractor held. A run that held nothing back would return the state
    // it was given, with record_count 1.
    expect(published.state?.streams['custom/items']).toMatchObject({ record_count: 7 });
    const publish = spawned.find((entry) => entry.kind === 'publish')!;
    expect(publish.args).toEqual(expect.arrayContaining(['--fence', 'stdin']));
    expect(JSON.parse(publish.stdinLines[0]!)).toMatchObject({ type: 'LEASE' });
    const kinds = spawned.map((entry) => entry.kind);
    expect(kinds.indexOf('commit')).toBeGreaterThan(kinds.indexOf('publish'));
    expect(spawned.find((entry) => entry.kind === 'commit')!.args).toEqual(
      expect.arrayContaining(['--staged-state', path.join(root, 'extractor-state.json')])
    );
    expect(fs.existsSync(root)).toBe(false);
  });

  it('starts nothing after stop, keeps what was published, and discards the rest', async () => {
    const { spawned, spawn } = harness({ units: ['file:a', 'file:b', 'file:c'] });
    const result = await run(makeProject(LANDING, ['landing']), spawn);
    const control = result.staged!.publish({ fenced: true });
    control.grant(30_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    control.stop('the server refused the attempt');
    const outcome = await control.done;
    expect(outcome.status).toBe('failed');
    expect(outcome.published.map((unit) => unit.unit)).toEqual(['file:a']);
    expect(outcome.errors.join(' ')).toMatch(/stopped before every file/);
    const publish = spawned.find((entry) => entry.kind === 'publish')!;
    expect(publish.stdinLines.map((line) => JSON.parse(line).type)).toEqual(['LEASE', 'STOP']);
    expect(spawned.some((entry) => entry.kind === 'discard')).toBe(true);
    expect(spawned.some((entry) => entry.kind === 'commit')).toBe(false);
  });

  it('retains the staging directory and job diagnostic when publish is unresolved', async () => {
    const unit = 'table:public.orders';
    const { spawned, spawn } = harness({ units: [unit], unresolved: true });
    const result = await run(makeProject(LANDING, ['landing']), spawn);
    const load = spawned.find((entry) => entry.kind === 'run')!;
    const root = path.dirname(flag(load.args, '--staged-dir')!);
    try {
      const outcome = await result.staged!.publish().done;
      expect(outcome).toMatchObject({
        status: 'failed',
        failed: [],
        unknown: [{ destination: 'default', unit }],
      });
      expect(outcome.errors).toContain(
        'BigQuery publish outcome is unknown for job dogsled-publish-example.'
      );
      expect(outcome.errors).toContain(`Staging retained in ${root} for recovery.`);
      expect(spawned.some((entry) => entry.kind === 'discard')).toBe(false);
      expect(fs.existsSync(root)).toBe(true);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  it('discards a run that failed before it returns, and hands back no handle', async () => {
    const { spawned, spawn } = harness({ extractExitCode: 1 });
    const result = await run(makeProject(LANDING, ['landing']), spawn);
    expect(result.status).toBe('failure');
    expect(result.staged).toBeUndefined();
    const discard = spawned.find((entry) => entry.kind === 'discard')!;
    const load = spawned.find((entry) => entry.kind === 'run')!;
    expect(flag(discard.args, '--staged-dir')).toBe(flag(load.args, '--staged-dir'));
    expect(fs.existsSync(path.dirname(flag(load.args, '--staged-dir')!))).toBe(false);
  });

  it.each([0, 1])(
    'keeps recovery files after a failed discard (extract exit %i)',
    async (extractExitCode) => {
      const { spawned, spawn } = harness({ extractExitCode, failDiscard: true });
      const result = await run(makeProject(LANDING, ['landing']), spawn);
      const load = spawned.find((entry) => entry.kind === 'run')!;
      const root = path.dirname(flag(load.args, '--staged-dir')!);
      try {
        const diagnostics = result.staged
          ? (await result.staged.discard()).errors
          : result.warnings;
        expect(diagnostics).toContain(`Staging retained in ${root} for recovery.`);
        expect(diagnostics).toContain(
          `Discarding staging for default failed. Use ${flag(load.args, '--staged-dir')} as --staged-dir to retry.`
        );
        expect(fs.existsSync(root)).toBe(true);
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );

  it('leaves every destination of a fan-out unpublished when one of them fails', async () => {
    const { spawned, spawn } = harness({ failLoadFor: 'example-archive' });
    const result = await run(makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']), spawn);
    expect(result.status).toBe('failure');
    expect(result.staged).toBeUndefined();
    expect(spawned.some((entry) => entry.kind === 'publish')).toBe(false);
    const loads = spawned.filter((entry) => entry.kind === 'run');
    const discards = spawned.filter((entry) => entry.kind === 'discard');
    expect(discards.map((entry) => flag(entry.args, '--staged-dir')).sort()).toEqual(
      loads.map((entry) => flag(entry.args, '--staged-dir')).sort()
    );
    expect(fs.existsSync(path.dirname(flag(loads[0]!.args, '--staged-dir')!))).toBe(false);
  });

  it('returns a staged load that stopped for disk in plain words, not an exit code', async () => {
    const message =
      "Stopped before publishing: this run's files need more disk than this machine has free. " +
      'Staged data remains unpublished. Direct writes may remain.';
    const { spawn } = harness({
      failLoadFor: 'example-bucket',
      failLoadLines: [
        JSON.stringify({
          level: 'error',
          event: message,
          error_code: 'staging_disk_full',
          ts: '2026-12-01T00:00:00.000Z',
        }),
      ],
    });
    const result = await run(makeProject(LANDING, ['landing']), spawn);
    expect(result.status).toBe('failure');
    expect(result.staged).toBeUndefined();
    expect(result.errors).toEqual([{ code: 'STAGING_DISK_FULL', message, stage: 'load' }]);
  });

  it('returns a staged load that stopped for time in plain words', async () => {
    const message =
      'Stopped before publishing: this run staged 3 rows in 1 tables, which needs about 11 min to ' +
      'publish, and the run must end by 2026-12-01T22:00:00.000Z. Staged data remains unpublished.';
    const { spawn } = harness({
      failLoadFor: 'example-bucket',
      failLoadLines: [
        JSON.stringify({
          level: 'error',
          event: message,
          error_code: 'staging_deadline',
          ts: '2026-12-01T00:00:00.000Z',
        }),
      ],
    });
    const result = await run(makeProject(LANDING, ['landing']), spawn);
    expect(result.status).toBe('failure');
    expect(result.errors).toEqual([{ code: 'STAGING_DEADLINE', message, stage: 'load' }]);
  });

  it('names a stop with codes in the style of the other errors, and exports them', () => {
    expect(STAGING_DISK_FULL).toBe('STAGING_DISK_FULL');
    expect(STAGING_DEADLINE).toBe('STAGING_DEADLINE');
  });

  it('returns the stop of one destination of a fan-out in plain words', async () => {
    const message =
      "Stopped before publishing: this run's rows need more disk than this machine has free.";
    const { spawned, spawn } = harness({
      failLoadFor: 'example-archive',
      failLoadLines: [
        JSON.stringify({ level: 'error', event: message, error_code: 'staging_disk_full' }),
      ],
    });
    const result = await run(makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']), spawn);
    expect(result.status).toBe('failure');
    expect(result.errors[0]).toEqual({ code: 'STAGING_DISK_FULL', message, stage: 'load' });
    expect(spawned.some((entry) => entry.kind === 'publish')).toBe(false);
  });

  it('stops a fan-out whose capture would leave too little disk, before it loads anything', async () => {
    const { spawned, spawn } = harness();
    const result = await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      spawn,
      {},
      { freeDiskBytes: async () => 1_000 }
    );
    expect(result.status).toBe('failure');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ code: 'STAGING_DISK_FULL', stage: 'extract' });
    expect(result.errors[0]!.message).toMatch(
      /rows this run extracted need more disk.*Staged data remains unpublished/
    );
    expect(spawned.some((entry) => entry.kind === 'run')).toBe(false);
    expect(result.staged).toBeUndefined();
  });

  it('stops a long extraction when its capture takes the disk that publish needs', async () => {
    let reads = 0;
    const { killed, spawned, spawn } = harness({ hangingExtract: true });
    const result = await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      spawn,
      {},
      // Room at the start, then none.
      { freeDiskBytes: async () => (++reads === 1 ? 100e9 : 1_000), diskCheckIntervalMs: 5 }
    );
    expect(result.status).toBe('failure');
    expect(killed).toContain('extract');
    expect(result.errors[0]).toMatchObject({ code: 'STAGING_DISK_FULL', stage: 'extract' });
    expect(spawned.some((entry) => entry.kind === 'run')).toBe(false);
  });

  it('does not watch the capture of a run that is not staged', async () => {
    let reads = 0;
    const { spawn } = harness();
    await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      spawn,
      { staged: undefined },
      { freeDiskBytes: async () => (++reads, 1_000) }
    );
    expect(reads).toBe(0);
  });

  it('passes a disk reserve to every loader, and publish and discard reuse it', async () => {
    const without = harness();
    const plain = await run(makeProject(LANDING, ['landing']), without.spawn);
    expect(
      without.spawned.find((entry) => entry.kind === 'run')!.args.includes('--staged-disk-reserve')
    ).toBe(false);
    await plain.staged!.discard();

    const given = harness();
    const result = await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      given.spawn,
      {
        staged: { attempt: 'attempt-1', diskReserveBytes: 4_000_000_000 },
      }
    );
    const loads = given.spawned.filter((entry) => entry.kind === 'run');
    expect(loads).toHaveLength(2);
    for (const load of loads) expect(flag(load.args, '--staged-disk-reserve')).toBe('4000000000B');
    await result.staged!.discard();
    const discards = given.spawned.filter((entry) => entry.kind === 'discard');
    expect(discards).toHaveLength(2);
    for (const discard of discards) {
      expect(flag(discard.args, '--staged-disk-reserve')).toBe('4000000000B');
    }
  });

  it('tells the extractor which disk to keep free, and how many destinations stage a capture', async () => {
    const single = harness();
    const result = await run(makeProject(LANDING, ['landing']), single.spawn);
    const extract = single.spawned.find((entry) => entry.kind === 'extract')!;
    const load = single.spawned.find((entry) => entry.kind === 'run')!;
    expect(flag(extract.args, '--staged-disk')).toBe(
      path.dirname(flag(load.args, '--staged-dir')!)
    );
    expect(flag(extract.args, '--staged-disk-reserve')).toBe(
      String(DEFAULT_STAGED_DISK_RESERVE_BYTES)
    );
    expect(extract.args).not.toContain('--staged-capture-destinations');
    await result.staged!.discard();

    const fanOut = harness();
    const fanned = await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      fanOut.spawn,
      { staged: { attempt: 'attempt-1', diskReserveBytes: 4_000_000_000 } }
    );
    const fanOutExtract = fanOut.spawned.find((entry) => entry.kind === 'extract')!;
    expect(flag(fanOutExtract.args, '--staged-disk-reserve')).toBe('4000000000');
    expect(flag(fanOutExtract.args, '--staged-capture-destinations')).toBe('2');
    await fanned.staged!.discard();

    const notStaged = harness();
    await run(makeProject(LANDING, ['landing']), notStaged.spawn, { staged: undefined });
    expect(notStaged.spawned.find((entry) => entry.kind === 'extract')!.args).not.toContain(
      '--staged-disk'
    );
  });

  it.each<[string, string, string[], string?]>([
    ['a destination', `${LANDING}    load_strategy: full_refresh\n`, ['landing']],
    [
      'one fan-out destination',
      `${LANDING}${ARCHIVE}    load_strategy: full_refresh\n`,
      ['landing', 'archive'],
    ],
    ['the pipeline', LANDING, ['landing'], 'load_strategy: full_refresh'],
    // Per-Resource load strategies need a database destination.
    [
      'a Resource',
      WAREHOUSE,
      ['warehouse'],
      'resources:\n      - resource: items\n        load_strategy: full_refresh',
    ],
  ])('gives the extractor no disk to stop for when %s replaces its tables', async (...test) => {
    const [, destinations, names, setting] = test;
    const project = makeProject(destinations, names);
    if (setting) withPipeline(project, setting);
    const { spawn, spawned } = harness();
    const result = await run(project, spawn, {
      env: { HOST_SOURCE_TOKEN: 'synthetic-token', WAREHOUSE_TOKEN: 'synthetic-warehouse-token' },
      declaredEnvNames: ['HOST_SOURCE_TOKEN', 'WAREHOUSE_TOKEN'],
    });
    expect(result.status).toBe('success');
    const extract = spawned.find((entry) => entry.kind === 'extract')!;
    expect(extract.args).not.toContain('--staged-disk');
    expect(extract.args).not.toContain('--staged-capture-destinations');
    await result.staged!.discard();
  });

  it('keeps the capture of a fan-out to the disk reserve it was given', async () => {
    const free = async () => 5_000_000_000;
    // 5 GB is under the default reserve of 8 GiB and over a reserve of 1 GB.
    const stopped = await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      harness().spawn,
      {},
      { freeDiskBytes: free }
    );
    expect(stopped.errors[0]).toMatchObject({ code: 'STAGING_DISK_FULL', stage: 'extract' });

    const allowed = harness();
    const result = await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      allowed.spawn,
      { staged: { attempt: 'attempt-1', diskReserveBytes: 1_000_000_000 } },
      { freeDiskBytes: free }
    );
    expect(result.status).toBe('success');
    expect(allowed.spawned.filter((entry) => entry.kind === 'run')).toHaveLength(2);
    await result.staged!.discard();
  });

  it('names the disk reserve it was given when the capture stops', async () => {
    const result = await run(
      makeProject(`${LANDING}${ARCHIVE}`, ['landing', 'archive']),
      harness().spawn,
      { staged: { attempt: 'attempt-1', diskReserveBytes: 20_000_000_000 } },
      { freeDiskBytes: async () => 5_000_000_000 }
    );
    expect(result.errors[0]!.message).toContain(`${formatBytes(20_000_000_000)} must stay free`);
  });

  it('refuses a disk reserve that is not a whole number of bytes, before it creates anything', async () => {
    const { spawned, spawn } = harness();
    const project = makeProject(LANDING, ['landing']);
    for (const diskReserveBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        run(project, spawn, {
          // With `state`, a run makes a state folder before it makes anything staged.
          state: { streams: {} },
          staged: { attempt: 'attempt-1', diskReserveBytes },
        })
      ).rejects.toThrow(/diskReserveBytes/);
    }
    expect(spawned).toHaveLength(0);
    expect(fs.readdirSync(project).some((name) => name.startsWith('.dogsled-runtime-state-'))).toBe(
      false
    );
  });

  it('refuses a deadline that is not a time, before it creates anything', async () => {
    const { spawned, spawn } = harness();
    const project = makeProject(LANDING, ['landing']);
    for (const deadlineAt of ['soon', new Date(Number.NaN)]) {
      await expect(
        run(project, spawn, {
          state: { streams: {} },
          staged: { attempt: 'attempt-1', deadlineAt },
        })
      ).rejects.toThrow(/deadlineAt/);
    }
    expect(spawned).toHaveLength(0);
    expect(fs.readdirSync(project).some((name) => name.startsWith('.dogsled-runtime-state-'))).toBe(
      false
    );
  });

  it('passes on that a table was already gone when publish found it', async () => {
    const { spawn } = harness({
      units: ['table:public.orders', 'table:public.items'],
      gone: ['table:public.orders'],
    });
    const result = await run(makeProject(LANDING, ['landing']), spawn);
    const events: Array<{ unit: string; alreadyPublished?: boolean }> = [];
    const control = result.staged!.publish({
      onEvent: (event) => {
        if (event.type === 'DONE') events.push(event);
      },
    });
    const published = await control.done;
    expect(published.published.map((unit) => [unit.unit, unit.alreadyPublished])).toEqual([
      ['table:public.orders', true],
      ['table:public.items', undefined],
    ]);
    expect(events.map((event) => event.alreadyPublished)).toEqual([true, undefined]);
  });

  it('refuses a destination staged mode does not support', async () => {
    const { spawn } = harness();
    const result = await run(makeProject(KENNEL, ['kennel']), spawn);
    expect(result.status).toBe('failure');
    expect(result.errors[0]?.message).toMatch(/Staged mode does not support duckdb/);
  });
});

const tokenEnv = (generation: number) => ({
  HOST_SOURCE_TOKEN: 'synthetic-token',
  WAREHOUSE_TOKEN: `warehouse-token-${generation}`,
});

/** Every key kept; only values that carried the first token changed, to the second. */
function expectRenewed(runEnv: NodeJS.ProcessEnv = {}, renewedEnv: NodeJS.ProcessEnv = {}) {
  expect(Object.keys(renewedEnv).sort()).toEqual(Object.keys(runEnv).sort());
  const changed = Object.keys(runEnv).filter((key) => runEnv[key] !== renewedEnv[key]);
  expect(changed.length).toBeGreaterThan(0);
  for (const key of changed) {
    expect(runEnv[key]).toContain('warehouse-token-1');
    expect(renewedEnv[key]).toBe(runEnv[key]!.replaceAll('warehouse-token-1', 'warehouse-token-2'));
  }
}

const byStagedDir = (spawned: Spawned[], kind: Spawned['kind']) =>
  new Map(
    spawned
      .filter((entry) => entry.kind === kind)
      .map((entry) => [flag(entry.args, '--staged-dir'), entry.env])
  );

describe('renewed credentials at publish', () => {
  const runWithTokens = (destinations: string, names: string[], spawn: Parameters<typeof run>[1]) =>
    run(makeProject(destinations, names), spawn, {
      env: tokenEnv(1),
      declaredEnvNames: ['HOST_SOURCE_TOKEN', 'WAREHOUSE_TOKEN'],
    });

  it('plans each loader env again from the renewed host env, on both argv paths', async () => {
    for (const [destinations, names] of [
      [WAREHOUSE, ['warehouse']],
      [`${WAREHOUSE}${LANDING}`, ['warehouse', 'landing']],
    ] as const) {
      const { spawned, spawn } = harness();
      const result = await runWithTokens(destinations, [...names], spawn);
      expect(result.status).toBe('success');
      const published = await result.staged!.publish({ env: tokenEnv(2) }).done;
      expect(published.status).toBe('published');
      const runEnvs = byStagedDir(spawned, 'run');
      const publishEnvs = byStagedDir(spawned, 'publish');
      expect([...publishEnvs.keys()].sort()).toEqual([...runEnvs.keys()].sort());
      const warehouseDir = [...runEnvs].find(([, env]) =>
        Object.values(env ?? {}).includes('warehouse-token-1')
      )?.[0];
      expect(warehouseDir).toBeDefined();
      expectRenewed(runEnvs.get(warehouseDir), publishEnvs.get(warehouseDir));
    }
  });

  it('keeps the run env without a renewed one, and discards with a renewed one', async () => {
    const first = harness();
    const kept = await runWithTokens(WAREHOUSE, ['warehouse'], first.spawn);
    await kept.staged!.publish().done;
    const runEnvs = byStagedDir(first.spawned, 'run');
    const [dir] = [...runEnvs.keys()];
    expect(byStagedDir(first.spawned, 'publish').get(dir)).toEqual(runEnvs.get(dir));

    const second = harness();
    const discarded = await runWithTokens(WAREHOUSE, ['warehouse'], second.spawn);
    expect((await discarded.staged!.discard({ env: tokenEnv(2) })).errors).toEqual([]);
    const secondRun = byStagedDir(second.spawned, 'run');
    const [secondDir] = [...secondRun.keys()];
    expectRenewed(secondRun.get(secondDir), byStagedDir(second.spawned, 'discard').get(secondDir));
  });

  it('discards with the run env when the renewed env cannot be planned', async () => {
    const { spawned, spawn } = harness();
    const result = await runWithTokens(WAREHOUSE, ['warehouse'], spawn);
    const published = await result.staged!.publish({ env: { HOST_SOURCE_TOKEN: 'only' } }).done;
    expect(published.status).toBe('failed');
    expect(published.errors.join(' ')).toMatch(/WAREHOUSE_TOKEN/u);
    expect(spawned.some((entry) => entry.kind === 'publish')).toBe(false);
    const runEnvs = byStagedDir(spawned, 'run');
    const [dir] = [...runEnvs.keys()];
    expect(byStagedDir(spawned, 'discard').get(dir)).toEqual(runEnvs.get(dir));
  });
});
