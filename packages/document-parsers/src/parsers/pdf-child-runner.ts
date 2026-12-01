import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Duplex } from 'node:stream';
import { deserialize } from 'node:v8';

import { frameLength, maxResponseBytes, PDF_CHILD_FLAG } from './pdf-child-protocol.js';
import type { ChildRequestHeader } from './pdf-child-protocol.js';
import { MB, MIN_HEAP_MB, timeLimitMs } from './pdf-limits.js';
import type { PdfParserLimits } from './pdf-limits.js';
import { PDF_SANDBOX_PROGRAM } from './pdf-sandbox-source.js';
import { validatePdfWorkerMessage } from './pdf-worker-message.js';
import type { PdfRunOutcome } from './pdf-worker-message.js';

/**
 * The default way to parse a PDF on Linux and macOS: one child process per
 * file, started from `process.execPath` through `/bin/sh`, which sets a
 * kernel CPU-time limit and then replaces itself with Node. Node runs with
 * its permission model on and no grant, SQLite disabled, a heap limit and an
 * empty environment. The program arrives on stdin, so no file is needed next
 * to a bundle. The request and the result are length-prefixed frames on a
 * plain pipe; Node's IPC channel is not used, so nothing the child writes is
 * parsed before the parent checks its size. The parent measures the child's
 * resident memory by pid and kills it at any limit. The CPU-time limit also
 * stops a child whose parent died without killing it.
 */

const MEMORY_CHECK_INTERVAL_MS = 100;
const PROBE_TIMEOUT_MS = 15_000;
/** How long a failed probe is trusted before the next parse probes again. */
const FAILED_PROBE_TTL_MS = 60_000;
/** Seconds of CPU time the child gets beyond its wall-clock limit. */
const CPU_MARGIN_SECONDS = 5;
/** Resident memory of Node itself, which a child file cannot use. */
const CHILD_BASELINE_BYTES = 100 * MB;
const SHELL = '/bin/sh';
const PS = '/bin/ps';
const PROBE_PROGRAM = `
const pipe = new (process.getBuiltinModule('net').Socket)({ fd: 3, readable: true, writable: true });
pipe.write('ready');
setInterval(() => {}, 1000);
`;
/** `$1` is the CPU limit in seconds; the rest is the command, never part of the script text. */
const LIMIT_SCRIPT = 'ulimit -t "$1" || exit 97; shift; exec "$@"';

export interface PdfChildSupport {
  /** Whether a locked-down child process can be started and measured in this process. */
  readonly available: boolean;
  /** Whether the permission model of this Node version also blocks network access. */
  readonly networkIsolated: boolean;
}

let support:
  { readonly result: Promise<PdfChildSupport>; readonly at: number; failed: boolean } | undefined;
const liveChildren = new Set<ChildProcess>();
let exitHookInstalled = false;

/** How a locked-down child is started: the same command for the probe, the parser and tests. */
export function pdfChildCommand(
  heapMb: number,
  cpuSeconds: number
): { readonly command: string; readonly args: readonly string[] } {
  return {
    command: SHELL,
    args: [
      '-c',
      LIMIT_SCRIPT,
      'sh',
      String(cpuSeconds),
      process.execPath,
      '--permission',
      '--no-experimental-sqlite',
      `--max-old-space-size=${heapMb}`,
      '--input-type=module',
      '-',
      PDF_CHILD_FLAG,
    ],
  };
}

function startChild(heapMb: number, cpuSeconds: number, command?: string): ChildProcess {
  const child = pdfChildCommand(heapMb, cpuSeconds);
  return spawn(command ?? child.command, [...child.args], {
    stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
    env: {},
    windowsHide: true,
  });
}

/** Resident memory of a process by pid, from the operating system, or undefined. */
export async function residentBytes(pid: number): Promise<number | undefined> {
  if (process.platform === 'linux') {
    const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
    const kb = /^VmRSS:\s+(\d+) kB/m.exec(status)?.[1];
    return kb ? Number(kb) * 1024 : undefined;
  }
  return new Promise((resolve) => {
    execFile(
      PS,
      ['-o', 'rss=', '-p', String(pid)],
      { timeout: 2_000, env: {} },
      (error, stdout) => {
        const kb = Number.parseInt(stdout.trim(), 10);
        resolve(error || !Number.isFinite(kb) ? undefined : kb * 1024);
      }
    );
  });
}

/**
 * Decided per process: a locked-down child is available when this platform
 * has `/bin/sh` and a way to read a process's memory, this Node has the
 * permission model, the host process may start child processes, and a probe
 * child starts, answers and can be measured. A success is kept; a failure is
 * kept for a minute and then probed again. A file can never change this.
 */
export function pdfChildSupport(): Promise<PdfChildSupport> {
  const now = Date.now();
  if (!support || (support.at < now - FAILED_PROBE_TTL_MS && support.failed)) {
    const result = probeChildSupport();
    const entry = { result, at: now, failed: false };
    void result.then((value) => {
      entry.failed = !value.available;
    });
    support = entry;
  }
  return support.result;
}

/** Probes whether a child can start from `command`; exported so tests can use one that cannot. */
export async function probeChildSupport(command?: string): Promise<PdfChildSupport> {
  const networkIsolated = process.allowedNodeEnvironmentFlags.has('--allow-net');
  const unavailable = { available: false, networkIsolated };
  const hostPermission = (process as { permission?: { has(scope: string): boolean } }).permission;
  if (
    process.platform === 'win32' ||
    !process.execPath ||
    !existsSync(SHELL) ||
    (process.platform !== 'linux' && !existsSync(PS)) ||
    !process.allowedNodeEnvironmentFlags.has('--permission') ||
    (hostPermission && !hostPermission.has('child'))
  ) {
    return unavailable;
  }
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = startChild(MIN_HEAP_MB, PROBE_TIMEOUT_MS / 1000, command);
    } catch {
      resolve(unavailable);
      return;
    }
    let settled = false;
    const done = (available: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve({ available, networkIsolated });
    };
    const timer = setTimeout(() => done(false), PROBE_TIMEOUT_MS);
    const pipe = child.stdio[3] as Duplex | undefined;
    let answer = '';
    pipe?.on('data', (chunk: Buffer) => {
      answer += chunk.toString('utf8');
      if (answer === 'ready' && child.pid !== undefined) {
        void residentBytes(child.pid).then((bytes) => done(bytes !== undefined));
      }
    });
    pipe?.on('error', () => done(false));
    child.once('error', () => done(false));
    child.once('exit', () => done(false));
    child.stdin?.on('error', () => done(false));
    child.stdin?.end(PROBE_PROGRAM);
  });
}

/** Largest file a child can hold within `limits`: Node itself, plus the file about 2.5 times. */
export function maxChildInputBytes(limits: PdfParserLimits): number {
  return Math.max(0, (limits.maxMemoryMb * MB - CHILD_BASELINE_BYTES) / 2.5);
}

function killLiveChildren(): void {
  for (const child of liveChildren) child.kill('SIGKILL');
}

/**
 * Runs one document in a new locked-down child process and settles exactly
 * once. The time limit, a memory breach, an oversized or invalid response, or
 * an early exit kill the child with SIGKILL.
 */
export function runPdfChild(
  input: Uint8Array,
  limits: PdfParserLimits,
  program: string = PDF_SANDBOX_PROGRAM
): Promise<PdfRunOutcome> {
  return new Promise((resolve) => {
    const heapMb = Math.max(MIN_HEAP_MB, limits.maxHeapMb);
    const memoryLimitBytes = limits.maxMemoryMb * MB;
    const timeoutMs = timeLimitMs(limits, input.byteLength);
    const cpuSeconds = Math.ceil(timeoutMs / 1000) + CPU_MARGIN_SECONDS;
    const responseCap = maxResponseBytes(limits.maxExtractedTextChars);
    let child: ChildProcess;
    try {
      child = startChild(heapMb, cpuSeconds);
    } catch {
      resolve({ status: 'failed', message: 'Could not start the PDF parser process' });
      return;
    }
    if (!exitHookInstalled) {
      exitHookInstalled = true;
      process.once('exit', killLiveChildren);
    }
    liveChildren.add(child);
    let settled = false;
    let killedByParent = false;
    let measuring = false;
    const memoryLimit: PdfRunOutcome = {
      status: 'limit',
      message: `PDF parsing exceeded the ${limits.maxMemoryMb} MB memory limit`,
    };
    const timeLimit: PdfRunOutcome = {
      status: 'limit',
      message: `PDF parsing exceeded the ${timeoutMs} ms time limit`,
    };
    const finish = (outcome: PdfRunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(memoryCheck);
      liveChildren.delete(child);
      killedByParent = true;
      child.kill('SIGKILL');
      resolve(outcome);
    };
    const timer = setTimeout(() => finish(timeLimit), timeoutMs);
    const memoryCheck = setInterval(() => {
      if (measuring || child.pid === undefined) return;
      measuring = true;
      void residentBytes(child.pid).then((bytes) => {
        measuring = false;
        if (bytes !== undefined && bytes > memoryLimitBytes) finish(memoryLimit);
      });
    }, MEMORY_CHECK_INTERVAL_MS);

    const pipe = child.stdio[3] as Duplex | undefined;
    if (!pipe) {
      finish({ status: 'failed', message: 'Could not start the PDF parser process' });
      return;
    }
    let expected = -1;
    let received = 0;
    const chunks: Buffer[] = [];
    pipe.on('data', (chunk: Buffer) => {
      if (settled) return;
      chunks.push(chunk);
      received += chunk.byteLength;
      if (expected < 0) {
        if (received < 4) return;
        expected = Buffer.concat(chunks).readUInt32BE(0);
        if (expected > responseCap) {
          finish({ status: 'failed', message: 'The PDF parser process sent an invalid result' });
          return;
        }
      }
      if (received > 4 + expected) {
        finish({ status: 'failed', message: 'The PDF parser process sent an invalid result' });
        return;
      }
      if (received < 4 + expected) return;
      let message: unknown;
      try {
        message = deserialize(Buffer.concat(chunks).subarray(4));
      } catch {
        message = undefined;
      }
      const response = validatePdfWorkerMessage(message, limits.maxExtractedTextChars);
      finish(
        response ?? { status: 'failed', message: 'The PDF parser process sent an invalid result' }
      );
    });
    pipe.on('error', () => undefined);
    child.once('error', () =>
      finish({ status: 'failed', message: 'Could not start the PDF parser process' })
    );
    child.once('close', (code, signal) => {
      if (killedByParent) return;
      if (signal === 'SIGXCPU') finish(timeLimit);
      else if (signal === 'SIGKILL') {
        finish({
          status: 'limit',
          message: 'PDF parsing was stopped by the operating system at a time or memory limit',
        });
      } else if (signal === 'SIGABRT' || code === 134) {
        finish({ status: 'limit', message: `PDF parsing exceeded the ${heapMb} MB memory limit` });
      } else {
        finish({ status: 'failed', message: 'The PDF parser process stopped before it finished' });
      }
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(program);
    const header: ChildRequestHeader = {
      byteLength: input.byteLength,
      maxPages: limits.maxPages,
      maxTextChars: limits.maxExtractedTextChars,
    };
    const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
    pipe.write(frameLength(headerBytes.byteLength));
    pipe.write(headerBytes);
    pipe.write(input);
  });
}
