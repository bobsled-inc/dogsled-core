/**
 * In-process defences for the PDF parser, applied before pdf.js loads in the
 * child process or worker thread that parses one file.
 *
 * They keep pdf.js and anything it loads from reaching out: `fetch`,
 * WebSocket, the network built-ins, `process.binding` and
 * `process.getBuiltinModule` are replaced with a function that throws. In the
 * child process, Node's permission model is the real boundary for files,
 * processes, workers and addons; these replacements are the second layer, and
 * the only network barrier on Node versions whose permission model has no
 * network scope.
 */

/** Thrown by every replaced entry point. */
export function outsideAccess(): never {
  throw new Error('Outside access is disabled while parsing a PDF');
}

const GLOBAL_ENTRY_POINTS = ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest'] as const;

const PROCESS_ENTRY_POINTS = [
  'binding',
  '_linkedBinding',
  'dlopen',
  'kill',
  '_kill',
  '_debugProcess',
  '_debugEnd',
  'setuid',
  'setgid',
  'seteuid',
  'setegid',
  'setgroups',
  'initgroups',
  'loadEnvFile',
  'chdir',
] as const;

/** Built-ins whose every function is replaced: none of them is needed while a PDF is read. */
const BLOCKED_MODULES = [
  'fs',
  'fs/promises',
  'child_process',
  'cluster',
  'dns',
  'dns/promises',
  'dgram',
  'http',
  'https',
  'http2',
  'inspector',
  'inspector/promises',
  'trace_events',
  'wasi',
  'sqlite',
] as const;

/** Functions replaced on built-ins that the parser still uses in part. */
const BLOCKED_EXPORTS: readonly (readonly [string, readonly string[]])[] = [
  ['net', ['connect', 'createConnection', 'createServer']],
  ['tls', ['connect', 'createServer', 'createSecureContext']],
  ['v8', ['writeHeapSnapshot', 'setFlagsFromString', 'setHeapSnapshotNearHeapLimit']],
  ['os', ['setPriority']],
  ['crypto', ['setEngine']],
  ['module', ['register', 'registerHooks', 'createRequire']],
  ['worker_threads', ['Worker']],
];

/** Prototype methods that open connections or listen, whatever created the object. */
const BLOCKED_METHODS: readonly (readonly [string, string, readonly string[]])[] = [
  ['net', 'Socket', ['connect']],
  ['net', 'Server', ['listen']],
  ['dgram', 'Socket', ['bind', 'send', 'connect']],
];

function replace(owner: object, key: string): void {
  try {
    Object.defineProperty(owner, key, {
      value: outsideAccess,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    // A property the runtime made non-configurable keeps its value; the
    // permission model and the other replacements still apply.
  }
}

function loadBuiltin(
  getBuiltinModule: (name: string) => unknown,
  name: string
): Record<string, unknown> | undefined {
  try {
    return getBuiltinModule(`node:${name}`) as Record<string, unknown> | undefined;
  } catch {
    return undefined;
  }
}

/**
 * In a child process only: removes Node's own `newListener` hook, which is
 * what starts watching a signal when a listener is added. Signal listeners
 * added afterwards never run, so the kernel's CPU-time signal (SIGXCPU,
 * the only one macOS sends at the limit) always ends the process.
 */
export function blockSignalListeners(): void {
  process.removeAllListeners('newListener');
}

/**
 * Replaces every outward entry point that code in this thread or process can
 * reach. `process.getBuiltinModule` goes last, because the built-ins are
 * reached through it.
 */
export function blockOutsideAccess(): void {
  const getBuiltinModule = process.getBuiltinModule.bind(process) as (name: string) => unknown;
  for (const name of BLOCKED_MODULES) {
    const exports = loadBuiltin(getBuiltinModule, name);
    if (!exports) continue;
    for (const key of Object.getOwnPropertyNames(exports)) {
      if (typeof exports[key] === 'function') replace(exports, key);
    }
  }
  for (const [name, keys] of BLOCKED_EXPORTS) {
    const exports = loadBuiltin(getBuiltinModule, name);
    if (exports) for (const key of keys) replace(exports, key);
  }
  for (const [name, className, methods] of BLOCKED_METHODS) {
    const exports = loadBuiltin(getBuiltinModule, name);
    const prototype = (exports?.[className] as { prototype?: object } | undefined)?.prototype;
    if (prototype) for (const method of methods) replace(prototype, method);
  }
  const moduleExports = loadBuiltin(getBuiltinModule, 'module') as
    { syncBuiltinESMExports?: () => void } | undefined;
  moduleExports?.syncBuiltinESMExports?.();
  const report = (process as { report?: object }).report;
  if (report) {
    replace(report, 'getReport');
    replace(report, 'writeReport');
  }
  for (const key of GLOBAL_ENTRY_POINTS) replace(globalThis, key);
  for (const key of PROCESS_ENTRY_POINTS) replace(process, key);
  replace(process, 'getBuiltinModule');
}

/** Whether the replacements are still in place and cannot be changed. */
export function outsideAccessBlocked(): boolean {
  return [
    [globalThis, 'fetch'],
    [process, 'getBuiltinModule'],
    [process, 'binding'],
  ].every(([owner, key]) => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key as string);
    return descriptor?.value === outsideAccess && !descriptor.writable && !descriptor.configurable;
  });
}
