import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { generateProjectManifest } from '../../../../src/manifest.js';
import {
  expandAuthoredModelPipelines,
  type DiscoveredModel,
  type ResolvedModelPipeline,
} from '../../../../src/runner/config/loader.js';
import {
  isModelSelector,
  resolveModelSelection,
} from '../../../../src/runner/config/model-selectors.js';
import { validateProjectPipelines } from '../../../../src/runner/config/project-resolver.js';
import { DogsledConfigSchema } from '../../../../src/runner/config/schema.js';
import { validateModelPipelineOrdering } from '../../../../src/runner/config/validate-model-ordering.js';
import { createValidationCatalog } from '../../../../src/validation.js';

const catalog = createValidationCatalog([]);

// stg_orders -> orders_daily -> orders_report; stg_users -> users_daily; `other_x` is on another connection.
const models = new Map<string, DiscoveredModel>([
  ['stg_orders', { connection: 'wh', materialization: 'view', refs: [], tags: ['hourly'] }],
  ['stg_users', { connection: 'wh', materialization: 'view', refs: [] }],
  [
    'orders_daily',
    { connection: 'wh', materialization: 'table', refs: ['stg_orders'], tags: ['daily'] },
  ],
  ['orders_report', { connection: 'wh', materialization: 'table', refs: ['orders_daily'] }],
  [
    'users_daily',
    { connection: 'wh', materialization: 'table', refs: ['stg_users'], tags: ['daily'] },
  ],
  ['other_x', { connection: 'other', materialization: 'table', refs: ['orders_daily'] }],
]);

function pipeline(
  name: string,
  list: string[],
  extra: Partial<ResolvedModelPipeline> = {}
): ResolvedModelPipeline {
  return {
    name,
    schedule: 'hourly',
    cron: '0 * * * *',
    trigger: 'schedule',
    connection: 'wh',
    models: list,
    enabled: true,
    ...extra,
  };
}

describe('isModelSelector', () => {
  it.each(['+a', 'a+', '+a+', 'tag:x', 'tag:x+', 'a,b'])('treats %s as a selector', (token) => {
    expect(isModelSelector(token)).toBe(true);
  });
  it.each(['a', 'stg_orders', 'Orders_Daily'])('treats %s as a plain name', (token) => {
    expect(isModelSelector(token)).toBe(false);
  });
});

describe('resolveModelSelection', () => {
  it('passes a plain list through verbatim in the authored order', () => {
    expect(resolveModelSelection(['users_daily', 'Stg_Orders'], 'wh', models)).toEqual({
      models: ['users_daily', 'Stg_Orders'],
      clipped: [],
    });
  });

  it('resolves each operator in topological order', () => {
    const resolve = (entry: string) => resolveModelSelection([entry], 'wh', models).models;
    expect(resolve('orders_daily')).toEqual(['orders_daily']);
    expect(resolve('+orders_daily')).toEqual(['stg_orders', 'orders_daily']);
    expect(resolve('orders_daily+')).toEqual(['orders_daily', 'orders_report']);
    expect(resolve('+orders_daily+')).toEqual(['stg_orders', 'orders_daily', 'orders_report']);
  });

  it('selects by tag and unions several selectors', () => {
    expect(resolveModelSelection(['tag:daily'], 'wh', models).models).toEqual([
      'orders_daily',
      'users_daily',
    ]);
    expect(resolveModelSelection(['tag:hourly+', 'users_daily'], 'wh', models).models).toEqual([
      'stg_orders',
      'orders_daily',
      'orders_report',
      'users_daily',
    ]);
  });

  it('matches names case-insensitively and tags case-sensitively', () => {
    expect(resolveModelSelection(['+ORDERS_DAILY'], 'wh', models).models).toEqual([
      'stg_orders',
      'orders_daily',
    ]);
    expect(resolveModelSelection(['tag:Daily'], 'wh', models).models).toEqual([]);
  });

  it('selects nothing for an unknown tag and throws for an unknown name', () => {
    expect(resolveModelSelection(['tag:nope'], 'wh', models)).toEqual({ models: [], clipped: [] });
    expect(() => resolveModelSelection(['+nope'], 'wh', models)).toThrow(
      /No models found matching: nope/
    );
  });

  it('rejects the reserved comma syntax with the grammar error', () => {
    expect(() => resolveModelSelection(['+a,b'], 'wh', models)).toThrow(/intersection selection/);
  });

  it('clips models on other connections and names them', () => {
    expect(resolveModelSelection(['orders_daily+'], 'wh', models)).toEqual({
      models: ['orders_daily', 'orders_report'],
      clipped: ['other_x'],
    });
  });

  it('is deterministic whatever order discovery returned the models in', () => {
    const reversed = new Map([...models].reverse());
    const first = resolveModelSelection(['+orders_report', 'tag:daily'], 'wh', models);
    expect(resolveModelSelection(['+orders_report', 'tag:daily'], 'wh', reversed)).toEqual(first);
    expect(resolveModelSelection(['+orders_report', 'tag:daily'], 'wh', models)).toEqual(first);
    expect(first.models).toEqual(['stg_orders', 'orders_daily', 'orders_report', 'users_daily']);
  });
});

describe('expandAuthoredModelPipelines with selectors', () => {
  it('expands a selector pipeline and builds nodes from the selected set', () => {
    const [expanded] = expandAuthoredModelPipelines([pipeline('daily', ['tag:daily+'])], models);
    expect(expanded?.models).toEqual(['orders_daily', 'orders_report', 'users_daily']);
    expect(expanded?.modelNodes).toEqual([
      { name: 'orders_daily', refs: [], tags: ['daily'] },
      { name: 'orders_report', refs: ['orders_daily'] },
      { name: 'users_daily', refs: [], tags: ['daily'] },
    ]);
  });

  it('leaves a plain list untouched', () => {
    const [expanded] = expandAuthoredModelPipelines(
      [pipeline('p', ['users_daily', 'stg_users'])],
      models
    );
    expect(expanded?.models).toEqual(['users_daily', 'stg_users']);
  });
});

describe('validateModelPipelineOrdering', () => {
  const expand = (pipelines: ResolvedModelPipeline[]) =>
    expandAuthoredModelPipelines(pipelines, models);

  const run = (pipelines: Array<ResolvedModelPipeline & { upstream?: string[] }>) => {
    const expanded = expand(pipelines).map((entry, index) => {
      const upstream = pipelines[index]?.upstream;
      return upstream === undefined ? entry : { ...entry, startAfter: upstream };
    });
    const errors: Array<{ path: string; message: string }> = [];
    const warnings: string[] = [];
    validateModelPipelineOrdering(expanded, models, errors, warnings);
    return { errors, warnings };
  };

  it('warns when pipelines read each other without start_after and nobody uses it', () => {
    const { errors, warnings } = run([
      pipeline('staging', ['stg_orders']),
      pipeline('marts', ['orders_daily']),
    ]);
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /^model_ref_pipeline_unordered: Pipeline "marts".*"orders_daily" refs "stg_orders"/
    );
  });

  it('is an error when either pipeline of the pair uses start_after', () => {
    const { errors, warnings } = run([
      pipeline('staging', ['stg_orders'], {}),
      { ...pipeline('marts', ['orders_daily']), upstream: ['elsewhere'] },
    ]);
    expect(warnings).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.path).toBe('dogsled.yml:pipelines.marts.start_after');
    const owner = run([
      { ...pipeline('staging', ['stg_orders']), upstream: [] },
      pipeline('marts', ['orders_daily']),
    ]);
    expect(owner.errors).toHaveLength(1);
  });

  it('accepts a direct or transitive start_after ancestor', () => {
    const direct = run([
      pipeline('staging', ['stg_orders']),
      { ...pipeline('marts', ['orders_daily']), upstream: ['staging'] },
    ]);
    expect(direct).toEqual({ errors: [], warnings: [] });
    const transitive = run([
      pipeline('staging', ['stg_orders']),
      { ...pipeline('marts', ['orders_daily']), upstream: ['staging'] },
      { ...pipeline('reports', ['orders_report']), upstream: ['marts'] },
    ]);
    expect(transitive).toEqual({ errors: [], warnings: [] });
  });

  it('ignores refs inside one pipeline, disabled pipelines and synthetic pipelines', () => {
    expect(run([pipeline('all', ['stg_orders', 'orders_daily', 'orders_report'])])).toEqual({
      errors: [],
      warnings: [],
    });
    expect(
      run([
        pipeline('staging', ['stg_orders'], { enabled: false }),
        pipeline('marts', ['orders_daily']),
      ])
    ).toEqual({ errors: [], warnings: [] });
    const [marts] = expandAuthoredModelPipelines([pipeline('marts', ['orders_daily'])], models);
    const synthetic = {
      ...expandAuthoredModelPipelines([pipeline('_models_default_wh', ['stg_orders'])], models)[0]!,
      synthetic: true,
    };
    const warnings: string[] = [];
    validateModelPipelineOrdering([marts!, synthetic], models, [], warnings);
    expect(warnings).toEqual([]);
  });
});

describe('model selectors in a project', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function model(name: string, source: string, tags: string[] = []): string {
    return `spec_version: '0.2'
type: model
name: ${name}
source:
  ref: ${source}
${tags.length > 0 ? `tags: [${tags.join(', ')}]\n` : ''}materialization:
  type: table
`;
  }

  function project(pipelines: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-model-selectors-'));
    dirs.push(root);
    const write = (file: string, body: string): void => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), body);
    };
    write('models/stg.yml', model('stg', 'warehouse.raw', ['hourly']));
    write('models/mart.yml', model('mart', 'stg'));
    write('models/solo.yml', model('solo', 'warehouse.raw2'));
    write(
      'dogsled.yml',
      `destinations:
  warehouse:
    type: duckdb
    db_path: ./data.duckdb
pipelines:
${pipelines}`
    );
    return root;
  }

  const validate = (pipelines: string) =>
    validateProjectPipelines({ projectRoot: project(pipelines), validationCatalog: catalog });

  it('accepts selectors, expands them into the manifest, and reports a clean project', async () => {
    const pipelines = `  hourly:
    type: models
    connection: warehouse
    schedule: hourly
    models: ['tag:hourly+']
`;
    const result = await validate(pipelines);
    expect(result.status).toBe('valid');
    expect(result.warnings).toEqual([]);
    const manifest = await generateProjectManifest({ projectRoot: project(pipelines) });
    const names = JSON.stringify(manifest);
    expect(names).toContain('mart');
    expect(names).not.toContain('solo');
  });

  it('clips a plain name on another connection in a mixed list with a warning only', async () => {
    const root = project(`  p:
    type: models
    connection: warehouse
    schedule: hourly
    models: ['tag:hourly', other_x]
`);
    fs.writeFileSync(
      path.join(root, 'models/other_x.yml'),
      `spec_version: '0.2'
type: model
name: other_x
source:
  ref: elsewhere.raw
materialization:
  type: table
`
    );
    const result = await validateProjectPipelines({
      projectRoot: root,
      validationCatalog: catalog,
    });
    expect(result.issues).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(/model_selector_clipped.*other_x/);
  });

  it('reports an unknown name, a comma, and an empty selection', async () => {
    const bad = await validate(`  p:
    type: models
    connection: warehouse
    schedule: hourly
    models: ['+nope']
`);
    expect(bad.issues.map((issue) => issue.message).join('\n')).toMatch(
      /model_selector_invalid: No models found matching: nope/
    );
    const comma = await validate(`  p:
    type: models
    connection: warehouse
    schedule: hourly
    models: ['stg,mart']
`);
    expect(comma.issues.map((issue) => issue.message).join('\n')).toMatch(
      /model_selector_invalid: .*intersection/
    );
    const empty = await validate(`  p:
    type: models
    connection: warehouse
    schedule: hourly
    models: ['tag:nothing']
`);
    expect(empty.status).toBe('valid');
    expect(empty.warnings.join('\n')).toMatch(/models selectors matched zero derived models/);
  });

  it('flags unordered pipelines, and requires start_after once a pipeline adopts it', async () => {
    const two = (marts: string, schedule = 'daily') => `  staging:
    type: models
    connection: warehouse
    schedule: hourly
    models: [stg]
  marts:
    type: models
    connection: warehouse
    schedule: ${schedule}
    models: [mart]
${marts}`;
    const loose = await validate(two(''));
    expect(loose.status).toBe('valid');
    expect(loose.warnings.join('\n')).toMatch(/model_ref_pipeline_unordered/);
    const ordered = await validate(two('    start_after: [staging]\n', 'manual'));
    expect(ordered.issues).toEqual([]);
    expect(ordered.warnings.join('\n')).not.toMatch(/model_ref_pipeline_unordered/);
    const unrelated = await validate(`  staging:
    type: models
    connection: warehouse
    schedule: hourly
    models: [stg]
  solo_pipe:
    type: models
    connection: warehouse
    schedule: hourly
    models: [solo]
  marts:
    type: models
    connection: warehouse
    schedule: manual
    models: [mart]
    start_after: [solo_pipe]
`);
    expect(unrelated.issues.map((issue) => issue.message).join('\n')).toMatch(
      /model_ref_pipeline_unordered/
    );
  });
});

describe('schema', () => {
  it('keeps selector strings valid in models', () => {
    const parsed = DogsledConfigSchema.safeParse({
      destinations: { local: { type: 'local', format: 'jsonl' } },
      pipelines: {
        p: { type: 'models', connection: 'wh', schedule: 'hourly', models: ['tag:hourly', '+a+'] },
      },
    });
    expect(parsed.success).toBe(true);
  });
});
