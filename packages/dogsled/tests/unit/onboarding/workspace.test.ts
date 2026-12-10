import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildOnboardingSnapshot } from '../../../src/runtime/onboarding/snapshot.js';
import { projectWorkspace } from '../../../src/runtime/onboarding/workspace.js';

it('includes safe working files, descriptions and declared lineage without secrets or data dumps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tv-workspace-'));
  try {
    for (const dir of [
      'data/tv-night',
      'models',
      'sources',
      'integrations',
      'queries',
      'reference/models',
      'resources/api',
    ]) {
      await mkdir(join(root, dir), { recursive: true });
    }
    const files = {
      'data/tv-night/manifest.json': '{"version":"1","sources":[]}',
      'data/tv-night/private.json': '{"secret":"PRIVATE DATA"}',
      '.env': 'TOKEN=ENV_SECRET',
      'resources/api/shows.yml': 'type: resource\nname: shows\nintegration: api\n',
      'dogsled.yml':
        'destinations: {warehouse: {schema: raw}}\npipelines: {tv: {source: api, destination: warehouse, table_prefix: "", resources: [shows]}}\n',
      'integrations/api.yml': 'type: integration\nname: api\napi_key: literal-secret\n',
      'sources/shows.yml': 'type: source\nname: shows\nconnection: warehouse\ntable: raw.shows\n',
      'models/shows.yml':
        'type: model\nname: shows\ndescription: A television series\nsource: {ref: warehouse.shows}\ncolumns:\n- {name: id, expr: id, description: TVmaze identifier}\nsecret: hidden-value\n',
      'models/shortlist.yml':
        'type: model\nname: shortlist\nsource: {ref: shows}\ncolumns: [{name: id, expr: id}]\n',
      'queries/shortlist.sql': 'SELECT * FROM analytics.shortlist;',
      'reference/models/solution.yml.txt': 'name: solution\n',
    };
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
    const s = await buildOnboardingSnapshot(root);
    expect(s.files?.map((f) => f.path)).toContain('models/shortlist.yml');
    expect(s.files?.some((f) => f.path.startsWith('reference/'))).toBe(false);
    expect(s.lineage?.edges).toContainEqual({ from: 'sources/shows.yml', to: 'models/shows.yml' });
    expect(s.lineage?.edges).toContainEqual({
      from: 'models/shows.yml',
      to: 'models/shortlist.yml',
    });
    expect(s.lineage?.edges).toContainEqual({
      from: 'resources/api/shows.yml',
      to: 'sources/shows.yml',
    });
    expect(s.definitions?.flatMap((d) => d.fields).join(' ')).toContain('TVmaze identifier');
    for (const secret of ['literal-secret', 'hidden-value', 'PRIVATE DATA', 'ENV_SECRET']) {
      expect(JSON.stringify(s)).not.toContain(secret);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('links the resources a folder selector picks to the raw sources that load them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'selector-workspace-'));
  try {
    for (const dir of ['sources', 'resources/api/orders/archive', 'resources/api/billing']) {
      await mkdir(join(root, dir), { recursive: true });
    }
    const resource = (name: string) => `type: resource\nname: ${name}\nintegration: api\n`;
    const source = (table: string) =>
      `type: source\nname: ${table}\nconnection: warehouse\ntable: raw.${table}\n`;
    const files = {
      'resources/api/orders/refunds.yml': resource('refunds'),
      'resources/api/orders/archive/old_refunds.yml': resource('old_refunds'),
      'resources/api/orders/payouts.yaml': resource('payouts'),
      'resources/api/billing/plans.yml': resource('plans'),
      // `orders` omits table_prefix, so its tables start with `orders__`; `deep` sets none.
      'sources/orders__refunds.yml': source('orders__refunds'),
      'sources/orders__old_refunds.yml': source('orders__old_refunds'),
      'sources/refunds_v2.yml': source('refunds_v2'),
      'sources/payouts.yml': source('payouts'),
      'sources/plans.yml': source('plans'),
      'dogsled.yml': [
        'destinations: {warehouse: {schema: raw}}',
        'pipelines:',
        '  orders: {source: api, destination: warehouse, resources: ["orders/**"]}',
        '  overridden:',
        '    source: api',
        '    destination: warehouse',
        '    table_prefix: ""',
        '    resources:',
        '      - {resource: orders/refunds, table: refunds_v2}',
        '      - "orders/*"',
        '',
      ].join('\n'),
    };
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);

    const edges = (await projectWorkspace(root)).lineage.edges;

    const link = (from: string, to: string) => ({
      from: `resources/api/${from}`,
      to: `sources/${to}`,
    });
    expect(edges).toContainEqual(link('orders/refunds.yml', 'orders__refunds.yml'));
    expect(edges).toContainEqual(link('orders/archive/old_refunds.yml', 'orders__old_refunds.yml'));
    // A `.yaml` file is selected like a `.yml` one, and a `table` override wins over the prefix.
    expect(edges).toContainEqual(link('orders/payouts.yaml', 'payouts.yml'));
    expect(edges).toContainEqual(link('orders/refunds.yml', 'refunds_v2.yml'));
    expect(edges).not.toContainEqual(link('billing/plans.yml', 'plans.yml'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('resolves a bare resource name by its declared name, not by a file of that name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bare-name-workspace-'));
  try {
    for (const dir of ['sources', 'resources/api/z']) {
      await mkdir(join(root, dir), { recursive: true });
    }
    const files = {
      'resources/api/refunds.yaml': 'type: resource\nname: other_name\nintegration: api\n',
      'resources/api/z/refunds.yml': 'type: resource\nname: refunds\nintegration: api\n',
      'sources/refunds.yml':
        'type: source\nname: refunds\nconnection: warehouse\ntable: raw.refunds\n',
      'dogsled.yml':
        'destinations: {warehouse: {schema: raw}}\npipelines: {p: {source: api, destination: warehouse, table_prefix: "", resources: [refunds]}}\n',
    };
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);

    const edges = (await projectWorkspace(root)).lineage.edges;

    expect(edges).toContainEqual({
      from: 'resources/api/z/refunds.yml',
      to: 'sources/refunds.yml',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('owns a selected resource by extract.integration and prefixes tables like the loader', async () => {
  const root = await mkdtemp(join(tmpdir(), 'owner-workspace-'));
  try {
    for (const dir of ['sources', 'resources/api/orders']) {
      await mkdir(join(root, dir), { recursive: true });
    }
    const files = {
      // A three-block resource names its owner under `extract`, and another resource a different one.
      'resources/api/orders/refunds.yml':
        'type: resource\nname: refunds\nextract:\n  integration: api\n',
      'resources/api/orders/foreign.yml': 'type: resource\nname: foreign\nintegration: other\n',
      'sources/refunds.yml':
        'type: source\nname: refunds\nconnection: warehouse\ntable: raw.refunds\n',
      'sources/foreign.yml':
        'type: source\nname: foreign\nconnection: warehouse\ntable: raw.foreign\n',
      // The destination's prefix wins over the pipeline default.
      'dogsled.yml':
        'destinations: {warehouse: {schema: raw, table_prefix: ""}}\npipelines: {orders: {source: api, destination: warehouse, resources: ["orders/*"]}}\n',
    };
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);

    const edges = (await projectWorkspace(root)).lineage.edges;

    expect(edges).toContainEqual({
      from: 'resources/api/orders/refunds.yml',
      to: 'sources/refunds.yml',
    });
    expect(edges).not.toContainEqual({
      from: 'resources/api/orders/foreign.yml',
      to: 'sources/foreign.yml',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
