import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/runtime/workspace.js', () => ({
  resolveCliInvocation: vi.fn((target: string, _metaUrl: string, args: string[]) => ({
    command: `${target}-cli`,
    args,
  })),
}));

import {
  buildVectorRequest,
  validateVectorColumnsOptions,
  type VectorColumnsOptions,
} from '../../../src/commands/pipeline-vector-columns.js';
import {
  HOST_EMBEDDING_TOKEN_ENV,
  HOST_EMBEDDING_URL_ENV,
  runProjectPipeline,
  type RunProjectPipelineOptions,
} from '../../../src/pipeline/index.js';

const HOST_ENV = {
  [HOST_EMBEDDING_URL_ENV]: 'https://host.example/embed',
  [HOST_EMBEDDING_TOKEN_ENV]: 'synthetic-host-token',
};

const PLAN = {
  formatVersion: 1,
  columns: [
    {
      stream: 'docs__chunks',
      table: 'kb__docs__chunks',
      column: 'text_embedding',
      sourceColumn: 'text',
      model: 'acme/embed-1',
      dimensions: 3,
      label: 'written',
      foundLabel: null,
      requestedModel: 'acme/embed-2',
      foreignComment: false,
      columnDimensions: null,
    },
  ],
};

const REPORT = {
  stream: 'docs__chunks',
  table: 'kb__docs__chunks',
  column: 'text_embedding',
  sourceColumn: 'text',
  model: 'acme/embed-1',
  dimensions: 3,
  label: 'written',
  foundLabel: null,
  requestedModel: 'acme/embed-2',
  rowsEmbedded: 2,
  rowsRefused: 0,
  rowsWithoutVector: 0,
  nullReason: null,
  charactersEmbedded: 40,
};

interface Child {
  stage: string;
  args: readonly string[];
  request?: unknown;
  plan?: unknown;
}

const tempDirs: string[] = [];

beforeEach(() => {
  for (const name of [HOST_EMBEDDING_URL_ENV, HOST_EMBEDDING_TOKEN_ENV, 'DOGSLED_EMBED_STUB']) {
    vi.stubEnv(name, undefined);
  }
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeProject(embed: string | undefined, destinations = ['one']): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-vector-columns-'));
  tempDirs.push(root);
  const write = (file: string, body: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  };
  write(
    'integrations/files.yml',
    `spec_version: '1'
type: integration
name: files
source_type: local
connection:
  base_directory: data
auth:
  type: none
`
  );
  write(
    'resources/files/docs.yml',
    `spec_version: '1'
type: resource
name: docs
integration: files
source:
  path: docs/*.md
  format: document
replication:
  method: full_refresh
output:
  document_id: { type: string }
`
  );
  write(
    'dogsled.yml',
    `destinations:
${destinations.map((name) => `  ${name}: { type: duckdb, db_path: ./${name}.duckdb }`).join('\n')}
pipelines:
  documents:
    schedule: manual
    source: files
    table_prefix: kb__
    ${destinations.length > 1 ? `destinations: [${destinations.join(', ')}]` : `destination: ${destinations[0]}`}
    resources: [docs]
${embed ? `    embed:\n      ${embed}\n      streams:\n        docs: [{ field: text }]\n` : ''}`
  );
  return root;
}

/** Children that succeed. The plan child prints `planOutput`; the embed child logs a report. */
function fakeSpawn(planOutput = JSON.stringify(PLAN), planExit = 0, planStderr = '') {
  const children: Child[] = [];
  const spawn = vi.fn(
    (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
      const stage = args[0] === 'vector-labels' ? 'vector-labels' : command.replace('-cli', '');
      const after = (flag: string) => {
        const index = args.indexOf(flag);
        return index === -1 ? undefined : JSON.parse(fs.readFileSync(args[index + 1]!, 'utf8'));
      };
      children.push({
        stage,
        args: [...args],
        ...(stage === 'vector-labels' ? { request: after('--vector-request') } : {}),
        ...(args.includes('--vector-plan') ? { plan: after('--vector-plan') } : {}),
      });
      const child = new EventEmitter() as ChildProcess;
      const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
      Object.assign(child, { stdin, stdout, stderr, kill: () => true });
      const finish = (): void => {
        if (stage === 'vector-labels') {
          stdout.write(`${planOutput}\n`);
          if (planStderr) stderr.write(`${planStderr}\n`);
        }
        if (stage === 'embed' && args.includes('--vector-plan')) {
          stderr.write(
            `${JSON.stringify({
              _v: 1,
              type: 'LOG',
              level: 'info',
              message: 'Vector column "text_embedding" uses model "acme/embed-1"',
              time: '2026-12-01T00:00:00.000Z',
              event: 'embedding.vector_column',
              attributes: REPORT,
            })}\n`
          );
        }
        stdout.end();
        stderr.end();
        setImmediate(() => child.emit('close', stage === 'vector-labels' ? planExit : 0, null));
      };
      stdin.resume();
      if (Array.isArray(options.stdio) && options.stdio[0] === 'ignore') setImmediate(finish);
      else stdin.on('end', finish);
      return child;
    }
  );
  return { spawn, children };
}

async function run(
  projectRoot: string,
  options: Partial<RunProjectPipelineOptions> = {},
  spawned = fakeSpawn()
) {
  const result = await runProjectPipeline(
    { projectRoot, pipelineName: 'documents', quiet: true, env: HOST_ENV, ...options },
    { spawn: spawned.spawn }
  );
  return { result, children: spawned.children };
}

const INSTRUCTION = {
  table: 'kb__docs__chunks',
  column: 'text_embedding',
  model: 'acme/embed-1',
  dimensions: 3,
};
const LABELS: VectorColumnsOptions = { columns: [INSTRUCTION] };

describe('a run with vector column instructions', () => {
  it('reads the labels in the loader before the embed stage and hands both stages the plan', async () => {
    const { result, children } = await run(
      makeProject('provider: host\n      model: acme/embed-2'),
      { vectorColumns: { columns: [{ ...INSTRUCTION, adopt: true }] } }
    );
    expect(result).toMatchObject({ exitCode: 0, status: 'success' });
    expect(children.map((child) => child.stage)).toEqual([
      'vector-labels',
      'extract',
      'embed',
      'load',
    ]);
    const [plan, , embed, load] = children;
    expect(plan!.request).toEqual({
      formatVersion: 1,
      // A document source embeds its chunks.
      columns: [{ stream: 'docs__chunks', column: 'text_embedding', sourceColumn: 'text' }],
      instructions: [{ ...INSTRUCTION, adopt: true }],
      requestedModel: 'acme/embed-2',
    });
    // The label read takes the same destination options as the run's load.
    expect(plan!.args.slice(1, plan!.args.indexOf('--vector-request'))).toEqual(
      load!.args.slice(1, load!.args.indexOf('--vector-plan'))
    );
    expect(embed!.plan).toEqual(PLAN);
    expect(load!.plan).toEqual(PLAN);
    expect(result.vectorColumns).toEqual([REPORT]);
  });

  it('fails before any stage starts when the label read fails, with the loader error', async () => {
    const error = JSON.stringify({
      level: 'error',
      message: 'Vector column labels need a snowflake, bigquery, postgres destination',
    });
    const { result, children } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn('', 2, error)
    );
    expect(result).toMatchObject({ status: 'failure' });
    expect(children.map((child) => child.stage)).toEqual(['vector-labels']);
    expect(JSON.stringify(result.errors)).toContain('Reading the vector column labels failed');
  });

  it('stops the label read when the run is cancelled, before any other stage', async () => {
    const controller = new AbortController();
    const kills: string[] = [];
    const stages: string[] = [];
    const spawn = vi.fn((command: string, args: readonly string[]): ChildProcess => {
      stages.push(args[0] === 'vector-labels' ? 'vector-labels' : command);
      const child = new EventEmitter() as ChildProcess;
      Object.assign(child, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        killed: false,
        kill: (signal: NodeJS.Signals) => {
          kills.push(signal);
          Object.assign(child, { killed: true });
          setImmediate(() => child.emit('close', null, signal));
          return true;
        },
      });
      return child;
    });
    const promise = runProjectPipeline(
      {
        projectRoot: makeProject('provider: host'),
        pipelineName: 'documents',
        quiet: true,
        env: HOST_ENV,
        vectorColumns: LABELS,
        signal: controller.signal,
      },
      { spawn }
    );
    await vi.waitFor(() => expect(stages).toEqual(['vector-labels']));
    controller.abort();
    const result = await promise.catch((error: unknown) => error);
    expect(kills[0]).toBe('SIGTERM');
    expect(stages).toEqual(['vector-labels']);
    expect(result).toMatchObject({ status: 'cancelled' });
  });

  it('fails when the label read prints no valid plan', async () => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn('{"formatVersion":1}')
    );
    expect(JSON.stringify(result.errors)).toContain('The vector column plan is not valid.');
  });

  it('refuses several destinations and staged mode', async () => {
    const refused = {
      exitCode: 2,
      message: 'Vector column instructions support one destination and no staged mode.',
    };
    const several = fakeSpawn();
    await expect(
      run(makeProject('provider: host', ['one', 'two']), { vectorColumns: LABELS }, several)
    ).rejects.toMatchObject(refused);
    const staged = fakeSpawn();
    await expect(
      run(
        makeProject('provider: host'),
        { vectorColumns: LABELS, staged: { dir: '/nonexistent', attempt: 'a1' } as never },
        staged
      )
    ).rejects.toMatchObject(refused);
    expect([...several.children, ...staged.children]).toEqual([]);
  });
});

describe('a run without vector column instructions', () => {
  it.each([
    ['no option', 'provider: host', undefined],
    [
      'another provider',
      'provider: openai\n      model: text-embedding-3-small\n      api_key: $OPENAI_API_KEY',
      LABELS,
    ],
    ['no embed block', undefined, LABELS],
  ])('plans nothing and passes no plan with %s', async (_case, embed, vectorColumns) => {
    const { result, children } = await run(makeProject(embed), {
      ...(vectorColumns ? { vectorColumns } : {}),
      env: { ...HOST_ENV, OPENAI_API_KEY: 'synthetic-key' },
      declaredEnvNames: ['OPENAI_API_KEY'],
    });
    expect(result.exitCode).toBe(0);
    expect(children.some((child) => child.stage === 'vector-labels')).toBe(false);
    expect(children.some((child) => child.args.includes('--vector-plan'))).toBe(false);
    expect(result).not.toHaveProperty('vectorColumns');
  });
});

describe('the vectorColumns option', () => {
  it.each([
    [{}, 'vectorColumns.columns must be a list of instructions.'],
    [{ columns: [], extra: 1 }, 'vectorColumns has no option "extra".'],
    [{ columns: [{ ...INSTRUCTION, model: '' }] }, 'vectorColumns.columns[0].model is not valid'],
    [
      { columns: [{ ...INSTRUCTION, model: 'line\nbreak' }] },
      'vectorColumns.columns[0].model is not valid',
    ],
    [
      { columns: [{ ...INSTRUCTION, dimensions: 0 }] },
      'vectorColumns.columns[0].dimensions is not valid',
    ],
    [
      { columns: [{ ...INSTRUCTION, adopt: 'yes' }] },
      'vectorColumns.columns[0].adopt is not valid',
    ],
    [{ columns: [{ ...INSTRUCTION, extra: 1 }] }, 'vectorColumns.columns[0] is not valid'],
    [
      { columns: [INSTRUCTION, INSTRUCTION] },
      'names column "text_embedding" of table "kb__docs__chunks" twice',
    ],
  ])('refuses %j', (value, message) => {
    expect(() => validateVectorColumnsOptions(value as unknown as VectorColumnsOptions)).toThrow(
      message
    );
  });

  it('names each embedded column with its source column', () => {
    expect(
      buildVectorRequest(
        {
          provider: 'host',
          streams: { docs: [{ field: 'text' }, { field: 'title', as: 'title_vec' }] },
        } as never,
        { columns: [INSTRUCTION] }
      )
    ).toEqual({
      formatVersion: 1,
      columns: [
        { stream: 'docs', column: 'text_embedding', sourceColumn: 'text' },
        { stream: 'docs', column: 'title_vec', sourceColumn: 'title' },
      ],
      instructions: [INSTRUCTION],
      requestedModel: null,
    });
  });
});
