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
  planRunVectorColumns,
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

interface ProjectShape {
  destinations?: string[];
  /** Name a single destination in a `destinations:` list. */
  asList?: boolean;
  /** Document Resources of the pipeline, each embedded unless `streams` says otherwise. */
  resources?: string[];
  /** The embed block's `streams` entries, one YAML line each. */
  streams?: string[];
}

function makeProject(
  embed: string | undefined,
  {
    destinations = ['one'],
    asList = false,
    resources = ['docs'],
    streams = resources.map((name) => `${name}: [{ field: text }]`),
  }: ProjectShape = {}
): string {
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
  for (const name of resources) {
    write(
      `resources/files/${name}.yml`,
      `spec_version: '1'
type: resource
name: ${name}
integration: files
source:
  path: ${name}/*.md
  format: document
replication:
  method: full_refresh
output:
  document_id: { type: string }
`
    );
  }
  write(
    'dogsled.yml',
    `destinations:
${destinations.map((name) => `  ${name}: { type: duckdb, db_path: ./${name}.duckdb }`).join('\n')}
pipelines:
  documents:
    schedule: manual
    source: files
    table_prefix: kb__
    ${destinations.length > 1 || asList ? `destinations: [${destinations.join(', ')}]` : `destination: ${destinations[0]}`}
    resources: [${resources.join(', ')}]
${embed ? `    embed:\n      ${embed}\n      streams:\n${streams.map((line) => `        ${line}\n`).join('')}` : ''}`
  );
  return root;
}

const logLine = (event: string, attributes: unknown) =>
  JSON.stringify({
    _v: 1,
    type: 'LOG',
    level: 'info',
    message: event,
    time: '2026-12-01T00:00:00.000Z',
    event,
    attributes,
  });
const REPORT_LINE = logLine('embedding.vector_column', REPORT);
const PREPARED_LINE = logLine('embedding.vector_column_prepared', {
  table: 'kb__docs__chunks',
  column: 'text_embedding',
});

interface ChildLines {
  extract?: string[];
  embed?: string[];
  load?: string[];
  loadExit?: number;
  embedExit?: number;
  extractExit?: number;
}

/**
 * Children that succeed. The plan child prints `planOutput`; with a plan, the embed child logs
 * a report and the load child confirms the column, unless `lines` says otherwise.
 */
function fakeSpawn(
  planOutput = JSON.stringify(PLAN),
  planExit = 0,
  planStderr = '',
  lines: ChildLines = {}
) {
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
      Object.assign(child, {
        stdin,
        stdout,
        stderr,
        killed: false,
        kill: () => {
          Object.assign(child, { killed: true });
          return true;
        },
      });
      const finish = (): void => {
        if (stage === 'vector-labels') {
          stdout.write(`${planOutput}\n`);
          if (planStderr) stderr.write(`${planStderr}\n`);
        }
        const planned = args.includes('--vector-plan');
        const written =
          stage === 'embed'
            ? (lines.embed ?? (planned ? [REPORT_LINE] : []))
            : stage === 'load'
              ? (lines.load ?? (planned ? [PREPARED_LINE] : []))
              : stage === 'extract'
                ? (lines.extract ?? [])
                : [];
        for (const line of written) stderr.write(`${line}\n`);
        stdout.end();
        stderr.end();
        const exit =
          stage === 'vector-labels'
            ? planExit
            : stage === 'load'
              ? (lines.loadExit ?? 0)
              : stage === 'embed'
                ? (lines.embedExit ?? 0)
                : stage === 'extract'
                  ? (lines.extractExit ?? 0)
                  : 0;
        setImmediate(() => child.emit('close', exit, null));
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

  it('stops a label read that prints more than a plan', async () => {
    const { result, children } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn('x'.repeat(5 * 1024 * 1024))
    );
    expect(result).toMatchObject({ status: 'failure' });
    expect(children.map((child) => child.stage)).toEqual(['vector-labels']);
    expect(JSON.stringify(result.errors)).toContain('printed more than a plan');
  });

  it('stops a label read that writes a log line that is too long, even a finished one', async () => {
    const root = makeProject('provider: host');
    const logFile = path.join(root, 'run.log');
    const { result, children } = await run(
      root,
      { vectorColumns: LABELS, logFile, quiet: false },
      // One chunk that ends the long line.
      fakeSpawn(undefined, 0, 'x'.repeat(100 * 1024))
    );
    expect(result).toMatchObject({ status: 'failure' });
    expect(children.map((child) => child.stage)).toEqual(['vector-labels']);
    expect(JSON.stringify(result.errors)).toContain('wrote a log line that is too long');
    expect(fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '').not.toContain('xxxx');
  });

  it('writes the log lines of the label read to the log file, redacted', async () => {
    const root = makeProject('provider: host');
    const logFile = path.join(root, 'run.log');
    const line = JSON.stringify({
      _v: 1,
      type: 'LOG',
      level: 'info',
      message: 'label read with synthetic-host-token',
      time: '2026-12-01T00:00:00.000Z',
    });
    await run(
      root,
      { vectorColumns: LABELS, logFile, quiet: false },
      fakeSpawn(undefined, 0, line)
    );
    // The run ends the log file without waiting for it.
    await vi.waitFor(() => expect(fs.readFileSync(logFile, 'utf8')).toContain('label read with'));
    expect(fs.readFileSync(logFile, 'utf8')).not.toContain('synthetic-host-token');
  });

  it('redacts secrets in the error of a report that cannot be trusted', async () => {
    const token = 'kb__docs__chunks';
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS, env: { ...HOST_ENV, [HOST_EMBEDDING_TOKEN_ENV]: token } },
      fakeSpawn(undefined, 0, '', { embed: [REPORT_LINE, REPORT_LINE] })
    );
    expect(JSON.stringify(result.errors)).toContain('is reported twice');
    expect(JSON.stringify(result.errors)).not.toContain(token);
  });

  it('fails when the label read prints no valid plan', async () => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn('{"formatVersion":1}')
    );
    expect(JSON.stringify(result.errors)).toContain('The vector column plan is not valid.');
  });

  it('plans and reports only the columns of the Resources a run selects', async () => {
    const project = makeProject('provider: host', { resources: ['docs', 'notes'] });
    const instructions = {
      columns: [INSTRUCTION, { ...INSTRUCTION, table: 'kb__notes__chunks' }],
    };
    const column = (stream: string) => ({ stream, column: 'text_embedding', sourceColumn: 'text' });
    const all = await run(project, { vectorColumns: instructions });
    expect((all.children[0]!.request as { columns: unknown[] }).columns).toEqual([
      column('docs__chunks'),
      column('notes__chunks'),
    ]);
    // Instructions for the columns of Resources the run doesn't load are ignored.
    const subset = await run(project, { vectorColumns: instructions, resources: ['docs'] });
    expect((subset.children[0]!.request as { columns: unknown[] }).columns).toEqual([
      column('docs__chunks'),
    ]);
    expect(subset.result.vectorColumns).toEqual([REPORT]);
  });

  it('plans the columns of every stream a selected document Resource sends', async () => {
    const project = makeProject('provider: host', {
      resources: ['docs', 'notes'],
      streams: ['docs: [{ field: text }]', 'docs__documents: [{ field: document_id }]'],
    });
    const { result, children } = await run(project, {
      vectorColumns: {
        columns: [INSTRUCTION, { ...INSTRUCTION, table: 'kb__docs__documents' }],
      },
      resources: ['docs'],
    });
    expect(result.errors).toEqual([]);
    expect((children[0]!.request as { columns: unknown[] }).columns).toEqual([
      { stream: 'docs__chunks', column: 'text_embedding', sourceColumn: 'text' },
      { stream: 'docs__documents', column: 'document_id_embedding', sourceColumn: 'document_id' },
    ]);
  });

  it('plans a document resource named by its path under the streams its own name gives', async () => {
    const project = makeProject('provider: host');
    fs.mkdirSync(path.join(project, 'resources/files/kb'));
    fs.renameSync(
      path.join(project, 'resources/files/docs.yml'),
      path.join(project, 'resources/files/kb/docs.yml')
    );
    const config = path.join(project, 'dogsled.yml');
    fs.writeFileSync(
      config,
      fs.readFileSync(config, 'utf8').replace('resources: [docs]', 'resources: [kb/docs]')
    );
    const { result, children } = await run(project, { vectorColumns: LABELS });
    expect(result.errors).toEqual([]);
    expect((children[0]!.request as { columns: unknown[] }).columns).toEqual([
      { stream: 'docs__chunks', column: 'text_embedding', sourceColumn: 'text' },
    ]);
    expect(result.vectorColumns).toEqual([REPORT]);
  });

  it('plans no ACL stream for a document resource that captures no permissions', async () => {
    const project = makeProject('provider: host', {
      streams: ['docs: [{ field: text }]', 'docs__acl: [{ field: principal }]'],
    });
    const resource = path.join(project, 'resources/files/docs.yml');
    fs.writeFileSync(
      resource,
      fs
        .readFileSync(resource, 'utf8')
        .replace('  format: document\n', '  format: document\n  permissions: { capture: false }\n')
    );
    const { result, children } = await run(project, { vectorColumns: LABELS });
    expect(result.errors).toEqual([]);
    expect((children[0]!.request as { columns: unknown[] }).columns).toEqual([
      { stream: 'docs__chunks', column: 'text_embedding', sourceColumn: 'text' },
    ]);
  });

  it('refuses to plan without the streams that the run loads', async () => {
    const spawn = vi.fn();
    await expect(
      planRunVectorColumns({
        embed: { provider: 'host', streams: { docs__chunks: [{ field: 'text' }] } } as never,
        options: LABELS,
        streams: undefined,
        loadArgs: ['run'],
        loadEnv: {},
        folder: os.tmpdir(),
        metaUrl: import.meta.url,
        cwd: os.tmpdir(),
        dependencies: { spawn } as never,
      })
    ).rejects.toMatchObject({
      exitCode: 2,
      message: 'Vector column instructions need the streams that the run loads. Nothing was run.',
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('treats a destinations list of one like a destination', async () => {
    const { result, children } = await run(makeProject('provider: host', { asList: true }), {
      vectorColumns: LABELS,
    });
    expect(result).toMatchObject({ exitCode: 0, status: 'success' });
    expect(children.map((child) => child.stage)).toEqual([
      'vector-labels',
      'extract',
      'embed',
      'load',
    ]);
    expect(result.vectorColumns).toEqual([REPORT]);
  });

  it('reports no columns when the load fails', async () => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn(undefined, 0, '', { loadExit: 1 })
    );
    expect(result.status).toBe('failure');
    expect(result).not.toHaveProperty('vectorColumns');
  });

  it('leaves out a planned column whose table the load did not prepare', async () => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn(undefined, 0, '', { load: [] })
    );
    expect(result).toMatchObject({ exitCode: 0, status: 'success', vectorColumns: [] });
  });

  it.each([
    ['only another stage reports', { extract: [REPORT_LINE], embed: [] }, 'has no report'],
    [
      'a report is not valid',
      { embed: [logLine('embedding.vector_column', { ...REPORT, rowsEmbedded: -1 })] },
      'a vector column report from the embed stage is not valid',
    ],
    ['a column is reported twice', { embed: [REPORT_LINE, REPORT_LINE] }, 'is reported twice'],
    [
      'a report differs from the plan',
      { embed: [logLine('embedding.vector_column', { ...REPORT, model: 'acme/other' })] },
      'differs from its plan',
    ],
    [
      'only another stage confirms',
      { embed: [REPORT_LINE], extract: [PREPARED_LINE], load: [] },
      undefined,
    ],
  ])('fails or omits the column when %s', async (_case, lines, problem) => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn(undefined, 0, '', lines)
    );
    if (problem === undefined) {
      expect(result).toMatchObject({ status: 'success', vectorColumns: [] });
      return;
    }
    expect(result).toMatchObject({ status: 'failure', exitCode: 1 });
    expect(result).not.toHaveProperty('vectorColumns');
    expect(JSON.stringify(result.errors)).toContain(`The vector column report can't be trusted: `);
    expect(JSON.stringify(result.errors)).toContain(problem);
  });

  it('refuses an embed block with another provider before anything runs', async () => {
    const spawned = fakeSpawn();
    await expect(
      run(
        makeProject(
          'provider: openai\n      model: text-embedding-3-small\n      api_key: $OPENAI_API_KEY'
        ),
        {
          vectorColumns: LABELS,
          env: { ...HOST_ENV, OPENAI_API_KEY: 'synthetic-key' },
          declaredEnvNames: ['OPENAI_API_KEY'],
        },
        spawned
      )
    ).rejects.toMatchObject({
      exitCode: 2,
      message:
        'Vector column instructions need an embed block with provider "host", but this pipeline embeds with provider "openai". Nothing was run.',
    });
    expect(spawned.children).toEqual([]);
  });

  it('refuses several destinations and staged mode', async () => {
    const refused = {
      exitCode: 2,
      message: 'Vector column instructions support one destination and no staged mode.',
    };
    const several = fakeSpawn();
    await expect(
      run(
        makeProject('provider: host', { destinations: ['one', 'two'] }),
        { vectorColumns: LABELS },
        several
      )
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

describe('a run with a moving vector column', () => {
  const MOVE = {
    kind: 'fill',
    currentModel: 'acme/embed-1',
    currentDimensions: 3,
    targetModel: 'acme/embed-2',
    targetDimensions: 4,
    phase: 'started',
    reason: null,
    needsFullRefresh: true,
    nextColumn: 'text_embedding__next',
    destinationStrategy: null,
    actions: [],
  };
  const BASE = {
    ...PLAN.columns[0]!,
    label: 'matched',
    requestedModel: null,
    move: MOVE,
    fullRefresh: {
      model: 'acme/embed-2',
      dimensions: 4,
      label: 'written',
      foundLabel: null,
      foreignComment: false,
      requestedModel: null,
      columnDimensions: null,
      move: {
        ...MOVE,
        kind: 'full_refresh',
        phase: 'ready',
        needsFullRefresh: false,
        actions: ['drop_column'],
      },
    },
  };
  const NEXT = {
    ...PLAN.columns[0]!,
    column: 'text_embedding__next',
    model: 'acme/embed-2',
    dimensions: 4,
    requestedModel: null,
    role: 'next',
    baseColumn: 'text_embedding',
    nextLabel: null,
  };
  const MOVE_PLAN = JSON.stringify({ formatVersion: 1, columns: [BASE, NEXT] });
  const baseReport = {
    ...REPORT,
    label: 'matched',
    requestedModel: null,
    rowsEmbedded: 0,
    rowsWithoutVector: 2,
    nullReason: 'moving',
    charactersEmbedded: 0,
  };
  const nextReport = {
    ...REPORT,
    column: 'text_embedding__next',
    model: 'acme/embed-2',
    dimensions: 4,
    requestedModel: null,
    charactersEmbedded: 40,
  };
  const prepared = (column: string, move?: unknown) =>
    logLine('embedding.vector_column_prepared', {
      table: 'kb__docs__chunks',
      column,
      ...(move ? { move } : {}),
    });
  const moving = {
    columns: [
      { ...INSTRUCTION, move: { model: 'acme/embed-2', dimensions: 4, path: 'fill' as const } },
    ],
  };

  it("reports the column with its move, counting its working column's characters", async () => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: moving },
      fakeSpawn(MOVE_PLAN, 0, '', {
        embed: [
          logLine('embedding.vector_column', baseReport),
          logLine('embedding.vector_column', nextReport),
        ],
        load: [
          prepared('text_embedding', {
            kind: 'fill',
            phase: 'started',
            reason: null,
            needsFullRefresh: true,
          }),
          prepared('text_embedding__next'),
        ],
      })
    );
    expect(result).toMatchObject({ exitCode: 0, status: 'success' });
    expect(result.vectorColumns).toEqual([
      {
        ...baseReport,
        move: {
          kind: 'fill',
          targetModel: 'acme/embed-2',
          targetDimensions: 4,
          phase: 'started',
          reason: null,
          needsFullRefresh: true,
          charactersUsed: 40,
          targetNullReason: null,
          targetRowsRefused: 0,
          targetRowsWithoutVector: 0,
        },
      },
    ]);
  });

  it("reports the target model's failures in the working column", async () => {
    const refused = {
      ...nextReport,
      rowsEmbedded: 0,
      rowsWithoutVector: 2,
      nullReason: 'model_unavailable',
      charactersEmbedded: 0,
    };
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: moving },
      fakeSpawn(MOVE_PLAN, 0, '', {
        embed: [
          logLine('embedding.vector_column', baseReport),
          logLine('embedding.vector_column', refused),
        ],
        load: [
          prepared('text_embedding', {
            kind: 'fill',
            phase: 'started',
            reason: null,
            needsFullRefresh: true,
          }),
          prepared('text_embedding__next'),
        ],
      })
    );
    expect(result.vectorColumns).toEqual([
      expect.objectContaining({
        nullReason: 'moving',
        move: expect.objectContaining({
          phase: 'started',
          charactersUsed: 0,
          targetNullReason: 'model_unavailable',
          targetRowsRefused: 0,
          targetRowsWithoutVector: 2,
        }),
      }),
    ]);
  });

  it('reports a load that is a full refresh by its decision for one', async () => {
    const finished = {
      ...REPORT,
      model: 'acme/embed-2',
      dimensions: 4,
      label: 'written',
      requestedModel: null,
      rowsRefused: 1,
      charactersEmbedded: 30,
    };
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: moving },
      fakeSpawn(MOVE_PLAN, 0, '', {
        embed: [logLine('embedding.vector_column', finished)],
        load: [
          prepared('text_embedding', {
            kind: 'full_refresh',
            phase: 'ready',
            reason: null,
            needsFullRefresh: false,
          }),
        ],
      })
    );
    expect(result).toMatchObject({ exitCode: 0, status: 'success' });
    expect(result.vectorColumns).toEqual([
      {
        ...finished,
        move: {
          kind: 'full_refresh',
          targetModel: 'acme/embed-2',
          targetDimensions: 4,
          phase: 'ready',
          reason: null,
          needsFullRefresh: false,
          charactersUsed: 30,
          targetNullReason: null,
          targetRowsRefused: 1,
          targetRowsWithoutVector: 0,
        },
      },
    ]);
  });

  it('reports a move that the load found blocked by a keyless table', async () => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: moving },
      fakeSpawn(MOVE_PLAN, 0, '', {
        embed: [
          logLine('embedding.vector_column', {
            ...baseReport,
            rowsEmbedded: 2,
            rowsWithoutVector: 0,
            nullReason: null,
            charactersEmbedded: 40,
          }),
        ],
        load: [
          prepared('text_embedding', {
            kind: 'fill',
            phase: 'blocked',
            reason: null,
            needsFullRefresh: true,
          }),
        ],
      })
    );
    expect(result.vectorColumns).toEqual([
      expect.objectContaining({
        rowsEmbedded: 2,
        move: expect.objectContaining({
          phase: 'blocked',
          needsFullRefresh: true,
          charactersUsed: 0,
        }),
      }),
    ]);
  });

  it.each([
    [
      'the working column was embedded although the move is blocked',
      [baseReport, nextReport],
      { kind: 'fill', phase: 'blocked', reason: null, needsFullRefresh: true },
      'was embedded although its move keeps no working column',
    ],
    [
      'the working column was embedded in a full refresh',
      [
        { ...baseReport, model: 'acme/embed-2', dimensions: 4, label: 'written', nullReason: null },
        nextReport,
      ],
      { kind: 'full_refresh', phase: 'ready', reason: null, needsFullRefresh: false },
      'was embedded although its move keeps no working column',
    ],
    [
      'the column was embedded for the other decision',
      [baseReport, nextReport],
      { kind: 'full_refresh', phase: 'ready', reason: null, needsFullRefresh: false },
      'differs from its plan',
    ],
    [
      'the load reaches another phase than the plan',
      [baseReport, nextReport],
      { kind: 'fill', phase: 'ready', reason: null, needsFullRefresh: false },
      "the load's phase of column",
    ],
    [
      'the load confirms no move',
      [baseReport, nextReport],
      undefined,
      "the load's phase of column",
    ],
  ])('fails when %s', async (_case, reports, move, problem) => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: moving },
      fakeSpawn(MOVE_PLAN, 0, '', {
        embed: reports.map((report) => logLine('embedding.vector_column', report)),
        load: [prepared('text_embedding', move), prepared('text_embedding__next')],
      })
    );
    expect(result).toMatchObject({ status: 'failure', exitCode: 1 });
    expect(JSON.stringify(result.errors)).toContain(problem);
  });

  it("plans a full refresh from the load's own options", async () => {
    const { children } = await run(
      makeProject('provider: host'),
      { vectorColumns: moving, fullRefresh: true },
      fakeSpawn(MOVE_PLAN, 0, '', { embed: [], load: [] })
    );
    expect(children[0]!.stage).toBe('vector-labels');
    expect(children[0]!.args).toEqual(expect.arrayContaining(['--load-strategy', 'full_refresh']));
    expect(children[0]!.request).not.toHaveProperty('fullRefresh');
  });
});

/**
 * Stages that run until they are killed, like a real extractor blocked on its output. A stage
 * with `exit` ends on its own, after a short while, with that code.
 */
function runningStages(exits: Partial<Record<'extract' | 'embed' | 'load', number>>) {
  return vi.fn((command: string, args: readonly string[]): ChildProcess => {
    const stage = args[0] === 'vector-labels' ? 'vector-labels' : command.replace('-cli', '');
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, {
      stdin,
      stdout,
      stderr,
      exitCode: null,
      signalCode: null,
      killed: false,
      kill: (signal: NodeJS.Signals) => {
        Object.assign(child, { killed: true, signalCode: signal });
        setImmediate(() => child.emit('close', null, signal));
        return true;
      },
    });
    stdin.resume();
    if (stage === 'vector-labels') {
      setImmediate(() => {
        stdout.write(`${JSON.stringify(PLAN)}\n`);
        stdout.end();
        stderr.end();
        child.emit('close', 0, null);
      });
    } else if (stage !== 'extract' || exits.extract !== undefined) {
      const code = exits[stage as 'extract' | 'embed' | 'load'];
      if (code !== undefined) {
        setTimeout(() => {
          Object.assign(child, { exitCode: code });
          child.emit('close', code, null);
        }, 30);
      }
    }
    return child;
  });
}

describe('a run whose embed stage stops it', () => {
  const start = (
    exits: Parameters<typeof runningStages>[0],
    signal?: AbortSignal,
    spawn = runningStages(exits)
  ): Promise<Awaited<ReturnType<typeof runProjectPipeline>>> =>
    runProjectPipeline(
      {
        projectRoot: makeProject('provider: host'),
        pipelineName: 'documents',
        quiet: true,
        env: HOST_ENV,
        vectorColumns: LABELS,
        ...(signal ? { signal } : {}),
      },
      { spawn }
    );

  it("returns the embed stage's exit code, not the code of the extractor that it stopped", async () => {
    await expect(start({ embed: 1 })).resolves.toMatchObject({ exitCode: 1, status: 'failure' });
  });

  it('returns what it always did when the loader stops the stages', async () => {
    const result = await start({ load: 1 });
    expect(result.exitCode).not.toBe(0);
    // The embed stage was stopped by the loader's exit, so its stop is not the run's reason.
    expect(result.exitCode).toBe(143);
  });

  it('returns what it always did when the run is cancelled', async () => {
    const controller = new AbortController();
    const spawn = runningStages({});
    const promise = start({}, controller.signal, spawn);
    // Cancel only once the load stage has started.
    await vi.waitFor(() =>
      expect(spawn.mock.calls.map(([command]) => command.replace('-cli', ''))).toContain('load')
    );
    controller.abort();
    const result = await promise.catch((error: unknown) => error);
    expect(result).not.toMatchObject({ exitCode: 1 });
  });
});

describe('a run that rebuilds a vector column in a full refresh', () => {
  const REBUILD_PLAN = JSON.stringify({
    formatVersion: 1,
    columns: [
      {
        ...PLAN.columns[0]!,
        label: 'missing',
        requestedModel: null,
        destinationStrategy: null,
        fullRefresh: {
          model: 'acme/embed-1',
          dimensions: 3,
          label: 'written',
          foundLabel: null,
          foreignComment: false,
          requestedModel: null,
          columnDimensions: null,
          rebuilt: 'label_missing',
        },
      },
    ],
  });
  const rebuiltReport = { ...REPORT, requestedModel: null, rebuilt: 'label_missing' };
  const skippedReport = {
    ...REPORT,
    requestedModel: null,
    label: 'missing',
    rowsEmbedded: 0,
    rowsWithoutVector: 2,
    nullReason: 'label_missing',
    charactersEmbedded: 0,
  };
  const confirmed = (fullRefresh: boolean) =>
    logLine('embedding.vector_column_prepared', {
      table: 'kb__docs__chunks',
      column: 'text_embedding',
      fullRefresh,
    });

  it('reports the column as written, with why it was rebuilt', async () => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn(REBUILD_PLAN, 0, '', {
        embed: [logLine('embedding.vector_column', rebuiltReport)],
        load: [confirmed(true)],
      })
    );
    expect(result).toMatchObject({ exitCode: 0, status: 'success' });
    expect(result.vectorColumns).toEqual([rebuiltReport]);
  });

  it('reports a load that is no full refresh as it did before', async () => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn(REBUILD_PLAN, 0, '', {
        embed: [logLine('embedding.vector_column', skippedReport)],
        load: [confirmed(false)],
      })
    );
    expect(result).toMatchObject({ exitCode: 0, status: 'success' });
    expect(result.vectorColumns).toEqual([skippedReport]);
  });

  it.each([
    [
      'the embed stage rebuilt it but the load did not call it a full refresh',
      rebuiltReport,
      false,
    ],
    ['the embed stage did not rebuild it but the load did', skippedReport, true],
    ['the report names no rebuild', { ...rebuiltReport, rebuilt: undefined }, true],
  ] as const)('does not trust a report when %s', async (_case, report, fullRefresh) => {
    const { result } = await run(
      makeProject('provider: host'),
      { vectorColumns: LABELS },
      fakeSpawn(REBUILD_PLAN, 0, '', {
        embed: [logLine('embedding.vector_column', report)],
        load: [confirmed(fullRefresh)],
      })
    );
    expect(result.vectorColumns).toBeUndefined();
    expect(JSON.stringify(result)).toContain("can't be trusted");
  });
});

describe('a run without vector column instructions', () => {
  it.each([
    ['no option', 'provider: host', undefined],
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

  it('refuses a fill budget, which this version has no fill for', () => {
    const value = { columns: [INSTRUCTION], fill: { budgetSeconds: 60 } };
    expect(() => validateVectorColumnsOptions(value as unknown as VectorColumnsOptions)).toThrow(
      expect.objectContaining({ message: 'vectorColumns has no option "fill".', exitCode: 2 })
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
