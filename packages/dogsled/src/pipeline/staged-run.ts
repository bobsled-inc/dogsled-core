import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';

import { readStagedManifest } from '@bobsled-inc/loader';

import { stagedLoadDir, type PipelineStagedOptions } from '../commands/pipeline-staged.js';
import { spawnCommand, waitForProcess, type RunCommandDependencies } from '../runtime/process.js';
import { resolveCliInvocation } from '../runtime/workspace.js';

import type { StagedLoadInvocation } from '../commands/pipeline-staged.js';
import type { PipelineExecutionState } from './contracts.js';

/** What waits in staging for one destination. */
export interface StagedDestinationSummary {
  name: string;
  type: string;
  files: number;
  fileBytes: number;
  tables: number;
  rows: number;
  tableBytes: number;
}

/** One file or table of a destination, as publish names it. */
export interface StagedUnitRef {
  destination: string;
  /** `file:<key>` or `table:<schema>.<table>`. */
  unit: string;
}

/** One file or table that publish made visible. */
export interface StagedPublishedUnit extends StagedUnitRef {
  stream: string;
  /** Where readers find it: the file's URI, or the table. */
  target: string;
  bytes: number;
  rows?: number;
  /**
   * The destination found no staging table and moved nothing. An earlier try may have published
   * the table, or something else may have dropped it, such as the sweep of a later staged load.
   */
  alreadyPublished?: boolean;
  ms: number;
}

export type StagedPublishEvent =
  | ({ type: 'START'; stream: string } & StagedUnitRef)
  | ({ type: 'DONE' } & StagedPublishedUnit)
  | ({
      type: 'FAIL';
      stream: string;
      error?: string;
      outcome?: 'unknown';
      jobId?: string;
      location?: string;
    } & StagedUnitRef);

export interface StagedPublishOptions {
  /**
   * Start a file or table only under a lease from `grant`. Without it, publish starts at once
   * and runs to the end, which suits a host that cannot lose the right to publish. An unfenced
   * publish has no way to stop gently: when one destination fails, the others finish what they
   * had queued, so more of a failed publish can be visible than in a fenced one, where `stop`
   * and a failed unit end new work in every destination.
   */
  fenced?: boolean;
  /** Each file or table as it starts, reaches its readers or fails. */
  onEvent?: (event: StagedPublishEvent) => void;
  /** Ends the publish processes at once. `stop` is the gentle way. */
  signal?: AbortSignal;
  /**
   * The host's environment with credentials renewed since the run. Core plans each destination's
   * loader environment from it the way it planned the run's. Without it, publish uses the run's
   * credentials, which may have expired.
   */
  env?: NodeJS.ProcessEnv;
}

export interface StagedDiscardOptions {
  /** As for publish: renewed credentials for dropping the staging tables. */
  env?: NodeJS.ProcessEnv;
}

export interface StagedPublishControl {
  /**
   * Let new files and tables start for `ttlMs` more, at most 60 s, for example after the host's
   * server confirmed the run is still current. A lease only moves forward.
   */
  grant(ttlMs: number): void;
  /** Start nothing new, for good. Files and tables already started finish. */
  stop(reason: string): void;
  /** Settles once every publish process ended and, after a full publish, the state was saved. */
  readonly done: Promise<StagedPublishResult>;
}

export interface StagedPublishResult {
  status: 'published' | 'failed';
  /** Every file and table that reached its readers, also when publish stopped early. */
  published: StagedPublishedUnit[];
  /** Files and tables that failed. */
  failed: StagedUnitRef[];
  /** Started, but their process ended before it said how: they may or may not be visible. */
  unknown: StagedUnitRef[];
  /** Why publish stopped, in plain words. */
  errors: string[];
  /** The run's state once the commit after publish saved it, for a run given `state`. */
  state?: PipelineExecutionState;
}

/**
 * A staged run that succeeded: nothing it wrote is visible yet. Call `publish` or `discard`
 * exactly once. The object holds the run's loader arguments and credentials in memory.
 */
export interface StagedPipelineRun {
  readonly attempt: string;
  readonly destinations: readonly StagedDestinationSummary[];
  publish(options?: StagedPublishOptions): StagedPublishControl;
  discard(options?: StagedDiscardOptions): Promise<{ errors: string[] }>;
}

export interface StagedRunParts {
  staged: PipelineStagedOptions;
  loads: readonly StagedLoadInvocation[];
  commit?: () => Promise<number>;
  metaUrl: string;
  cwd: string;
  processes: RunCommandDependencies;
  logFile?: string;
  redact: (value: string) => string;
  /** The run's state after the commit, when it was given state. */
  readState?: () => PipelineExecutionState | undefined;
  /** Removes the run's state folder. */
  cleanup: () => void;
  /** Each destination's loader environment planned again from a renewed host environment. */
  loadEnvs?: (env: NodeJS.ProcessEnv) => ReadonlyMap<string, NodeJS.ProcessEnv>;
}

const MAX_LEASE_MS = 60_000;

function onLines(stream: NodeJS.ReadableStream | null | undefined, onLine: (line: string) => void) {
  if (!stream) return;
  createInterface({ input: stream, crlfDelay: Infinity }).on('line', onLine);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Summaries of what waits, from each destination's manifest. */
export async function summarizeStagedLoads(
  staged: PipelineStagedOptions,
  loads: readonly StagedLoadInvocation[]
): Promise<StagedDestinationSummary[]> {
  return Promise.all(
    loads.map(async (load) => {
      const manifest = await readStagedManifest(stagedLoadDir(staged, load.key)).catch(
        () => undefined
      );
      return {
        name: load.key,
        type: load.dest,
        files: manifest?.files.length ?? 0,
        fileBytes: manifest?.files.reduce((sum, file) => sum + file.bytes, 0) ?? 0,
        tables: manifest?.tables.length ?? 0,
        rows: manifest?.tables.reduce((sum, table) => sum + table.rows, 0) ?? 0,
        tableBytes: manifest?.tables.reduce((sum, table) => sum + table.bytes, 0) ?? 0,
      };
    })
  );
}

export function createStagedPipelineRun(
  parts: StagedRunParts,
  destinations: readonly StagedDestinationSummary[]
): StagedPipelineRun {
  let settled = false;
  const claim = (): void => {
    if (settled) throw new Error('A staged run is published or discarded only once.');
    settled = true;
  };
  const log = parts.logFile ? fs.createWriteStream(parts.logFile, { flags: 'a' }) : undefined;
  const writeLog = (line: string): void => {
    log?.write(`${parts.redact(line)}\n`);
  };

  const start = (
    load: StagedLoadInvocation,
    command: 'publish' | 'discard',
    fenced: boolean,
    envs: ReadonlyMap<string, NodeJS.ProcessEnv> | undefined
  ) => {
    const args = [command, ...load.args.slice(1), ...(fenced ? ['--fence', 'stdin'] : [])];
    const child = spawnCommand(
      resolveCliInvocation('load', parts.metaUrl, args),
      {
        cwd: parts.cwd,
        stdio: [fenced ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: envs?.get(load.key) ?? load.env,
      },
      parts.processes
    );
    onLines(child.stderr, writeLog);
    // A child that exits early closes its stdin; a lease written then must not crash the host.
    child.stdin?.on('error', () => undefined);
    return { child, done: waitForProcess(child, `load ${command} (${load.key})`) };
  };

  /** The renewed loader environments, or none when the host gave no environment. */
  const plannedEnvs = (env: NodeJS.ProcessEnv | undefined) =>
    env && parts.loadEnvs ? parts.loadEnvs(env) : undefined;

  const recoveryLocation = (): string =>
    `Staging retained in ${parts.redact(parts.staged.root)} for recovery.`;

  const discardAll = async (envs?: ReadonlyMap<string, NodeJS.ProcessEnv>): Promise<string[]> => {
    const errors: string[] = [];
    for (const load of parts.loads) {
      const directory = parts.redact(stagedLoadDir(parts.staged, load.key));
      const failed = `Discarding staging for ${parts.redact(load.key)} failed. Use ${directory} as --staged-dir to retry.`;
      try {
        const { exitCode } = await start(load, 'discard', false, envs).done;
        if (exitCode !== 0) errors.push(failed);
      } catch (error) {
        errors.push(failed, parts.redact(message(error)));
      }
    }
    if (errors.length > 0) errors.push(recoveryLocation());
    return errors;
  };

  const finish = async (retainStaging: boolean): Promise<void> => {
    await new Promise<void>((resolve) => (log ? log.end(() => resolve()) : resolve()));
    if (!retainStaging) fs.rmSync(parts.staged.root, { recursive: true, force: true });
    parts.cleanup();
  };

  return {
    attempt: parts.staged.attempt,
    destinations,

    publish(options: StagedPublishOptions = {}): StagedPublishControl {
      claim();
      const fenced = options.fenced === true;
      const published: StagedPublishedUnit[] = [];
      const failed: StagedUnitRef[] = [];
      const inFlight = new Map<string, StagedUnitRef>();
      const errors: string[] = [];
      const children: ChildProcess[] = [];
      let leaseUntil = -Infinity;
      let stopped = false;
      let retainStaging = false;

      const send = (line: Record<string, unknown>): void => {
        for (const child of children) {
          if (child.stdin && !child.stdin.writableEnded) {
            child.stdin.write(`${JSON.stringify(line)}\n`);
          }
        }
      };
      const stop = (reason: string): void => {
        if (stopped || !fenced) return;
        stopped = true;
        send({ type: 'STOP', reason: reason.slice(0, 200) });
        for (const child of children) child.stdin?.end();
      };
      const grant = (ttlMs: number): void => {
        if (stopped || !fenced || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
        const now = performance.now();
        leaseUntil = Math.max(leaseUntil, now + Math.min(ttlMs, MAX_LEASE_MS));
        send({ type: 'LEASE', ttl_ms: Math.round(leaseUntil - now) });
      };
      const kill = (): void => {
        for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
      };

      const run = async (): Promise<StagedPublishResult> => {
        let envs: ReadonlyMap<string, NodeJS.ProcessEnv> | undefined;
        try {
          envs = plannedEnvs(options.env);
        } catch (error) {
          errors.push(parts.redact(message(error)), ...(await discardAll()));
          return { status: 'failed', published, failed, unknown: [], errors };
        }
        const results = await Promise.allSettled(
          parts.loads.map(async (load) => {
            const { child, done } = start(load, 'publish', fenced, envs);
            children.push(child);
            const ends: Array<{ status?: unknown }> = [];
            onLines(child.stdout, (line) => {
              let event: Record<string, unknown>;
              try {
                event = JSON.parse(line) as Record<string, unknown>;
              } catch {
                return;
              }
              const unit = typeof event['unit'] === 'string' ? event['unit'] : undefined;
              const key = `${load.key}\0${unit}`;
              const stream = String(event['stream'] ?? '');
              if (event['type'] === 'START' && unit) {
                inFlight.set(key, { destination: load.key, unit });
                options.onEvent?.({ type: 'START', destination: load.key, unit, stream });
              } else if (event['type'] === 'DONE' && unit) {
                inFlight.delete(key);
                const done: StagedPublishedUnit = {
                  destination: load.key,
                  unit,
                  stream,
                  target: String(event['target'] ?? ''),
                  bytes: Number(event['bytes'] ?? 0),
                  ...(typeof event['rows'] === 'number' ? { rows: event['rows'] } : {}),
                  ...(event['alreadyPublished'] === true ? { alreadyPublished: true } : {}),
                  ms: Number(event['ms'] ?? 0),
                };
                published.push(done);
                options.onEvent?.({ type: 'DONE', ...done });
              } else if (event['type'] === 'FAIL' && unit) {
                const error = typeof event['error'] === 'string' ? event['error'] : undefined;
                const unknownOutcome = event['outcome'] === 'unknown';
                if (unknownOutcome) {
                  inFlight.set(key, { destination: load.key, unit });
                  if (error) errors.push(parts.redact(error));
                } else {
                  inFlight.delete(key);
                  failed.push({ destination: load.key, unit });
                }
                options.onEvent?.({
                  type: 'FAIL',
                  destination: load.key,
                  unit,
                  stream,
                  ...(error ? { error } : {}),
                  ...(unknownOutcome ? { outcome: 'unknown' } : {}),
                  ...(typeof event['jobId'] === 'string' ? { jobId: event['jobId'] } : {}),
                  ...(typeof event['location'] === 'string' ? { location: event['location'] } : {}),
                });
                stop('another destination failed');
              } else if (event['type'] === 'END') {
                ends.push(event);
              }
            });
            if (fenced && leaseUntil > performance.now()) {
              child.stdin?.write(
                `${JSON.stringify({ type: 'LEASE', ttl_ms: Math.round(leaseUntil - performance.now()) })}\n`
              );
            }
            const result = await done;
            const complete = result.exitCode === 0 && ends.at(-1)?.status === 'complete';
            if (!complete) stop('another destination stopped');
            return complete;
          })
        );
        options.signal?.removeEventListener('abort', kill);
        const unknown = [...inFlight.values()];
        const complete = results.every((result) => result.status === 'fulfilled' && result.value);
        if (!complete) {
          for (const result of results) {
            if (result.status === 'rejected') errors.push(parts.redact(message(result.reason)));
          }
          errors.push(
            stopped
              ? 'Publish stopped before every file and table was published.'
              : 'Publish did not finish for every destination.'
          );
          if (unknown.length > 0) {
            retainStaging = true;
            errors.push(recoveryLocation());
          } else {
            const discardErrors = await discardAll(envs);
            retainStaging = discardErrors.length > 0;
            errors.push(...discardErrors);
          }
          return { status: 'failed', published, failed, unknown, errors };
        }
        const commitExitCode = parts.commit ? await parts.commit() : 0;
        if (commitExitCode !== 0) {
          retainStaging = true;
          errors.push('Publish finished, but the run state was not saved.', recoveryLocation());
          return { status: 'failed', published, failed, unknown, errors };
        }
        const state = parts.readState?.();
        return {
          status: 'published',
          published,
          failed,
          unknown,
          errors,
          ...(state ? { state } : {}),
        };
      };

      options.signal?.addEventListener('abort', kill, { once: true });
      const done = run()
        .catch((error: unknown): StagedPublishResult => {
          retainStaging = true;
          errors.push(parts.redact(message(error)), recoveryLocation());
          return { status: 'failed', published, failed, unknown: [...inFlight.values()], errors };
        })
        .finally(() => finish(retainStaging));
      if (options.signal?.aborted) kill();
      return { grant, stop, done };
    },

    async discard(options: StagedDiscardOptions = {}): Promise<{ errors: string[] }> {
      claim();
      let retainStaging = true;
      try {
        let envs: ReadonlyMap<string, NodeJS.ProcessEnv> | undefined;
        const errors: string[] = [];
        try {
          envs = plannedEnvs(options.env);
        } catch (error) {
          errors.push(parts.redact(message(error)));
        }
        const discardErrors = await discardAll(envs);
        retainStaging = discardErrors.length > 0;
        return { errors: [...errors, ...discardErrors] };
      } finally {
        await finish(retainStaging);
      }
    },
  };
}

/** Staged mode for one `runProjectPipeline` call. */
export interface RunProjectPipelineStagedOptions {
  /** The attempt ID recorded in the staging manifests. Default: random. */
  attempt?: string;
  /** Staging stops when its estimate exceeds the time left before this deadline. */
  deadlineAt?: Date | string;
  /**
   * Bytes of disk the run leaves free. Its staged files, its buffered warehouse rows and, with
   * several destinations, the capture of the extracted rows each stop before they would leave
   * less, and the run fails with `STAGING_DISK_FULL`. Before that, a file Resource that reads rows
   * or documents stops taking files: the run succeeds with what it staged and leaves the rest for
   * the next run. A run whose load replaces a table never stops early. Default: 8 GiB. Set it to
   * what fits the machine's disk. 0 turns the buffer and capture checks off; staged files still
   * stop when the next file would not fit at all.
   */
  diskReserveBytes?: number;
}

export interface StagedRunSetup {
  staged: PipelineStagedOptions;
  hooks: {
    onStagedLoad: (load: StagedLoadInvocation) => void;
    onStagedCommit: (commit: () => Promise<number>) => void;
  };
  /**
   * After the run: a run that succeeded becomes a handle that owns the staging folder and the
   * run's state folder; any other run discards its staging now.
   */
  settle(
    succeeded: boolean,
    context: Omit<StagedRunParts, 'staged' | 'loads' | 'commit'>
  ): Promise<{ run?: StagedPipelineRun; errors: string[] }>;
}

/**
 * Refuse a staged option that a run could not use, before the run creates anything: a state
 * folder, which `prepareInvocationState` makes when the caller passes `state`, or a staging folder.
 */
export function validateStagedOptions(options: RunProjectPipelineStagedOptions | undefined): void {
  const reserve = options?.diskReserveBytes;
  if (reserve !== undefined && !(Number.isSafeInteger(reserve) && reserve >= 0)) {
    throw new RangeError('staged.diskReserveBytes must be a whole number of bytes, 0 or more.');
  }
  if (options?.deadlineAt !== undefined && Number.isNaN(new Date(options.deadlineAt).getTime())) {
    throw new RangeError('staged.deadlineAt must be a date or an ISO 8601 time.');
  }
}

export function prepareStagedRun(
  options: RunProjectPipelineStagedOptions | undefined
): StagedRunSetup | undefined {
  if (options === undefined) return undefined;
  const reserve = options.diskReserveBytes;
  const deadline =
    options.deadlineAt === undefined ? undefined : new Date(options.deadlineAt).toISOString();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-staged-'));
  fs.chmodSync(root, 0o700);
  const staged: PipelineStagedOptions = {
    root,
    attempt: options.attempt ?? randomUUID(),
    ...(deadline ? { deadlineAt: deadline } : {}),
    ...(reserve === undefined ? {} : { diskReserveBytes: reserve }),
  };
  const loads: StagedLoadInvocation[] = [];
  let commit: (() => Promise<number>) | undefined;
  return {
    staged,
    hooks: {
      onStagedLoad: (load) => loads.push(load),
      onStagedCommit: (next) => {
        commit = next;
      },
    },
    async settle(succeeded, context) {
      const parts: StagedRunParts = { ...context, staged, loads, ...(commit ? { commit } : {}) };
      const run = createStagedPipelineRun(parts, await summarizeStagedLoads(staged, loads));
      if (succeeded) return { run, errors: [] };
      return run.discard();
    },
  };
}
