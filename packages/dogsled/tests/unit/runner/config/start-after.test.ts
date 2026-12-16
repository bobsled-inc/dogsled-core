import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  generateManifest,
  generateProjectManifest,
  parsePipelineManifest,
} from '../../../../src/manifest.js';
import { validateProjectPipelines } from '../../../../src/runner/config/project-resolver.js';
import { DogsledConfigSchema } from '../../../../src/runner/config/schema.js';
import { resolveStartAfter } from '../../../../src/runner/config/start-after.js';
import { createValidationCatalog } from '../../../../src/validation.js';

const catalog = createValidationCatalog([
  {
    name: 'files',
    auth_setup: [],
    transports: ['rest'],
    default_transport: 'rest',
    resources: [],
  },
]);

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function resource(name: string): string {
  return `spec_version: '1'
type: resource
name: ${name}
integration: files
api:
  endpoint: /${name}
  method: GET
output:
  id: { type: string, path: '$.id' }
extract:
  record_path: '$'
  incremental: { strategy: full_refresh }
`;
}

const MODEL = `spec_version: '0.2'
name: daily_revenue
type: model
source:
  ref: warehouse.raw_orders
materialization:
  type: table
`;

/** A Project with resources in `orders/` and `billing/` and the pipelines of `dogsled.yml` below. */
function project(pipelines: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-start-after-'));
  tempDirs.push(root);
  const write = (file: string, body: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  };
  for (const name of ['refunds', 'invoices']) {
    write(`resources/files/orders/${name}.yml`, resource(`orders_${name}`));
  }
  write('resources/files/billing/plans.yml', resource('billing_plans'));
  write('resources/files/root_table.yml', resource('root_table'));
  write('models/daily_revenue.yml', MODEL);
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

const EXTRACTS = `  orders:
    schedule: hourly
    source: files
    destination: warehouse
    pack_size: 50
    resources: ['orders/*']
  billing:
    schedule: daily
    source: files
    destination: warehouse
    resources: ['billing/*']
  adhoc:
    schedule: manual
    source: files
    destination: warehouse
    resources: [root_table]
`;

function models(body: string): string {
  return `  revenue:
    type: models
    connection: warehouse
    models: [daily_revenue]
${body}`;
}

async function validate(pipelines: string) {
  return validateProjectPipelines({ projectRoot: project(pipelines), validationCatalog: catalog });
}

describe('pack_size', () => {
  const config = (packSize: unknown) =>
    DogsledConfigSchema.safeParse({
      destinations: { local: { type: 'local', format: 'jsonl' } },
      pipelines: {
        orders: {
          schedule: 'hourly',
          source: 'files',
          destination: 'local',
          resources: ['a'],
          pack_size: packSize,
        },
      },
    }).success;

  it('accepts 1 to 100 and rejects anything else', () => {
    expect([1, 50, 100].map(config)).toEqual([true, true, true]);
    expect([0, 101, 1.5, '50', -1].map(config)).toEqual([false, false, false, false, false]);
  });
});

describe('start_after in dogsled.yml', () => {
  const parse = (entry: Record<string, unknown>) =>
    DogsledConfigSchema.safeParse({
      destinations: { warehouse: { type: 'duckdb', db_path: './d.duckdb' } },
      pipelines: { revenue: { type: 'models', connection: 'warehouse', models: '*', ...entry } },
    });

  it('stands in for the schedule: a pipeline with start_after resolves to manual', () => {
    const parsed = parse({ start_after: '*' });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.pipelines['revenue']).toMatchObject({
      schedule: 'manual',
      start_after: '*',
    });
  });

  it('accepts a list of names, and the manual schedule beside it', () => {
    expect(parse({ start_after: ['orders', 'billing'] }).success).toBe(true);
    expect(parse({ start_after: ['orders'], schedule: 'manual' }).success).toBe(true);
  });

  it('refuses a cadence of its own beside start_after', () => {
    const parsed = parse({ start_after: ['orders'], schedule: 'daily' });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toContain('MODELS_PIPELINE_TRIGGER_CONFLICT');
  });

  it('still needs a schedule when there is no start_after', () => {
    expect(parse({}).success).toBe(false);
    expect(parse({ start_after: [] }).success).toBe(false);
  });
});

describe('resolveStartAfter', () => {
  const config = DogsledConfigSchema.parse({
    destinations: { warehouse: { type: 'duckdb', db_path: './d.duckdb' } },
    pipelines: {
      zeta: { schedule: 'hourly', source: 'files', destination: 'warehouse', resources: ['a'] },
      alpha: { schedule: 'daily', source: 'files', destination: 'warehouse', resources: ['a'] },
      by_hand: { schedule: 'manual', source: 'files', destination: 'warehouse', resources: ['a'] },
      off: {
        schedule: 'daily',
        source: 'files',
        destination: 'warehouse',
        resources: ['a'],
        enabled: false,
      },
    },
  });

  it('expands the wildcard to the scheduled extract pipelines, sorted', () => {
    expect(resolveStartAfter(config, '*')).toEqual(['alpha', 'zeta']);
  });

  it('sorts and de-duplicates a list and drops a disabled pipeline', () => {
    expect(resolveStartAfter(config, ['zeta', 'alpha', 'zeta', 'off', 'by_hand'])).toEqual([
      'alpha',
      'by_hand',
      'zeta',
    ]);
  });
});

describe('a models pipeline that starts after folder pipelines', () => {
  it('compiles to a manual pipeline that carries start_after, pack_size and folders', async () => {
    const root = project(EXTRACTS + models('    start_after: "*"\n'));

    const manifest = await generateProjectManifest({
      projectRoot: root,
      validationCatalog: catalog,
      dogsledVersion: 'test',
    });

    expect(manifest.version).toBe(8);
    const [orders, billing, adhoc, revenue] = manifest.pipelines;
    expect(orders).toMatchObject({ name: 'orders', pack_size: 50 });
    expect(billing).not.toHaveProperty('pack_size');
    expect(adhoc).toMatchObject({ trigger: 'manual' });
    expect(orders?.kind === 'extract' && orders.resource_metadata).toMatchObject({
      orders_invoices: { folder: 'orders' },
      orders_refunds: { folder: 'orders' },
    });
    expect(adhoc?.kind === 'extract' && adhoc.resource_metadata?.['root_table']).not.toHaveProperty(
      'folder'
    );
    expect(revenue).toMatchObject({
      name: 'revenue',
      trigger: 'manual',
      schedule: { expression: 'manual', cron: 'manual' },
      start_after: ['billing', 'orders'],
    });
  });

  it('compiles the same bytes twice', async () => {
    const root = project(EXTRACTS + models('    start_after: "*"\n'));
    const compile = async () =>
      JSON.stringify(
        await generateProjectManifest({
          projectRoot: root,
          validationCatalog: catalog,
          dogsledVersion: 'test',
        })
      );

    expect(await compile()).toBe(await compile());
  });

  it('leaves start_after out of a pipeline whose upstreams are all disabled, and warns', async () => {
    const pipelines =
      EXTRACTS.replace('schedule: hourly', 'schedule: hourly\n    enabled: false') +
      models('    start_after: [orders]\n');
    const result = await validate(pipelines);

    expect(result.status).toBe('valid');
    expect(result.warnings.join('\n')).toContain('start_after_upstream_disabled');
    expect(result.warnings.join('\n')).toContain('start_after_no_upstreams');
  });

  it.each([
    ['an unknown pipeline', '    start_after: [nowhere]\n', 'start_after_unknown_pipeline'],
    ['itself', '    start_after: [revenue]\n', 'start_after_self'],
  ])('refuses a pipeline that starts after %s', async (_name, body, code) => {
    const result = await validate(EXTRACTS + models(body));

    expect(result.status).toBe('invalid');
    expect(result.issues.map((issue) => issue.message).join('\n')).toContain(code);
  });

  it('refuses models pipelines that start after each other', async () => {
    const result = await validate(
      EXTRACTS +
        `  first:
    type: models
    connection: warehouse
    models: [daily_revenue]
    start_after: [second]
  second:
    type: models
    connection: warehouse
    models: [daily_revenue]
    start_after: [first]
`
    );

    expect(result.status).toBe('invalid');
    expect(result.issues.map((issue) => issue.message).join('\n')).toContain(
      'start_after_cycle: Pipelines start after each other in a cycle: first -> second -> first.'
    );
  });
});

describe('names that are not plain pipeline names', () => {
  it('keeps a pipeline name exactly as written, spaces included', () => {
    const config = DogsledConfigSchema.parse({
      destinations: { warehouse: { type: 'duckdb', db_path: './d.duckdb' } },
      pipelines: {
        ' padded ': {
          schedule: 'hourly',
          source: 'files',
          destination: 'warehouse',
          resources: ['a'],
        },
        revenue: {
          type: 'models',
          connection: 'warehouse',
          models: '*',
          start_after: [' padded '],
        },
      },
    });

    const authored = config.pipelines['revenue'];
    expect(authored?.type === 'models' && authored.start_after).toEqual([' padded ']);
    expect(resolveStartAfter(config, [' padded '])).toEqual([' padded ']);
    expect(resolveStartAfter(config, '*')).toEqual([' padded ']);
  });

  it('reports a name that only an object prototype has as an unknown pipeline', async () => {
    const result = await validate(EXTRACTS + models('    start_after: [toString]\n'));

    expect(result.status).toBe('invalid');
    expect(result.issues.map((issue) => issue.message).join('\n')).toContain(
      'start_after_unknown_pipeline'
    );
  });
});

describe('a manifest compiled without the extract pipelines', () => {
  it('does not name extract pipelines that the manifest leaves out', async () => {
    const root = project(EXTRACTS + models('    start_after: "*"\n'));
    const validated = await validateProjectPipelines({
      projectRoot: root,
      validationCatalog: catalog,
    });
    expect(validated.status).toBe('valid');
    if (validated.status !== 'valid') return;

    const manifest = generateManifest(
      { config: validated.project.config, projectRoot: root },
      { dogsledVersion: 'test' }
    );

    expect(manifest.pipelines.map((pipeline) => pipeline.name)).toEqual(['revenue']);
    expect(manifest.pipelines[0]).not.toHaveProperty('start_after');
    expect(() => parsePipelineManifest(JSON.parse(JSON.stringify(manifest)))).not.toThrow();
  });

  it('refuses a manifest that keeps only some of the upstreams', async () => {
    const root = project(EXTRACTS + models('    start_after: [orders, billing]\n'));
    const validated = await validateProjectPipelines({
      projectRoot: root,
      validationCatalog: catalog,
    });
    expect(validated.status).toBe('valid');
    if (validated.status !== 'valid') return;

    const onlyOrders = validated.project.extractPipelines.filter(
      (pipeline) => pipeline.name === 'orders'
    );
    expect(onlyOrders).toHaveLength(1);

    expect(() =>
      generateManifest(
        { config: validated.project.config, projectRoot: root },
        { dogsledVersion: 'test', extractPipelines: onlyOrders, integrations: catalog }
      )
    ).toThrow(/"revenue" has start_after on "billing"/);
  });

  it('keeps every upstream when all of them are compiled', async () => {
    const root = project(EXTRACTS + models('    start_after: [orders, billing]\n'));
    const validated = await validateProjectPipelines({
      projectRoot: root,
      validationCatalog: catalog,
    });
    expect(validated.status).toBe('valid');
    if (validated.status !== 'valid') return;

    const manifest = generateManifest(
      { config: validated.project.config, projectRoot: root },
      {
        dogsledVersion: 'test',
        extractPipelines: validated.project.extractPipelines,
        integrations: catalog,
      }
    );
    const revenue = manifest.pipelines.find((pipeline) => pipeline.name === 'revenue');
    expect(revenue).toMatchObject({ start_after: ['billing', 'orders'] });
  });

  it('refuses a manifest that keeps a models upstream but leaves out an extract upstream', async () => {
    const summary = `  summary:
    type: models
    connection: warehouse
    models: [daily_revenue]
    schedule: daily
`;
    const root = project(EXTRACTS + summary + models('    start_after: [orders, summary]\n'));
    const validated = await validateProjectPipelines({
      projectRoot: root,
      validationCatalog: catalog,
    });
    expect(validated.status).toBe('valid');
    if (validated.status !== 'valid') return;

    expect(() =>
      generateManifest(
        { config: validated.project.config, projectRoot: root },
        { dogsledVersion: 'test', extractPipelines: [], integrations: catalog }
      )
    ).toThrow(/"revenue" has start_after on "orders"/);
  });
});
