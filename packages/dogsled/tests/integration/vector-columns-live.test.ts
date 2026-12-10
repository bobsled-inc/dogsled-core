/**
 * Vector column labels end to end: a document pipeline embeds through a local HTTPS fake
 * embedding host and loads into a real warehouse. Each warehouse runs only when its variables
 * are set; without them the suite skips. Tables carry a random prefix and are dropped afterwards.
 *
 * - Postgres (with pgvector): DOGSLED_VECTOR_E2E_POSTGRES_URL, for example
 *   postgresql://dogsled:PASSWORD@127.0.0.1:5432/vectors
 * - Snowflake (key pair): DOGSLED_VECTOR_E2E_SNOWFLAKE_ACCOUNT, _USER, _ROLE, _WAREHOUSE,
 *   _DATABASE, _SCHEMA and _PRIVATE_KEY_PATH
 * - BigQuery (application default credentials): DOGSLED_VECTOR_E2E_BIGQUERY_PROJECT, _DATASET
 *   and _LOCATION. Without application default credentials, set _ACCESS_TOKEN to an OAuth
 *   access token; the pipeline and the test's own queries then use it.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  HOST_EMBEDDING_TOKEN_ENV,
  HOST_EMBEDDING_URL_ENV,
  runProjectPipeline,
  type RunProjectPipelineOptions,
} from '../../src/pipeline/index.js';
import { FAKE_SERVER_CERT, createFakeHttpsServer, type FakeServer } from './helpers/fake-server.js';

const env = process.env;
const TOKEN = 'synthetic-host-token';
const MODELS: Record<string, { provider: string; dimensions: number }> = {
  'acme/embed-1': { provider: 'acme', dimensions: 4 },
  'acme/embed-2': { provider: 'acme', dimensions: 4 },
  'acme/embed-3': { provider: 'acme', dimensions: 6 },
};
const HOST_DEFAULT = 'acme/embed-1';

/** The drivers live with the loader, which owns warehouse access. */
const loaderRequire = createRequire(
  fileURLToPath(new URL('../../../loader/package.json', import.meta.url))
);

type Query = (sql: string) => Promise<Array<Record<string, unknown>>>;

interface Warehouse {
  name: string;
  destination: Record<string, unknown>;
  envNames?: Record<string, string>;
  /** Schema-qualified table reference for a table name. */
  ref(table: string): string;
  /** Quoted column name. */
  col(name: string): string;
  /** SQL that is true when a vector column holds a vector. */
  hasVector(column: string): string;
  /** SQL that is true when a vector column holds a vector of this length. */
  hasLength(column: string, length: number): string;
  /** SQL that selects a column's comment or description as `label`. */
  labelOf(table: string, column: string): string;
  /** SQL that sets a column's comment or description to `text`. */
  commentOn(table: string, column: string, text: string): string;
  connect(): Promise<{ query: Query; close(): Promise<void> }>;
}

function postgres(): Warehouse | undefined {
  const raw = env['DOGSLED_VECTOR_E2E_POSTGRES_URL'];
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The message never repeats the value, which holds a password.
    throw new Error('The PostgreSQL URL for the live test is not a valid URL.');
  }
  const schema = `vec_e2e_${randomBytes(3).toString('hex')}`;
  return {
    name: 'postgres',
    destination: {
      type: 'postgres',
      host: url.hostname,
      port: Number(url.port || 5432),
      database: url.pathname.slice(1),
      schema,
      username: decodeURIComponent(url.username),
      password: '$VECTOR_E2E_PG_PASSWORD',
      auth_env_vars: ['VECTOR_E2E_PG_PASSWORD'],
    },
    envNames: { VECTOR_E2E_PG_PASSWORD: decodeURIComponent(url.password) },
    ref: (table) => `"${schema}"."${table}"`,
    col: (name) => `"${name}"`,
    hasVector: (column) => `"${column}" IS NOT NULL`,
    hasLength: (column, length) => `vector_dims("${column}") = ${length}`,
    labelOf: (table, column) =>
      `SELECT col_description(a.attrelid, a.attnum) AS label FROM pg_attribute a ` +
      `WHERE a.attrelid = '"${schema}"."${table}"'::regclass AND a.attname = '${column}'`,
    commentOn: (table, column, text) =>
      `COMMENT ON COLUMN "${schema}"."${table}"."${column}" IS '${text}'`,
    async connect() {
      const { Client } = loaderRequire('pg') as {
        Client: new (url: string) => {
          connect(): Promise<void>;
          query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>;
          end(): Promise<void>;
        };
      };
      const client = new Client(raw);
      await client.connect();
      return {
        query: async (sql) => (await client.query(sql)).rows,
        close: async () => {
          await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
          await client.end();
        },
      };
    },
  };
}

function snowflake(): Warehouse | undefined {
  const get = (name: string) => env[`DOGSLED_VECTOR_E2E_SNOWFLAKE_${name}`];
  if (!get('ACCOUNT')) return undefined;
  const schema = get('SCHEMA')!;
  const created: string[] = [];
  return {
    name: 'snowflake',
    destination: {
      type: 'snowflake',
      account: get('ACCOUNT'),
      username: get('USER'),
      private_key_path: get('PRIVATE_KEY_PATH'),
      warehouse: get('WAREHOUSE'),
      database: get('DATABASE'),
      schema,
      role: get('ROLE'),
    },
    ref: (table) => {
      created.push(table);
      return `"${schema.toUpperCase()}"."${table.toUpperCase()}"`;
    },
    col: (name) => `"${name.toUpperCase()}"`,
    hasVector: (column) => `"${column.toUpperCase()}" IS NOT NULL`,
    hasLength: (column, length) => `ARRAY_SIZE("${column.toUpperCase()}"::ARRAY) = ${length}`,
    labelOf: (table, column) =>
      `SELECT COMMENT AS "label" FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = '${schema.toUpperCase()}' ` +
      `AND TABLE_NAME = '${table.toUpperCase()}' AND COLUMN_NAME = '${column.toUpperCase()}'`,
    commentOn: (table, column, text) =>
      `COMMENT ON COLUMN "${schema.toUpperCase()}"."${table.toUpperCase()}"."${column.toUpperCase()}" IS '${text}'`,
    async connect() {
      const sdk = loaderRequire('snowflake-sdk') as {
        configure(options: Record<string, unknown>): void;
        createConnection(options: Record<string, unknown>): {
          connect(callback: (error: Error | undefined) => void): void;
          execute(options: {
            sqlText: string;
            complete: (error: Error | undefined, statement: unknown, rows?: unknown[]) => void;
          }): void;
          destroy(callback: () => void): void;
        };
      };
      sdk.configure({ logLevel: 'ERROR' });
      const connection = sdk.createConnection({
        account: get('ACCOUNT'),
        username: get('USER'),
        authenticator: 'SNOWFLAKE_JWT',
        privateKeyPath: get('PRIVATE_KEY_PATH'),
        warehouse: get('WAREHOUSE'),
        database: get('DATABASE'),
        schema,
        role: get('ROLE'),
      });
      await new Promise<void>((resolve, reject) =>
        connection.connect((error) => (error ? reject(error) : resolve()))
      );
      const query: Query = (sqlText) =>
        new Promise((resolve, reject) =>
          connection.execute({
            sqlText,
            complete: (error, _statement, rows) =>
              error ? reject(error) : resolve((rows ?? []) as Array<Record<string, unknown>>),
          })
        );
      return {
        query,
        close: async () => {
          for (const table of new Set(created)) {
            await query(`DROP TABLE IF EXISTS "${schema.toUpperCase()}"."${table.toUpperCase()}"`);
          }
          await new Promise<void>((resolve) => connection.destroy(() => resolve()));
        },
      };
    },
  };
}

function bigquery(): Warehouse | undefined {
  const get = (name: string) => env[`DOGSLED_VECTOR_E2E_BIGQUERY_${name}`];
  if (!get('PROJECT')) return undefined;
  const dataset = get('DATASET')!;
  const created: string[] = [];
  return {
    name: 'bigquery',
    destination: {
      type: 'bigquery',
      project: get('PROJECT'),
      dataset,
      location: get('LOCATION'),
      ...(get('ACCESS_TOKEN')
        ? {
            credentials_access_token: '$DOGSLED_VECTOR_E2E_BIGQUERY_ACCESS_TOKEN',
            auth_env_vars: ['DOGSLED_VECTOR_E2E_BIGQUERY_ACCESS_TOKEN'],
          }
        : {}),
    },
    ...(get('ACCESS_TOKEN')
      ? { envNames: { DOGSLED_VECTOR_E2E_BIGQUERY_ACCESS_TOKEN: get('ACCESS_TOKEN')! } }
      : {}),
    ref: (table) => {
      created.push(table);
      return `\`${get('PROJECT')}\`.\`${dataset}\`.\`${table}\``;
    },
    col: (name) => `\`${name}\``,
    hasVector: (column) => `ARRAY_LENGTH(\`${column}\`) > 0`,
    hasLength: (column, length) => `ARRAY_LENGTH(\`${column}\`) = ${length}`,
    labelOf: (table, column) =>
      `SELECT description AS label FROM \`${get('PROJECT')}\`.\`${dataset}\`.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS ` +
      `WHERE table_name = '${table}' AND field_path = '${column}'`,
    commentOn: (table, column, text) =>
      `ALTER TABLE \`${get('PROJECT')}\`.\`${dataset}\`.\`${table}\` ALTER COLUMN \`${column}\` SET OPTIONS (description = "${text}")`,
    async connect() {
      const { BigQuery } = loaderRequire('@google-cloud/bigquery') as {
        BigQuery: new (options: Record<string, unknown>) => {
          query(options: { query: string; location?: string }): Promise<[unknown[]]>;
        };
      };
      let authClient: unknown;
      if (get('ACCESS_TOKEN')) {
        const { OAuth2Client } = loaderRequire('google-auth-library') as {
          OAuth2Client: new () => { setCredentials(credentials: { access_token: string }): void };
        };
        authClient = new OAuth2Client();
        (authClient as InstanceType<typeof OAuth2Client>).setCredentials({
          access_token: get('ACCESS_TOKEN')!,
        });
      }
      const client = new BigQuery({
        projectId: get('PROJECT'),
        location: get('LOCATION'),
        ...(authClient ? { authClient } : {}),
      });
      const query: Query = async (sql) =>
        (await client.query({ query: sql, location: get('LOCATION') }))[0] as Array<
          Record<string, unknown>
        >;
      return {
        query,
        close: async () => {
          for (const table of new Set(created)) {
            await query(`DROP TABLE IF EXISTS \`${get('PROJECT')}\`.\`${dataset}\`.\`${table}\``);
          }
        },
      };
    },
  };
}

/** A fake embedding host with switchable models; it records what each request asked for. */
interface FakeHost {
  server: FakeServer;
  requests: Array<{ model: string | undefined; inputs: number }>;
  available: Set<string>;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function vectorFor(model: string, text: string, dimensions: number): number[] {
  const seed = [...`${model}:${text}`].reduce(
    (sum, char) => (sum * 31 + char.charCodeAt(0)) % 9973,
    7
  );
  return Array.from({ length: dimensions }, (_, index) => ((seed + index * 13) % 100) / 100);
}

async function startFakeHost(): Promise<FakeHost> {
  const host: FakeHost = {
    server: undefined as unknown as FakeServer,
    requests: [],
    available: new Set(Object.keys(MODELS)),
  };
  host.server = await createFakeHttpsServer([
    {
      path: '/embed',
      method: 'POST',
      handler: async (req) => {
        if (req.headers.authorization !== `Bearer ${TOKEN}`) return { status: 401, body: {} };
        const body = await readBody(req);
        const requested = typeof body['model'] === 'string' ? body['model'] : undefined;
        const inputs = body['inputs'] as Array<{ id: string; text: string }>;
        host.requests.push({ model: requested, inputs: inputs.length });
        const id = requested ?? HOST_DEFAULT;
        if (!MODELS[id] || !host.available.has(id)) {
          return { status: 409, body: { error: 'model_unavailable' } };
        }
        const model = { id, ...MODELS[id]! };
        return {
          body: {
            model,
            limits: { maxInputs: 8, maxInputCharacters: 32_000 },
            results: inputs.map((input) => ({
              id: input.id,
              embedding: vectorFor(id, input.text, model.dimensions),
            })),
            usage: { tokens: inputs.length * 3 },
          },
        };
      },
    },
  ]);
  return host;
}

const warehouses = [postgres(), snowflake(), bigquery()].filter(
  (warehouse): warehouse is Warehouse => warehouse !== undefined
);

describe.skipIf(warehouses.length === 0)('vector column labels end to end', () => {
  describe.each(warehouses)('$name', (warehouse) => {
    const prefix = `vec_${randomBytes(3).toString('hex')}`;
    let host: FakeHost;
    let projectRoot: string;
    let caPath: string;
    let db: { query: Query; close(): Promise<void> };

    const writeProject = (tablePrefix: string, model?: string): void => {
      const destination = Object.entries(warehouse.destination)
        .map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`)
        .join('\n');
      fs.writeFileSync(
        path.join(projectRoot, 'dogsled.yml'),
        `destinations:
  wh:
${destination}
pipelines:
  docs:
    schedule: manual
    source: files
    destination: wh
    table_prefix: ${tablePrefix}
    resources: [docs]
    embed:
      provider: host
${model ? `      model: ${model}\n` : ''}      streams:
        docs: [{ field: text }]
`
      );
    };

    /** Run the pipeline and return its result, whatever it was. */
    const attempt = async (
      tablePrefix: string,
      options: Partial<RunProjectPipelineOptions> = {},
      model?: string
    ) => {
      writeProject(tablePrefix, model);
      host.requests.length = 0;
      return runProjectPipeline({
        projectRoot,
        pipelineName: 'docs',
        quiet: true,
        env: {
          [HOST_EMBEDDING_URL_ENV]: `${host.server.url}/embed`,
          [HOST_EMBEDDING_TOKEN_ENV]: TOKEN,
          NODE_EXTRA_CA_CERTS: caPath,
          ...warehouse.envNames,
        },
        ...options,
      });
    };

    const run = async (
      tablePrefix: string,
      options: Partial<RunProjectPipelineOptions> = {},
      model?: string
    ) => {
      const result = await attempt(tablePrefix, options, model);
      expect(result.errors).toEqual([]);
      expect(result.status).toBe('success');
      return result;
    };

    /** A run whose load is no full refresh: the resource appends what it reads. */
    const runAppending = async (
      tablePrefix: string,
      options: Partial<RunProjectPipelineOptions> = {}
    ) => {
      writeResource('incremental_append');
      try {
        return await run(tablePrefix, options);
      } finally {
        writeResource('full_refresh');
      }
    };

    const labelOf = async (table: string, column = 'text_embedding'): Promise<string | null> => {
      const [row] = await db.query(warehouse.labelOf(table, column));
      const value = Object.entries(row ?? {}).find(([key]) => key.toLowerCase() === 'label')?.[1];
      return typeof value === 'string' && value !== '' ? value : null;
    };

    const counts = async (table: string, column = 'text_embedding') => {
      const [row] = await db.query(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN ${warehouse.hasVector(column)} THEN 1 ELSE 0 END) AS embedded, ` +
          `SUM(CASE WHEN ${warehouse.col('text')} IS NOT NULL THEN 1 ELSE 0 END) AS texts FROM ${warehouse.ref(table)}`
      );
      const lower = Object.fromEntries(
        Object.entries(row!).map(([key, value]) => [key.toLowerCase(), Number(value ?? 0)])
      );
      return { total: lower['total']!, embedded: lower['embedded']!, texts: lower['texts']! };
    };

    /** The document resource; `incremental_append` reads only new or changed files. */
    const writeResource = (
      method: 'full_refresh' | 'incremental_append',
      glob = 'docs/*.md'
    ): void => {
      const replication =
        method === 'full_refresh'
          ? '  method: full_refresh\n'
          : '  method: incremental_append\n  cursor: { field: last_modified }\n';
      fs.writeFileSync(
        path.join(projectRoot, 'resources', 'files', 'docs.yml'),
        `spec_version: '1'\ntype: resource\nname: docs\nintegration: files\nsource:\n  path: ${glob}\n  format: document\nreplication:\n${replication}output:\n  document_id: { type: string }\n`
      );
    };

    beforeAll(async () => {
      host = await startFakeHost();
      projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-vector-e2e-'));
      caPath = path.join(projectRoot, 'fake-ca.pem');
      fs.writeFileSync(caPath, FAKE_SERVER_CERT);
      fs.mkdirSync(path.join(projectRoot, 'integrations'), { recursive: true });
      fs.mkdirSync(path.join(projectRoot, 'resources', 'files'), { recursive: true });
      fs.mkdirSync(path.join(projectRoot, 'data', 'docs'), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, 'integrations', 'files.yml'),
        `spec_version: '1'\ntype: integration\nname: files\nsource_type: local\nconnection:\n  base_directory: data\nauth:\n  type: none\n`
      );
      writeResource('full_refresh');
      fs.writeFileSync(
        path.join(projectRoot, 'data', 'docs', 'refunds.md'),
        '# Refunds\n\nEscalate refunds over 500 to a lead.\n'
      );
      fs.writeFileSync(
        path.join(projectRoot, 'data', 'docs', 'shipping.md'),
        '# Shipping\n\nOrders ship within two business days.\n'
      );
      db = await warehouse.connect();
    }, 120_000);

    afterAll(async () => {
      for (const tablePrefix of [
        `${prefix}_plain_`,
        `${prefix}_`,
        `${prefix}_noted_`,
        `${prefix}_moved_`,
        `${prefix}_rebuilt_`,
        `${prefix}_mixed_`,
        `${prefix}_kept_`,
        `${prefix}_many_`,
        `${prefix}_manyn_`,
      ]) {
        for (const suffix of ['chunks', 'documents', 'parse_errors', 'acl']) {
          await db
            ?.query(`DROP TABLE IF EXISTS ${warehouse.ref(`${tablePrefix}docs__${suffix}`)}`)
            .catch(() => undefined);
        }
      }
      await db?.close();
      await host?.server.close();
      if (projectRoot) fs.rmSync(projectRoot, { recursive: true, force: true });
    }, 120_000);

    const plain = `${prefix}_plain_`;
    const labelled = `${prefix}_`;
    const plainTable = `${plain}docs__chunks`;
    const table = `${labelled}docs__chunks`;
    const instruct = (
      target: string,
      model = 'acme/embed-1',
      extra: { adopt?: boolean } = {},
      dimensions = 4
    ): Partial<RunProjectPipelineOptions> => ({
      vectorColumns: {
        columns: [{ table: target, column: 'text_embedding', model, dimensions, ...extra }],
      },
    });
    const LABEL_1 = 'dogsled-embed v1: model=acme/embed-1, dims=4';

    it('without the option: no model in requests, no label, vectors loaded', async () => {
      const result = await run(plain);
      expect(result).not.toHaveProperty('vectorColumns');
      expect(host.requests.length).toBeGreaterThan(1);
      expect(host.requests.every((request) => request.model === undefined)).toBe(true);
      expect(await labelOf(plainTable)).toBeNull();
      const loaded = await counts(plainTable);
      expect(loaded.embedded).toBe(loaded.texts);
      expect(loaded.texts).toBeGreaterThan(0);
    }, 300_000);

    it('a new column gets the label and vectors of the instructed model', async () => {
      const result = await run(labelled, instruct(table));
      expect(result.vectorColumns).toEqual([
        expect.objectContaining({
          table,
          column: 'text_embedding',
          sourceColumn: 'text',
          model: 'acme/embed-1',
          dimensions: 4,
          label: 'written',
          foundLabel: null,
          nullReason: null,
          rowsWithoutVector: 0,
        }),
      ]);
      const [report] = result.vectorColumns!;
      expect(report!.rowsEmbedded).toBeGreaterThan(0);
      expect(report!.charactersEmbedded).toBeGreaterThan(0);
      expect(host.requests.every((request) => request.model === 'acme/embed-1')).toBe(true);
      expect(await labelOf(table)).toBe(LABEL_1);
      const loaded = await counts(table);
      expect(loaded.embedded).toBe(loaded.texts);
    }, 300_000);

    it('a second run matches the label, even when embed.model names another model', async () => {
      const result = await run(labelled, instruct(table), 'acme/embed-2');
      expect(result.vectorColumns).toEqual([
        expect.objectContaining({
          model: 'acme/embed-1',
          label: 'matched',
          nullReason: null,
          requestedModel: 'acme/embed-2',
        }),
      ]);
      expect(host.requests.every((request) => request.model === 'acme/embed-1')).toBe(true);
      expect(await labelOf(table)).toBe(LABEL_1);
      const loaded = await counts(table);
      expect(loaded.embedded).toBe(loaded.texts);
    }, 300_000);

    it('in a load that is no full refresh, an instruction for another model leaves nulls and the label alone', async () => {
      const result = await runAppending(labelled, instruct(table, 'acme/embed-2'));
      expect(result.vectorColumns).toEqual([
        expect.objectContaining({
          model: 'acme/embed-2',
          label: 'mismatch',
          foundLabel: { model: 'acme/embed-1', dimensions: 4 },
          nullReason: 'model_mismatch',
          rowsEmbedded: 0,
          charactersEmbedded: 0,
        }),
      ]);
      expect(result.vectorColumns![0]!.rowsWithoutVector).toBeGreaterThan(0);
      expect(host.requests).toEqual([]);
      expect(await labelOf(table)).toBe(LABEL_1);
      const loaded = await counts(table);
      expect(loaded.texts).toBeGreaterThan(0);
      expect(loaded.embedded).toBe(0);
    }, 300_000);

    it('in a load that is no full refresh, when the host refuses the model, rows get nulls, never another model', async () => {
      host.available.delete('acme/embed-1');
      try {
        const result = await runAppending(labelled, instruct(table));
        expect(result.vectorColumns).toEqual([
          expect.objectContaining({
            model: 'acme/embed-1',
            label: 'matched',
            nullReason: 'model_unavailable',
            rowsEmbedded: 0,
          }),
        ]);
        expect(host.requests.length).toBeGreaterThan(0);
        expect(host.requests.every((request) => request.model === 'acme/embed-1')).toBe(true);
        const loaded = await counts(table);
        expect(loaded.texts).toBeGreaterThan(0);
        expect(loaded.embedded).toBe(0);
        expect(await labelOf(table)).toBe(LABEL_1);
      } finally {
        host.available.add('acme/embed-1');
      }
    }, 300_000);

    it('in a load that is no full refresh, a column without a label is reported missing and gets no vectors', async () => {
      const before = await counts(plainTable);
      const result = await runAppending(plain, instruct(plainTable));
      expect(result.vectorColumns).toEqual([
        expect.objectContaining({
          table: plainTable,
          label: 'missing',
          foundLabel: null,
          nullReason: 'label_missing',
          rowsEmbedded: 0,
        }),
      ]);
      expect(host.requests).toEqual([]);
      expect(await labelOf(plainTable)).toBeNull();
      // Nothing is written into the column; the vectors it already holds stay.
      expect((await counts(plainTable)).embedded).toBe(before.embedded);
    }, 300_000);

    it('adopt means nothing in a full refresh: a column without a label is rebuilt and embedded', async () => {
      const result = await run(plain, instruct(plainTable, 'acme/embed-1', { adopt: true }));
      expect(result.vectorColumns).toEqual([
        expect.objectContaining({
          table: plainTable,
          label: 'written',
          rebuilt: 'label_missing',
          nullReason: null,
        }),
      ]);
      expect(host.requests.every((request) => request.model === 'acme/embed-1')).toBe(true);
      expect(await labelOf(plainTable)).toBe(LABEL_1);
      const loaded = await counts(plainTable);
      expect(loaded.embedded).toBe(loaded.texts);
      const again = await run(plain, instruct(plainTable));
      expect(again.vectorColumns).toEqual([expect.objectContaining({ label: 'matched' })]);
    }, 300_000);

    it('adopting never overwrites a comment people wrote; the column is reported', async () => {
      const noted = `${prefix}_noted_`;
      const notedTable = `${noted}docs__chunks`;
      await run(noted);
      await db.query(warehouse.commentOn(notedTable, 'text_embedding', 'Written by the data team'));
      const result = await runAppending(
        noted,
        instruct(notedTable, 'acme/embed-1', { adopt: true })
      );
      expect(result.vectorColumns).toEqual([
        expect.objectContaining({
          table: notedTable,
          label: 'missing',
          nullReason: 'foreign_comment',
          rowsEmbedded: 0,
        }),
      ]);
      expect(host.requests).toEqual([]);
      expect(await labelOf(notedTable)).toBe('Written by the data team');
      const loaded = await counts(notedTable);
      expect(loaded.texts).toBeGreaterThan(0);
      expect(loaded.embedded).toBe(0);
    }, 300_000);

    it('a full refresh rebuilds an unlabelled column of another length, and an ordinary run then embeds only new rows', async () => {
      const rebuilt = `${prefix}_rebuilt_`;
      const rebuiltTable = `${rebuilt}docs__chunks`;
      const LABEL_3 = 'dogsled-embed v1: model=acme/embed-3, dims=6';
      // The old column: vectors of length 4, from before labels existed.
      await run(rebuilt);
      expect(await labelOf(rebuiltTable)).toBeNull();
      const before = await counts(rebuiltTable);
      expect(before.embedded).toBe(before.texts);
      const [oldLength] = await db.query(
        `SELECT COUNT(*) AS n FROM ${warehouse.ref(rebuiltTable)} WHERE ${warehouse.hasLength('text_embedding', 4)}`
      );
      expect(Number(Object.values(oldLength!)[0])).toBe(before.texts);

      // The resource is a full refresh, so the instructed model replaces the old vectors.
      const result = await run(rebuilt, instruct(rebuiltTable, 'acme/embed-3', {}, 6));
      expect(result.vectorColumns).toEqual([
        expect.objectContaining({
          table: rebuiltTable,
          model: 'acme/embed-3',
          dimensions: 6,
          label: 'written',
          nullReason: null,
          rebuilt: 'label_missing',
          rowsWithoutVector: 0,
        }),
      ]);
      expect(result.vectorColumns![0]!.rowsEmbedded).toBe(before.texts);
      expect(await labelOf(rebuiltTable)).toBe(LABEL_3);
      const after = await counts(rebuiltTable);
      expect(after).toEqual(before);
      const [newLength] = await db.query(
        `SELECT COUNT(*) AS n FROM ${warehouse.ref(rebuiltTable)} WHERE ${warehouse.hasLength('text_embedding', 6)}`
      );
      expect(Number(Object.values(newLength!)[0])).toBe(before.texts);

      // An ordinary second run finds the label, rebuilds nothing, and embeds only the rows it
      // reads: here the one new file, appended to the table.
      fs.writeFileSync(
        path.join(projectRoot, 'data', 'docs', 'returns.md'),
        '# Returns\n\nReturns are accepted within thirty days.\n'
      );
      writeResource('incremental_append', 'docs/returns.md');
      try {
        const next = await run(rebuilt, instruct(rebuiltTable, 'acme/embed-3', {}, 6));
        const [report] = next.vectorColumns!;
        expect(report).toMatchObject({ label: 'matched', nullReason: null, rowsWithoutVector: 0 });
        expect(report!.rebuilt).toBeUndefined();
        expect(report!.rowsEmbedded).toBeGreaterThan(0);
        expect(await labelOf(rebuiltTable)).toBe(LABEL_3);
        const grown = await counts(rebuiltTable);
        expect(grown.total).toBe(before.total + report!.rowsEmbedded);
        expect(grown.embedded).toBe(grown.texts);
        const [oldVectors] = await db.query(
          `SELECT COUNT(*) AS n FROM ${warehouse.ref(rebuiltTable)} WHERE ${warehouse.hasLength('text_embedding', 6)}`
        );
        expect(Number(Object.values(oldVectors!)[0])).toBe(grown.total);
      } finally {
        writeResource('full_refresh');
        fs.rmSync(path.join(projectRoot, 'data', 'docs', 'returns.md'), { force: true });
      }
    }, 600_000);

    it('a full refresh that rebuilds an unlabelled column of a few hundred rows batches its texts', async () => {
      const many = `${prefix}_many_`;
      const manyTable = `${many}docs__chunks`;
      fs.mkdirSync(path.join(projectRoot, 'data', 'many'), { recursive: true });
      // One file with many sections, so the extractor sends them in one batch.
      const sections = Array.from(
        { length: 300 },
        (_, index) =>
          `## Rule ${index}\n\nKennel rule number ${index} applies on weekdays. ${'Staff check the gate twice. '.repeat(100)}\n`
      );
      fs.writeFileSync(
        path.join(projectRoot, 'data', 'many', 'rules.md'),
        `# Rules\n\n${sections.join('\n')}`
      );
      writeResource('full_refresh', 'many/*.md');
      try {
        await run(many);
        expect(await labelOf(manyTable)).toBeNull();
        const before = await counts(manyTable);
        expect(before.texts).toBeGreaterThanOrEqual(200);

        const result = await run(many, instruct(manyTable));
        expect(result.vectorColumns![0]).toMatchObject({
          label: 'written',
          rebuilt: 'label_missing',
        });
        expect(await labelOf(manyTable)).toBe(LABEL_1);
        const after = await counts(manyTable);
        expect(after.embedded).toBe(after.texts);
        expect(after.texts).toBe(before.texts);
        const rebuildRequests = host.requests.filter((request) => request.inputs > 0).length;
        // The same rows into a new column are the reference. The rebuild sends one more
        // request, for the test text.
        const fresh = `${prefix}_manyn_`;
        await run(fresh, instruct(`${fresh}docs__chunks`));
        const normalRequests = host.requests.filter((request) => request.inputs > 0).length;
        expect({ rebuildRequests, normalRequests }).toEqual({
          rebuildRequests: normalRequests + 1,
          normalRequests,
        });
      } finally {
        writeResource('full_refresh');
        fs.rmSync(path.join(projectRoot, 'data', 'many'), { recursive: true, force: true });
      }
    }, 600_000);

    it('a full refresh rebuilds a column labelled with another model, and drops a comment people wrote', async () => {
      const mixed = `${prefix}_mixed_`;
      const mixedTable = `${mixed}docs__chunks`;
      await run(mixed, instruct(mixedTable));
      expect(await labelOf(mixedTable)).toBe(LABEL_1);
      const swapped = await run(mixed, instruct(mixedTable, 'acme/embed-2'));
      expect(swapped.vectorColumns).toEqual([
        expect.objectContaining({
          model: 'acme/embed-2',
          label: 'written',
          nullReason: null,
          rebuilt: 'model_mismatch',
        }),
      ]);
      expect(await labelOf(mixedTable)).toBe('dogsled-embed v1: model=acme/embed-2, dims=4');
      expect(
        host.requests
          .filter((request) => request.inputs > 0)
          .every((r) => r.model === 'acme/embed-2')
      ).toBe(true);

      await db.query(warehouse.commentOn(mixedTable, 'text_embedding', 'Written by the data team'));
      const noted = await run(mixed, instruct(mixedTable, 'acme/embed-2'));
      expect(noted.vectorColumns).toEqual([
        expect.objectContaining({ label: 'written', nullReason: null, rebuilt: 'foreign_comment' }),
      ]);
      expect(await labelOf(mixedTable)).toBe('dogsled-embed v1: model=acme/embed-2, dims=4');
      const loaded = await counts(mixedTable);
      expect(loaded.embedded).toBe(loaded.texts);
    }, 600_000);

    it('a full refresh with a model the host cannot use stops and leaves the table untouched', async () => {
      const kept = `${prefix}_kept_`;
      const keptTable = `${kept}docs__chunks`;
      // A column from before labels, with vectors, and one that has a label.
      await run(kept);
      const before = await counts(keptTable);
      expect(before.embedded).toBeGreaterThan(0);
      host.available.delete('acme/embed-3');
      try {
        const refused = await attempt(kept, instruct(keptTable, 'acme/embed-3', {}, 6));
        // The embed stage stops with exit code 1, before it writes the stream's SCHEMA.
        expect(refused.status).toBe('failure');
        expect(refused.exitCode).toBe(1);
        expect(await labelOf(keptTable)).toBeNull();
        expect(await counts(keptTable)).toEqual(before);
        const [length] = await db.query(
          `SELECT COUNT(*) AS n FROM ${warehouse.ref(keptTable)} WHERE ${warehouse.hasLength('text_embedding', 4)}`
        );
        expect(Number(Object.values(length!)[0])).toBe(before.texts);
      } finally {
        host.available.add('acme/embed-3');
      }

      // The same for a column whose label matches: a full refresh would empty its table.
      await run(kept, instruct(keptTable));
      expect(await labelOf(keptTable)).toBe(LABEL_1);
      host.available.delete('acme/embed-1');
      try {
        const refused = await attempt(kept, instruct(keptTable));
        expect(refused.status).toBe('failure');
        expect(refused.exitCode).toBe(1);
        expect(await labelOf(keptTable)).toBe(LABEL_1);
        expect(await counts(keptTable)).toEqual(before);
      } finally {
        host.available.add('acme/embed-1');
      }
    }, 600_000);

    it('moves a column through its working column, and the next full refresh load finishes it', async () => {
      const moved = `${prefix}_moved_`;
      const movedTable = `${moved}docs__chunks`;
      const LABEL_2 = 'dogsled-embed v1: model=acme/embed-2, dims=4';
      const moveTo = (from: string, to: string): Partial<RunProjectPipelineOptions> => ({
        vectorColumns: {
          columns: [
            {
              table: movedTable,
              column: 'text_embedding',
              model: from,
              dimensions: 4,
              move: { model: to, dimensions: 4, path: 'fill' },
            },
          ],
        },
      });
      await run(moved, instruct(movedTable));

      // An incremental read appends, so the move starts: the working column takes the target
      // model's vectors and the column keeps its own.
      writeResource('incremental_append');
      const started = await run(moved, moveTo('acme/embed-1', 'acme/embed-2')).catch(
        (error: unknown) => {
          writeResource('full_refresh');
          throw error;
        }
      );
      expect(started.vectorColumns).toEqual([
        expect.objectContaining({
          model: 'acme/embed-1',
          label: 'matched',
          rowsEmbedded: 0,
          nullReason: 'moving',
          move: expect.objectContaining({
            kind: 'fill',
            phase: 'started',
            needsFullRefresh: true,
            targetNullReason: null,
          }),
        }),
      ]);
      expect(started.vectorColumns![0]!.move!.charactersUsed).toBeGreaterThan(0);
      const startedInputs = host.requests.filter((request) => request.inputs > 0);
      expect(startedInputs.length).toBeGreaterThan(0);
      expect(startedInputs.every((request) => request.model === 'acme/embed-2')).toBe(true);
      expect(await labelOf(movedTable)).toBe(LABEL_1);
      expect(await labelOf(movedTable, 'text_embedding__next')).toBe(LABEL_2);
      const next = await counts(movedTable, 'text_embedding__next');
      expect(next.embedded).toBe(next.texts);

      // A run with fullRefresh loads the table as a full refresh, so the move finishes.
      const finished = await run(moved, {
        ...moveTo('acme/embed-1', 'acme/embed-2'),
        fullRefresh: true,
      }).finally(() => writeResource('full_refresh'));
      expect(finished.vectorColumns).toEqual([
        expect.objectContaining({
          model: 'acme/embed-2',
          label: 'written',
          nullReason: null,
          move: expect.objectContaining({
            kind: 'full_refresh',
            phase: 'ready',
            needsFullRefresh: false,
          }),
        }),
      ]);
      expect(finished.vectorColumns![0]!.move!.charactersUsed).toBeGreaterThan(0);
      // Only the target model embeds; the current one gets a handshake without inputs.
      const withInputs = host.requests.filter((request) => request.inputs > 0);
      expect(withInputs.length).toBeGreaterThan(0);
      expect(withInputs.every((request) => request.model === 'acme/embed-2')).toBe(true);
      expect(await labelOf(movedTable)).toBe(LABEL_2);
      expect(await labelOf(movedTable, 'text_embedding__next')).toBeNull();
      const loaded = await counts(movedTable);
      expect(loaded.embedded).toBe(loaded.texts);

      // The resource reads every file each run, so its load is a full refresh: a move finishes
      // in its next run without fullRefresh.
      const back = await run(moved, moveTo('acme/embed-2', 'acme/embed-1'));
      expect(back.vectorColumns).toEqual([
        expect.objectContaining({
          model: 'acme/embed-1',
          label: 'written',
          move: expect.objectContaining({ kind: 'full_refresh', phase: 'ready' }),
        }),
      ]);
      expect(await labelOf(movedTable)).toBe(LABEL_1);
      expect((await counts(movedTable)).embedded).toBe(loaded.texts);
    }, 600_000);
  });
});
