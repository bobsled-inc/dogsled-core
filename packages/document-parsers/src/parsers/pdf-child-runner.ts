import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import { MB, MIN_HEAP_MB, timeLimitMs } from './pdf-limits.js';
import type { PdfParserLimits } from './pdf-limits.js';
import { PDF_SANDBOX_PROGRAM } from './pdf-sandbox-source.js';
import type { PdfWorkerRequest } from './pdf-worker.js';
import { validatePdfWorkerMessage } from './pdf-worker-message.js';
import type { PdfRunOutcome } from './pdf-worker-message.js';

/**
 * The default way to parse a PDF: one child process per file, started from
 * `process.execPath` with Node's permission model on and no grant, so it can
 * read or write no file, start no process or worker, load no addon and, on
 * Node versions whose permission model covers the network, open no
 * connection. Its program arrives on stdin, so no file is needed next to the
 * bundle; the request and the result travel over IPC, which frames messages
 * and keeps pdf.js output, sent to an ignored stdout and stderr, away from
 * them. The environment is empty.
 */

const MEMORY_CHECK_INTERVAL_MS = 100;
const PROBE_TIMEOUT_MS = 15_000;
const PROBE_PROGRAM = "process.send('ready', () => process.disconnect());";

export interface PdfChildSupport {
  /** Whether a locked-down child process can be started in this process. */
  readonly available: boolean;
  /** Whether the permission model of this Node version also blocks network access. */
  readonly networkIsolated: boolean;
}

let support: Promise<PdfChildSupport> | undefined;
const liveChildren = new Set<ChildProcess>();
let exitHookInstalled = false;

/** How a locked-down child is started: the same command for the probe, the parser and tests. */
export function pdfChildCommand(heapMb: number): {
  readonly command: string;
  readonly args: readonly string[];
} {
  return {
    command: process.execPath,
    args: ['--permission', `--max-old-space-size=${heapMb}`, '--input-type=module', '-'],
  };
}

function startChild(heapMb: number, command = pdfChildCommand(heapMb).command): ChildProcess {
  return spawn(command, [...pdfChildCommand(heapMb).args], {
    stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
    env: {},
    windowsHide: true,
  });
}

/**
 * Decided once per process: a locked-down child is available when this Node
 * has the permission model, the host process may start child processes, and
 * a probe child starts and answers. A file can never change this decision.
 */
export function pdfChildSupport(): Promise<PdfChildSupport> {
  support ??= probeChildSupport();
  return support;
}

/** Starts a probe child from `command`; exported so tests can probe a command that cannot start. */
export async function probeChildSupport(command = process.execPath): Promise<PdfChildSupport> {
  const networkIsolated = process.allowedNodeEnvironmentFlags.has('--allow-net');
  const unavailable = { available: false, networkIsolated };
  const hostPermission = (process as { permission?: { has(scope: string): boolean } }).permission;
  if (
    !command ||
    !process.allowedNodeEnvironmentFlags.has('--permission') ||
    (hostPermission && !hostPermission.has('child'))
  ) {
    return unavailable;
  }
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = startChild(MIN_HEAP_MB, command);
    } catch {
      resolve(unavailable);
      return;
    }
    const done = (available: boolean): void => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve({ available, networkIsolated });
    };
    const timer = setTimeout(() => done(false), PROBE_TIMEOUT_MS);
    child.once('message', (message) => done(message === 'ready'));
    child.once('error', () => done(false));
    child.once('exit', () => done(false));
    child.stdin?.on('error', () => done(false));
    child.stdin?.end(PROBE_PROGRAM);
  });
}

/** Resident memory of a process by pid, from the operating system, or undefined. */
async function residentBytes(pid: number): Promise<number | undefined> {
  if (process.platform === 'linux') {
    const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
    const kb = /^VmRSS:\s+(\d+) kB/m.exec(status)?.[1];
    return kb ? Number(kb) * 1024 : undefined;
  }
  if (process.platform === 'win32') return undefined;
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 2_000 }, (error, stdout) => {
      const kb = Number.parseInt(stdout.trim(), 10);
      resolve(error || !Number.isFinite(kb) ? undefined : kb * 1024);
    });
  });
}

function killLiveChildren(): void {
  for (const child of liveChildren) child.kill('SIGKILL');
}

/**
 * Runs one document in a new locked-down child process and settles exactly
 * once. The child's own resident memory is measured by pid; the time limit,
 * a memory breach, an invalid message or an early exit kill it with SIGKILL.
 */
export function runPdfChild(input: Uint8Array, limits: PdfParserLimits): Promise<PdfRunOutcome> {
  return new Promise((resolve) => {
    const heapMb = Math.max(MIN_HEAP_MB, limits.maxHeapMb);
    const memoryLimitBytes = limits.maxMemoryMb * MB;
    let child: ChildProcess;
    try {
      child = startChild(heapMb);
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
    let measuring = false;
    const memoryLimit: PdfRunOutcome = {
      status: 'limit',
      message: `PDF parsing exceeded the ${limits.maxMemoryMb} MB memory limit`,
    };
    const finish = (outcome: PdfRunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(memoryCheck);
      liveChildren.delete(child);
      child.kill('SIGKILL');
      resolve(outcome);
    };
    const timeoutMs = timeLimitMs(limits, input.byteLength);
    const timer = setTimeout(
      () =>
        finish({ status: 'limit', message: `PDF parsing exceeded the ${timeoutMs} ms time limit` }),
      timeoutMs
    );
    const memoryCheck = setInterval(() => {
      if (measuring || child.pid === undefined) return;
      measuring = true;
      void residentBytes(child.pid).then((bytes) => {
        measuring = false;
        if (bytes !== undefined && bytes > memoryLimitBytes) finish(memoryLimit);
      });
    }, MEMORY_CHECK_INTERVAL_MS);
    child.on('message', (message: unknown) => {
      const response = validatePdfWorkerMessage(message, limits.maxExtractedTextChars);
      finish(
        response ?? { status: 'failed', message: 'The PDF parser process sent an invalid result' }
      );
    });
    child.once('error', () =>
      finish({ status: 'failed', message: 'Could not start the PDF parser process' })
    );
    child.once('exit', (_code, signal) =>
      finish(
        signal === 'SIGABRT' || _code === 134
          ? { status: 'limit', message: `PDF parsing exceeded the ${heapMb} MB memory limit` }
          : { status: 'failed', message: 'The PDF parser process stopped before it finished' }
      )
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(PDF_SANDBOX_PROGRAM);
    const request: PdfWorkerRequest = {
      // A plain copy: a Buffer, or a view into a larger buffer, does not arrive intact over IPC.
      bytes: new Uint8Array(input),
      maxPages: limits.maxPages,
      maxTextChars: limits.maxExtractedTextChars,
    };
    try {
      child.send(request, (error) => {
        if (error) finish({ status: 'failed', message: 'Could not start the PDF parser process' });
      });
    } catch {
      finish({ status: 'failed', message: 'Could not start the PDF parser process' });
    }
  });
}
