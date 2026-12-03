import { once } from 'node:events';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';

export type PagedApiPagination = 'offset' | 'cursor';

export interface PagedApiOptions {
  /** Rows the API holds. Row `id`s run from 0 to `rows - 1`. */
  rows: number;
  /** Bytes of JSON in each row, padding included. */
  rowBytes: number;
  pagination: PagedApiPagination;
  /** Most rows the server returns in one page, whatever the request asks for. */
  serverCap: number;
  /** Fixed wait before each response. */
  latencyMs: number;
  /** Extra wait drawn uniformly from 0 to `jitterMs`, from a seeded generator. */
  jitterMs: number;
  seed?: number;
}

export interface PagedApiStats {
  requests: number;
  rowsServed: number;
  bytesServed: number;
  /** Sum of the time from each request's arrival to its last byte, latency included. */
  serveMs: number;
  /** Time with at least one request in flight. Equals `serveMs` while requests don't overlap. */
  busyMs: number;
  maxInFlight: number;
  /** `performance.now()` at the first request's arrival and the last response's end. */
  firstRequestAt?: number;
  lastResponseAt?: number;
  /** For each request in arrival order, `performance.now()` at arrival and at its end. */
  arrivals: number[];
  ends: number[];
  /** Row ranges the server returned, `[first, last]`, with neighbours merged. */
  servedRanges: Array<[number, number]>;
}

export interface PagedApi {
  origin: string;
  stats: PagedApiStats;
  close(): Promise<void>;
}

const BASE_TIME_MS = Date.UTC(2026, 0, 1);

/** A seeded generator, so jitter and padding repeat from run to run. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Padding text that doesn't compress to nothing, so Parquet output size stays realistic. */
function fillerText(random: () => number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let text = '';
  for (let index = 0; index < 65_536; index++) text += alphabet[Math.floor(random() * 64)];
  return text;
}

/** One synthetic row of exactly `rowBytes` bytes of JSON when the fixed fields fit. */
function rowJson(id: number, rowBytes: number, filler: string): string {
  const head =
    `{"id":${id},"name":"Acme item ${id}","amount":${(id % 100_000) / 100},` +
    `"active":${id % 2 === 0},"updated_at":"${new Date(BASE_TIME_MS + id * 1000).toISOString()}",` +
    '"payload":"';
  const pad = Math.max(0, rowBytes - head.length - 2);
  let payload = '';
  while (payload.length < pad) {
    const start = (id * 7919 + payload.length) % filler.length;
    payload += filler.slice(start, start + pad - payload.length);
  }
  return `${head}${payload}"}`;
}

function addRange(ranges: Array<[number, number]>, first: number, last: number): void {
  const previous = ranges.at(-1);
  if (previous && previous[1] + 1 === first) previous[1] = last;
  else ranges.push([first, last]);
}

function nonNegativeInteger(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

/**
 * A paged JSON API on a random loopback port, served over HTTPS because integrations accept only
 * HTTPS base URLs. Trust `cert` with `NODE_EXTRA_CA_CERTS`.
 *
 * `GET /items` returns `{"data": [...]}`. With `offset` pagination it reads `offset` and `limit`.
 * With `cursor` pagination it reads `cursor` and `limit` and adds `next_cursor`, which is `null`
 * on the last page. A page holds `min(limit, serverCap)` rows; without `limit`, `serverCap` rows.
 */
export async function startPagedApi(
  options: PagedApiOptions,
  tls: { cert: string; key: string }
): Promise<PagedApi> {
  const random = mulberry32(options.seed ?? 1);
  const filler = fillerText(random);
  const stats: PagedApiStats = {
    requests: 0,
    rowsServed: 0,
    bytesServed: 0,
    serveMs: 0,
    busyMs: 0,
    maxInFlight: 0,
    servedRanges: [],
    arrivals: [],
    ends: [],
  };
  let inFlight = 0;
  let busySince = 0;

  const server: Server = createServer(tls, (request, response) => {
    const arrived = performance.now();
    const index = stats.requests;
    stats.arrivals.push(arrived);
    stats.ends.push(arrived);
    stats.requests += 1;
    stats.firstRequestAt ??= arrived;
    if (inFlight === 0) busySince = arrived;
    inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    response.once('close', () => {
      const ended = performance.now();
      stats.serveMs += ended - arrived;
      stats.ends[index] = ended;
      stats.lastResponseAt = ended;
      inFlight -= 1;
      if (inFlight === 0) stats.busyMs += ended - busySince;
    });

    const url = new URL(request.url ?? '/', 'https://127.0.0.1');
    if (url.pathname !== '/items') {
      response.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    const position =
      options.pagination === 'offset'
        ? nonNegativeInteger(url.searchParams.get('offset') ?? '0')
        : nonNegativeInteger(url.searchParams.get('cursor') ?? '0');
    const requested = url.searchParams.has('limit')
      ? nonNegativeInteger(url.searchParams.get('limit'))
      : options.serverCap;
    if (position === undefined || requested === undefined) {
      response.writeHead(400, { 'content-type': 'application/json' }).end('{}');
      return;
    }

    const end = Math.min(options.rows, position + Math.min(requested, options.serverCap));
    const rows: string[] = [];
    for (let id = position; id < end; id++) rows.push(rowJson(id, options.rowBytes, filler));
    if (end > position) addRange(stats.servedRanges, position, end - 1);
    const next = options.pagination === 'cursor' ? (end < options.rows ? `"${end}"` : 'null') : '';
    const body = `{"data":[${rows.join(',')}]${next ? `,"next_cursor":${next}` : ''}}`;
    stats.rowsServed += rows.length;
    stats.bytesServed += Buffer.byteLength(body);

    const waitMs = options.latencyMs + options.jitterMs * random();
    const send = () =>
      response
        .writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        })
        .end(body);
    if (waitMs > 0) setTimeout(send, waitMs);
    else send();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    origin: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stats,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
