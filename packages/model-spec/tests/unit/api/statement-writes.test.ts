/**
 * `runProject` plans carry each statement's write targets. For every dialect
 * with an integration type and every materialization it supports, the
 * declared targets must match what the SQL writes, and every statement must
 * declare them. Dry runs only: no runner is opened.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listPlannedWrites, runProject } from '../../../src/api/index.js';
import { declaredWrites, writesInSql } from '../../support/sql-write-oracle.js';

import type { RunProjectIntegrationResult } from '../../../src/api/index.js';
import type { SupportedDialect } from '../../../src/compiler/dialect.js';
import type { RunState } from '../../../src/compiler/state.js';
import type { WriteTarget } from '../../../src/compiler/write-targets.js';

let tmpDir = '';

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'statement-writes-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function writeFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf-8');
}

type Dialect = 'snowflake' | 'bigquery' | 'postgres' | 'databricks' | 'duckdb' | 'clickhouse';

const INTEGRATIONS: Record<Dialect, string> = {
  snowflake: `source_type: snowflake
connection:
  account_identifier: demo
  warehouse: DEMO_WH
  role: DEMO_ROLE
  database: LIVE_DB
  schema: ANALYTICS
auth:
  type: pat
  token: tok-placeholder
`,
  bigquery: `source_type: bigquery
connection:
  project_id: live-project
  dataset: analytics
auth:
  type: adc
`,
  postgres: `source_type: postgres
connection:
  host: db.example.com
  database: live
  schema: analytics
auth:
  type: password
  user: svc
  password: pw-placeholder
`,
  databricks: `source_type: databricks
connection:
  workspace_url: https://dbc-example.cloud.databricks.com
  http_path: /sql/1.0/warehouses/abc123
  catalog: live
  schema: analytics
auth:
  type: pat
  token: dapi-placeholder
`,
  duckdb: `source_type: duckdb
connection:
  schema: analytics
auth:
  type: memory
`,
  clickhouse: `source_type: clickhouse
connection:
  host: ch.example.com
  database: analytics
auth:
  type: password
  user: svc
`,
};

/** Materializations each dialect supports, beyond view/table/incremental. */
const EXTRA_MATERIALIZATIONS: Record<Dialect, string[]> = {
  snowflake: ['snapshot', 'materialized_view', 'dynamic_table'],
  bigquery: ['snapshot', 'materialized_view'],
  postgres: ['snapshot', 'materialized_view'],
  databricks: ['snapshot', 'materialized_view'],
  duckdb: ['snapshot'],
  clickhouse: [],
};

const SUPPORTS_TARGET_DATABASE: Record<Dialect, boolean> = {
  snowflake: true,
  bigquery: true,
  postgres: false,
  databricks: true,
  duckdb: true,
  clickhouse: true,
};

function model(name: string, materialization: string, extra = ''): string {
  return `spec_version: '0.2'
name: ${name}
type: model
description: ${name}.
grain: order_id
source:
  ref: wh.raw_orders
columns:
  - { name: order_id, expr: wh.raw_orders.order_id, type: integer, primary_key: true }
  - { name: amount, expr: wh.raw_orders.amount, type: number }
${extra}materialization:
${materialization}
`;
}

/** Model files for every materialization the dialect supports. */
function models(dialect: Dialect): Record<string, string> {
  const files: Record<string, string> = {
    m_view: model('m_view', '  type: view'),
    m_table: model('m_table', '  type: table'),
    m_merge: model(
      'm_merge',
      `  type: incremental
  strategy: merge
  unique_key: order_id
  incremental_filter: 'order_id > (SELECT MAX(order_id) FROM self)'`
    ),
    m_append: model(
      'm_append',
      `  type: incremental
  strategy: append
  incremental_filter: 'order_id > (SELECT MAX(order_id) FROM self)'`
    ),
    m_delete_insert: model(
      'm_delete_insert',
      '  type: incremental\n  strategy: delete_insert\n  unique_key: order_id'
    ),
    m_override: model(
      'm_override',
      '  type: table',
      `target_schema: marts\n${SUPPORTS_TARGET_DATABASE[dialect] ? 'target_database: other_db\n' : ''}`
    ),
  };
  for (const extra of EXTRA_MATERIALIZATIONS[dialect]) {
    files[`m_${extra}`] = model(
      `m_${extra}`,
      extra === 'snapshot'
        ? '  type: snapshot\n  unique_key: order_id'
        : extra === 'dynamic_table'
          ? '  type: dynamic_table\n  target_lag: 1 hour'
          : `  type: ${extra}`
    );
  }
  return files;
}

async function writeProject(dialect: Dialect, extraModels: Record<string, string> = {}) {
  const projectDir = await fs.mkdtemp(path.join(tmpDir, `${dialect}-`));
  await writeFile(
    path.join(projectDir, 'integrations', 'wh.yml'),
    `spec_version: '1'\ntype: integration\nname: wh\n${INTEGRATIONS[dialect]}`
  );
  await writeFile(
    path.join(projectDir, 'sources', 'raw_orders.yml'),
    `spec_version: '0.2'
name: raw_orders
type: source
source_type: warehouse_table
connection: wh
table: raw.orders
schema:
  columns:
    - { name: order_id, type: integer, primary_key: true }
    - { name: amount, type: number }
`
  );
  for (const [name, content] of Object.entries({ ...models(dialect), ...extraModels })) {
    await writeFile(path.join(projectDir, 'models', `${name}.yml`), content);
  }
  return projectDir;
}

/** State that makes every model a later (non-first) run with no drift. */
function laterRunState(dialect: Dialect): RunState {
  const state: RunState = { models: {} };
  for (const [name, content] of Object.entries(models(dialect))) {
    const materialization = /\n {2}type: (\w+)/.exec(content)![1]!;
    state.models[`wh.${name}`] = {
      lastRunAt: '2026-01-01T00:00:00.000Z',
      materialization,
      specChecksum: 'prior',
    };
  }
  return state;
}

function integrationResult(result: { byIntegration: RunProjectIntegrationResult[] }) {
  expect(result.byIntegration).toHaveLength(1);
  return result.byIntegration[0]!;
}

/** Every statement declares writes, and known writes match the SQL. */
function expectWritesMatchSql(group: RunProjectIntegrationResult, dialect: SupportedDialect): void {
  const statements = [...(group.schemaStatements ?? []), ...group.statements];
  expect(statements.length).toBeGreaterThan(0);
  for (const statement of statements) {
    expect(statement.writes, statement.sql).toBeDefined();
    if (statement.writes!.status === 'unknown') continue;
    expect(declaredWrites(statement.writes!), statement.sql).toEqual(
      writesInSql(statement.sql, dialect)
    );
  }
}

function relationsOf(group: RunProjectIntegrationResult, modelName: string): WriteTarget[] {
  return group.statements
    .filter((statement) => statement.modelName === modelName)
    .flatMap((statement) => (statement.writes?.status === 'known' ? statement.writes.targets : []));
}

const DIALECTS: Dialect[] = [
  'snowflake',
  'bigquery',
  'postgres',
  'databricks',
  'duckdb',
  'clickhouse',
];

describe('runProject statement writes', () => {
  for (const dialect of DIALECTS) {
    describe(dialect, () => {
      it('first run: every statement declares the writes its SQL makes', async () => {
        const projectDir = await writeProject(dialect);
        const result = await runProject(projectDir, { dryRun: true, state: { models: {} } });
        expect(result.ok).toBe(true);
        const group = integrationResult(result);
        expectWritesMatchSql(group, dialect);
        expect(group.unknownWrites).toEqual([]);
        expect(listPlannedWrites(group).unknown).toEqual([]);
        // Only the PostgreSQL table swap drops with CASCADE, and those drops
        // are listed apart from the other targets.
        const planned = listPlannedWrites(group);
        const cascades = planned.cascadeDrops;
        expect(cascades.length > 0).toBe(dialect === 'postgres');
        expect(
          planned.targets.some(({ target }) => target.kind === 'relation' && target.cascade)
        ).toBe(false);
        for (const { target, sql } of cascades) {
          expect(sql).toMatch(/^DROP TABLE IF EXISTS .* CASCADE;$/);
          expect(target).toMatchObject({
            action: 'drop',
            name: expect.stringMatching(/__dogsled_old$/),
          });
        }
      });

      it('later run: incremental and snapshot statements declare their writes', async () => {
        const projectDir = await writeProject(dialect);
        const result = await runProject(projectDir, {
          dryRun: true,
          state: laterRunState(dialect),
        });
        expect(result.ok).toBe(true);
        const group = integrationResult(result);
        expectWritesMatchSql(group, dialect);
        const actions = new Set(
          listPlannedWrites(group).targets.map(({ target }) => target.action)
        );
        expect(actions).toEqual(
          new Set([
            'create',
            'replace',
            'insert',
            'delete',
            'merge',
            ...(dialect === 'postgres' ? ['drop', 'alter'] : []),
          ])
        );
      });

      it('names the model target_schema and target_database override', async () => {
        const projectDir = await writeProject(dialect);
        const result = await runProject(projectDir, {
          dryRun: true,
          state: { models: {} },
          models: ['m_override'],
        });
        const group = integrationResult(result);
        const namespaces = relationsOf(group, 'm_override').map((target) =>
          target.kind === 'relation' ? [target.database, target.schema] : []
        );
        const fold = (value: string) => (dialect === 'snowflake' ? value.toUpperCase() : value);
        const expected =
          dialect === 'clickhouse'
            ? [['other_db', undefined]]
            : [[SUPPORTS_TARGET_DATABASE[dialect] ? fold('other_db') : undefined, fold('marts')]];
        expect(new Set(namespaces.map((n) => JSON.stringify(n)))).toEqual(
          new Set(expected.map((n) => JSON.stringify(n)))
        );
        expect(group.schemaStatements?.map((statement) => statement.writes)).toEqual([
          {
            status: 'known',
            targets: [
              dialect === 'clickhouse'
                ? { kind: 'database', action: 'create', database: 'other_db' }
                : {
                    kind: 'schema',
                    action: 'create',
                    ...(SUPPORTS_TARGET_DATABASE[dialect] ? { database: fold('other_db') } : {}),
                    schema: fold('marts'),
                  },
            ],
          },
        ]);
      });
    });
  }

  it('declares the default namespace as Core resolved it per dialect', async () => {
    const expected: Record<Dialect, Partial<WriteTarget>> = {
      snowflake: { database: 'LIVE_DB', schema: 'ANALYTICS', name: 'M_TABLE' },
      // BigQuery's project_id and Databricks' catalog are connection defaults:
      // the SQL leaves them out unless a model sets target_database.
      bigquery: { schema: 'analytics', name: 'm_table' },
      postgres: { schema: 'analytics', name: 'm_table' },
      databricks: { schema: 'analytics', name: 'm_table' },
      duckdb: { schema: 'analytics', name: 'm_table' },
      clickhouse: { database: 'analytics', name: 'm_table' },
    };
    for (const dialect of DIALECTS) {
      const projectDir = await writeProject(dialect);
      const result = await runProject(projectDir, {
        dryRun: true,
        state: { models: {} },
        models: ['m_table'],
      });
      const targets = relationsOf(integrationResult(result), 'm_table').filter(
        (target) => target.kind === 'relation' && !target.name.includes('__dogsled_')
      );
      expect(targets.length, dialect).toBeGreaterThan(0);
      for (const target of targets) {
        const {
          kind: _kind,
          action: _action,
          objectType: _type,
          ...parts
        } = target as Extract<WriteTarget, { kind: 'relation' }>;
        expect(parts, dialect).toEqual(expected[dialect]);
      }
    }
  });

  it('marks pre_hook and post_hook statements as unknown', async () => {
    const projectDir = await writeProject('snowflake', {
      m_hooked: model(
        'm_hooked',
        '  type: table',
        "pre_hook:\n  - CALL audit('{schema}.{name}')\npost_hook:\n  - CALL audit('{name}')\n"
      ),
    });
    const result = await runProject(projectDir, {
      dryRun: true,
      state: { models: {} },
      models: ['m_hooked'],
    });
    const group = integrationResult(result);
    expect(group.statements.map((statement) => statement.writes?.status)).toEqual([
      'unknown',
      'known',
      'unknown',
    ]);
    expect(listPlannedWrites(group).unknown).toEqual([
      expect.objectContaining({
        modelName: 'm_hooked',
        reason: expect.stringContaining('pre_hook'),
      }),
      expect.objectContaining({
        modelName: 'm_hooked',
        reason: expect.stringContaining('post_hook'),
      }),
    ]);
  });

  it('declares the DROP of a materialization transition and a full refresh', async () => {
    const projectDir = await writeProject('postgres');
    const prior = (materialization: string): RunState => ({
      models: {
        'wh.m_view': {
          lastRunAt: '2026-01-01T00:00:00.000Z',
          materialization,
          specChecksum: 'prior',
        },
      },
    });
    // view -> table is recreated in place.
    const transition = await runProject(projectDir, {
      dryRun: true,
      state: prior('table'),
      models: ['m_view'],
    });
    const transitionGroup = integrationResult(transition);
    expectWritesMatchSql(transitionGroup, 'postgres');
    expect(relationsOf(transitionGroup, 'm_view')[0]).toEqual({
      kind: 'relation',
      action: 'drop',
      objectType: 'table',
      schema: 'analytics',
      name: 'm_view',
    });
    // snapshot -> view needs --full-refresh, which drops the snapshot table.
    const fullRefresh = await runProject(projectDir, {
      dryRun: true,
      state: prior('snapshot'),
      models: ['m_view'],
      fullRefresh: true,
    });
    const fullRefreshGroup = integrationResult(fullRefresh);
    expectWritesMatchSql(fullRefreshGroup, 'postgres');
    expect(relationsOf(fullRefreshGroup, 'm_view')[0]).toEqual({
      kind: 'relation',
      action: 'drop',
      objectType: 'table',
      schema: 'analytics',
      name: 'm_view',
    });
  });

  describe('config drift', () => {
    const drifted = (priorFqName: string | undefined): RunState => ({
      models: {
        'wh.m_merge': {
          lastRunAt: '2026-01-01T00:00:00.000Z',
          materialization: 'incremental',
          specChecksum: 'prior',
          strategy: 'append',
          targetSchema: 'live',
          ...(priorFqName === undefined ? {} : { priorFqName }),
        },
      },
    });

    it('declares the DROP at the prior name when the state names it consistently', async () => {
      const projectDir = await writeProject('postgres');
      const result = await runProject(projectDir, {
        dryRun: true,
        state: drifted('"live"."m_merge"'),
        models: ['m_merge'],
      });
      const group = integrationResult(result);
      expectWritesMatchSql(group, 'postgres');
      expect(relationsOf(group, 'm_merge')[0]).toEqual({
        kind: 'relation',
        action: 'drop',
        objectType: 'table',
        schema: 'live',
        name: 'm_merge',
      });
    });

    it('marks the DROP unknown when the state names another relation', async () => {
      const projectDir = await writeProject('postgres');
      const result = await runProject(projectDir, {
        dryRun: true,
        state: drifted('"elsewhere"."customers"'),
        models: ['m_merge'],
      });
      const group = integrationResult(result);
      const drop = group.statements[0]!;
      expect(drop.sql).toContain('DROP TABLE IF EXISTS "elsewhere"."customers"');
      expect(drop.writes).toEqual({
        status: 'unknown',
        reason: expect.stringContaining('priorFqName'),
      });
      expect(listPlannedWrites(group).unknown.map((entry) => entry.sql)).toEqual([drop.sql]);
    });

    it('keeps hostile run-state values inside the drift comment', async () => {
      const projectDir = await writeProject('postgres');
      const hostile = 'append\nDROP TABLE live.orders; --\r\u2028*/ /*';
      const state = drifted('"live"."m_merge"');
      state.models['wh.m_merge']!.strategy = hostile;
      state.models['wh.m_merge']!.onSchemaChange = `ignore\nDELETE FROM live.orders;`;
      state.models['wh.m_merge']!.uniqueKey = ['order_id\nTRUNCATE live.orders;'];
      state.models['wh.m_merge']!.targetDatabase = 'db\nDROP SCHEMA live;';
      const result = await runProject(projectDir, {
        dryRun: true,
        state,
        models: ['m_merge'],
      });
      const group = integrationResult(result);
      const drop = group.statements[0]!;
      const lines = drop.sql.split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^-- model `m_merge` config drift: strategy append DROP TABLE/);
      expect(lines[0]).not.toMatch(/\/\*|\*\/|[\r\u2028]/);
      expect(lines[1]).toBe('DROP TABLE IF EXISTS "live"."m_merge";');
      expect(drop.writes).toEqual({
        status: 'known',
        targets: [
          {
            kind: 'relation',
            action: 'drop',
            objectType: 'table',
            schema: 'live',
            name: 'm_merge',
          },
        ],
      });
      expectWritesMatchSql(group, 'postgres');
    });
  });

  it('reports a BigQuery project.dataset target as database and schema', async () => {
    const projectDir = await writeProject('bigquery');
    await writeFile(
      path.join(projectDir, 'integrations', 'wh.yml'),
      `spec_version: '1'\ntype: integration\nname: wh\n${INTEGRATIONS.bigquery.replace(
        'dataset: analytics',
        'dataset: other_proj.analytics'
      )}`
    );
    const result = await runProject(projectDir, { dryRun: true, state: { models: {} } });
    const group = integrationResult(result);
    expectWritesMatchSql(group, 'bigquery');
    const planned = listPlannedWrites(group);
    expect(planned.unknown).toEqual([]);
    const namespaces = new Set(
      planned.targets.map(({ target }) =>
        target.kind === 'database' ? target.database : `${target.database}/${target.schema}`
      )
    );
    expect(namespaces).toEqual(new Set(['other_proj/analytics', 'other_db/marts']));
  });

  it('plans an ambiguous BigQuery namespace as before and marks its writes unknown', async () => {
    for (const [dataset, override] of [
      ['other_proj.analytics.extra', ''],
      ['other_proj.analytics', 'target_database: other_db\n'],
    ] as const) {
      const projectDir = await writeProject('bigquery', {
        m_ambiguous: model('m_ambiguous', '  type: table', override),
      });
      await writeFile(
        path.join(projectDir, 'integrations', 'wh.yml'),
        `spec_version: '1'\ntype: integration\nname: wh\n${INTEGRATIONS.bigquery.replace(
          'dataset: analytics',
          `dataset: ${dataset}`
        )}`
      );
      const result = await runProject(projectDir, {
        dryRun: true,
        state: { models: {} },
        models: ['m_ambiguous'],
      });
      expect(result.ok, dataset).toBe(true);
      const group = integrationResult(result);
      const prefix = override ? `\`other_db\`.\`${dataset}\`` : `\`${dataset}\``;
      expect(group.statements).toHaveLength(1);
      expect(
        group.statements[0]!.sql.startsWith(`CREATE OR REPLACE TABLE ${prefix}.\`m_ambiguous\` AS`)
      ).toBe(true);
      const planned = listPlannedWrites(group);
      expect(planned.targets).toEqual([]);
      expect(planned.unknown.map((entry) => entry.reason)).toEqual([
        expect.stringMatching(/^Ambiguous BigQuery namespace/),
        expect.stringMatching(/^Ambiguous BigQuery namespace/),
      ]);
    }
  });

  it('refuses model text that tries to close the SELECT and add a data-modifying CTE', async () => {
    // PostgreSQL runs a data-modifying CTE only at the top level of a statement
    // such as INSERT INTO t WITH d AS (DELETE ...) SELECT ...; model text would
    // have to close Core's parentheses to get there.
    const breakout = '1=1) z), d AS (DELETE FROM live.victim RETURNING *), e AS (SELECT 1';
    const hostile = {
      where: model('m_hostile', '  type: table', `where: "${breakout}"\n`),
      having: model('m_hostile', '  type: table', `group_by: [order_id]\nhaving: "${breakout}"\n`),
      column: model('m_hostile', '  type: table').replace(
        'expr: wh.raw_orders.amount',
        `expr: "raw_sql(${breakout})"`
      ),
      incremental_filter: model(
        'm_hostile',
        `  type: incremental\n  strategy: append\n  incremental_filter: "order_id > ${breakout}"`
      ),
    };
    for (const [field, content] of Object.entries(hostile)) {
      const projectDir = await writeProject('postgres', { m_hostile: content });
      const state: RunState = {
        models: {
          'wh.m_hostile': {
            lastRunAt: '2026-01-01T00:00:00.000Z',
            materialization: field === 'incremental_filter' ? 'incremental' : 'table',
            specChecksum: 'prior',
          },
        },
      };
      await expect(
        runProject(projectDir, { dryRun: true, state, models: ['m_hostile'] }),
        field
      ).rejects.toThrow(/SQL transpilation failed/);
    }
  });

  it('lists published models as unknown writes', async () => {
    const projectDir = await writeProject('duckdb', {
      m_published: model('m_published', '  type: table', 'publish: mart\n'),
    });
    await writeFile(
      path.join(projectDir, 'integrations', 'mart.yml'),
      `spec_version: '1'\ntype: integration\nname: mart\nsource_type: duckdb\nconnection:\n  schema: main\nauth:\n  type: memory\n`
    );
    const result = await runProject(projectDir, {
      dryRun: true,
      state: { models: {} },
      models: ['m_published'],
    });
    const unknown = result.byIntegration.flatMap((group) => listPlannedWrites(group).unknown);
    expect(unknown).toEqual([
      { modelName: 'm_published', reason: expect.stringContaining('"mart"') },
    ]);
  });
});

describe('listPlannedWrites', () => {
  it('treats a statement without writes as unknown', () => {
    const planned = listPlannedWrites({
      statements: [{ modelName: 'custom', sql: 'CALL refresh()' }],
      schemaStatements: [],
      unknownWrites: [],
    });
    expect(planned).toEqual({
      targets: [],
      cascadeDrops: [],
      unknown: [
        {
          modelName: 'custom',
          sql: 'CALL refresh()',
          reason: 'The statement does not declare its writes.',
        },
      ],
    });
  });

  it('treats a result without schemaStatements or unknownWrites as unknown', () => {
    expect(listPlannedWrites({ statements: [] }).unknown).toEqual([
      { reason: expect.stringContaining('no schemaStatements') },
      { reason: expect.stringContaining('no unknownWrites') },
    ]);
  });
});
