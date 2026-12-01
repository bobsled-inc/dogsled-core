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

const PROCESS_ENTRY_POINTS = ['binding', '_linkedBinding', 'dlopen', 'kill'] as const;

/** Network functions of Node built-ins, replaced on the module's exports. */
const NETWORK_EXPORTS: readonly (readonly [string, readonly string[]])[] = [
  ['net', ['connect', 'createConnection', 'createServer']],
  ['tls', ['connect', 'createServer', 'createSecureContext']],
  ['http', ['request', 'get', 'createServer']],
  ['https', ['request', 'get', 'createServer']],
  ['http2', ['connect', 'createServer', 'createSecureServer']],
  ['dgram', ['createSocket']],
  ['dns', ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny']],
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

/**
 * Replaces every outward entry point that code in this thread or process can
 * reach. `process.getBuiltinModule` goes last, because the network built-ins
 * are reached through it.
 */
export function blockOutsideAccess(): void {
  const getBuiltinModule = process.getBuiltinModule.bind(process);
  for (const [name, keys] of NETWORK_EXPORTS) {
    const exports = getBuiltinModule(name) as Record<string, unknown> | undefined;
    if (!exports) continue;
    for (const key of keys) replace(exports, key);
  }
  const net = getBuiltinModule('net') as { Socket?: { prototype: object } } | undefined;
  if (net?.Socket) replace(net.Socket.prototype, 'connect');
  const dgram = getBuiltinModule('dgram') as { Socket?: { prototype: object } } | undefined;
  if (dgram?.Socket) {
    replace(dgram.Socket.prototype, 'bind');
    replace(dgram.Socket.prototype, 'send');
  }
  (getBuiltinModule('module') as { syncBuiltinESMExports?: () => void }).syncBuiltinESMExports?.();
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
