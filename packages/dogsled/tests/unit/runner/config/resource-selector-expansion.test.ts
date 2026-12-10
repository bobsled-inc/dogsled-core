import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { generateProjectManifest } from '../../../../src/manifest.js';
import { resolveDefaultPipelineRunProject } from '../../../../src/pipeline/resolve-project.js';
import { resolvePipelines } from '../../../../src/runner/config/loader.js';
import {
  validateProjectPipelines,
  type ProjectPipelineValidationResult,
} from '../../../../src/runner/config/project-resolver.js';
import { DogsledConfigSchema } from '../../../../src/runner/config/schema.js';
import { createValidationCatalog } from '../../../../src/validation.js';

const catalog = createValidationCatalog([
  {
    name: 'acme_files',
    auth_setup: [],
    transports: ['rest'],
    default_transport: 'rest',
    resources: [],
  },
  {
    name: 'other_files',
    auth_setup: [],
    transports: ['rest'],
    default_transport: 'rest',
    resources: [],
  },
]);

function resourceYaml(name: string, integration = 'acme_files'): string {
  return `spec_version: '1'
type: resource
name: ${name}
integration: ${integration}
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

const header = ['destinations:', '  warehouse:', '    type: duckdb', '    db_path: ./data.duckdb'];

function pipelineYaml(
  name: string,
  resourcesYaml: string[],
  extra: string[] = [],
  source = 'acme_files'
): string[] {
  return [
    `  ${name}:`,
    '    schedule: daily',
    '    runner: managed',
    `    source: ${source}`,
    '    destination: warehouse',
    ...extra,
    '    resources:',
    ...resourcesYaml.map((line) => `      ${line}`),
  ];
}

describe('resource selector expansion', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-selectors-'));
  });

  afterEach(() => {
    fs.rmSync(root, { force: true, recursive: true });
  });

  function write(relativePath: string, content: string): void {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  function writeResources(folder: string, names: string[], source = 'acme_files'): void {
    for (const name of names) {
      write(`resources/${source}/${folder}/${name}.yml`, resourceYaml(name, source));
    }
  }

  function writeConfig(...pipelines: string[][]): void {
    write('dogsled.yml', [...header, 'pipelines:', ...pipelines.flat(), ''].join('\n'));
  }

  async function validate(
    options: { resourceSelection?: { pipeline: string; resources: string[] } } = {}
  ): Promise<ProjectPipelineValidationResult> {
    return validateProjectPipelines({ projectRoot: root, validationCatalog: catalog, ...options });
  }

  async function resourcesOf(pipelineName: string): Promise<string[]> {
    const result = await validate();
    if (result.status !== 'valid') {
      throw new Error(result.issues.map((issue) => issue.message).join('\n'));
    }
    const pipeline = result.project.extractPipelines.find((entry) => entry.name === pipelineName);
    return pipeline!.resources.map((resource) => resource.name);
  }

  function issuesOf(result: ProjectPipelineValidationResult): string[] {
    return result.status === 'invalid' ? result.issues.map((issue) => issue.message) : [];
  }

  it('expands <folder>/* to the resource files directly in the folder, sorted', async () => {
    writeResources('orders', ['refunds', 'invoices', 'customers']);
    writeResources('orders/archive', ['old_orders']);
    writeResources('billing', ['plans']);
    writeConfig(pipelineYaml('orders', ["- 'orders/*'"]));

    expect(await resourcesOf('orders')).toEqual(['customers', 'invoices', 'refunds']);
  });

  it('expands <folder>/** to the folder and every folder below it', async () => {
    writeResources('billing', ['plans', 'usage']);
    writeResources('billing/archive', ['old_plans']);
    writeResources('billing/archive/2023', ['q4']);
    writeResources('orders', ['refunds']);
    writeConfig(pipelineYaml('billing', ["- 'billing/**'"]));

    expect(await resourcesOf('billing')).toEqual(['old_plans', 'plans', 'q4', 'usage']);
  });

  it('does not let a folder name match another folder with the same prefix', async () => {
    writeResources('orders', ['a']);
    writeResources('orders_archive', ['b']);
    writeConfig(pipelineYaml('orders', ["- 'orders/**'"]));

    expect(await resourcesOf('orders')).toEqual(['a']);
  });

  it("expands '*' to every resource of the source, naming a top-level file by its declared name", async () => {
    writeResources('orders', ['refunds']);
    writeResources('billing/archive', ['old_plans']);
    write('resources/acme_files/root_table.yml', resourceYaml('root_table'));
    writeConfig(pipelineYaml('everything', ['- "*"']));

    expect(await resourcesOf('everything')).toEqual(['old_plans', 'refunds', 'root_table']);
  });

  it("accepts resources: '*' as shorthand", async () => {
    writeResources('orders', ['refunds']);
    write(
      'dogsled.yml',
      [
        ...header,
        'pipelines:',
        '  everything:',
        '    schedule: daily',
        '    runner: managed',
        '    source: acme_files',
        '    destination: warehouse',
        "    resources: '*'",
        '',
      ].join('\n')
    );

    expect(await resourcesOf('everything')).toEqual(['refunds']);
  });

  it('orders names by code unit, not by locale', async () => {
    writeResources('orders', ['b_lower', 'B_upper', 'a_lower', '_under', 'n10', 'n9']);
    writeConfig(pipelineYaml('orders', ["- 'orders/*'"]));

    expect(await resourcesOf('orders')).toEqual([
      'B_upper',
      '_under',
      'a_lower',
      'b_lower',
      'n10',
      'n9',
    ]);
  });

  it('matches only resources that declare the pipeline source', async () => {
    writeResources('orders', ['refunds']);
    write('resources/acme_files/orders/foreign.yml', resourceYaml('foreign', 'other_files'));
    writeResources('orders', ['elsewhere'], 'other_files');
    writeConfig(pipelineYaml('orders', ["- 'orders/*'"]));

    expect(await resourcesOf('orders')).toEqual(['refunds']);
  });

  it('lists a resource by its declared name, which the extractor selects it by, not by its file', async () => {
    write('resources/acme_files/orders/q1_refunds.yml', resourceYaml('refunds_q1'));
    write('resources/acme_files/orders/shouting.YML', resourceYaml('shouting'));
    writeConfig(pipelineYaml('orders', ["- 'orders/*'"]));

    expect(await resourcesOf('orders')).toEqual(['refunds_q1', 'shouting']);
  });

  it('lets an explicit entry replace the selector default for that resource', async () => {
    writeResources('billing', ['plans', 'invoices', 'usage']);
    writeConfig(
      pipelineYaml('billing', [
        "- 'billing/**'",
        '- resource: billing/invoices',
        '  load_strategy: merge',
        '  table: invoice_lines',
      ])
    );

    const result = await validate();
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(result.project.extractPipelines[0]?.resources).toEqual([
      {
        name: 'invoices',
        override: { loadStrategy: 'merge', table: 'invoice_lines' },
      },
      { name: 'plans' },
      { name: 'usage' },
    ]);
  });

  it('lists an explicit entry once when a selector also matches it', async () => {
    writeResources('orders', ['refunds', 'invoices']);
    writeConfig(pipelineYaml('orders', ["- 'orders/*'", '- orders/refunds', "- 'orders/**'"]));

    // The explicit entry written with a path is listed by the declared name too.
    expect(await resourcesOf('orders')).toEqual(['invoices', 'refunds']);
  });

  it('matches an explicit entry written with the declared name to the file a selector picks', async () => {
    writeResources('orders', ['refunds', 'invoices']);
    writeConfig(pipelineYaml('orders', ["- 'orders/*'", '- resource: refunds', '  table: r']));

    const result = await validate();
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(result.project.extractPipelines[0]?.resources).toEqual([
      { name: 'invoices' },
      { name: 'refunds', override: { table: 'r' } },
    ]);
  });

  it('still reports an explicit resource that is listed twice', async () => {
    writeResources('orders', ['refunds']);
    writeConfig(pipelineYaml('orders', ["- 'orders/*'", '- orders/refunds', '- orders/refunds']));

    expect(issuesOf(await validate()).join('\n')).toMatch(/Duplicate resources resolve/);
  });

  it('reports resource_selector_empty for a selector that matches nothing', async () => {
    writeResources('orders', ['refunds']);
    writeConfig(pipelineYaml('orders', ["- 'orders/*'", "- 'ordres/*'"]));

    const issues = issuesOf(await validate());
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(
      /^resource_selector_empty: Selector "ordres\/\*" in pipeline "orders"/
    );
    expect(issues[0]).toContain('resources/acme_files/ordres/');
  });

  it('reports resource_selector_empty when the folder holds only another source', async () => {
    write('resources/acme_files/orders/foreign.yml', resourceYaml('foreign', 'other_files'));
    writeConfig(pipelineYaml('orders', ["- 'orders/*'"]));

    expect(issuesOf(await validate()).join('\n')).toMatch(/resource_selector_empty/);
  });

  it('reports resource_selector_empty for a folder that has files only below it', async () => {
    writeResources('orders/archive', ['old_orders']);
    writeConfig(pipelineYaml('orders', ["- 'orders/*'"]));

    expect(issuesOf(await validate()).join('\n')).toMatch(/resource_selector_empty/);
  });

  it('refuses path traversal in a selector', async () => {
    writeResources('orders', ['refunds']);
    write(
      'dogsled.yml',
      [
        ...header,
        'pipelines:',
        ...pipelineYaml('orders', ["- '../other_files/orders/*'"]),
        '',
      ].join('\n')
    );

    const result = await validate();
    expect(result.status).toBe('invalid');
    expect(issuesOf(result).join('\n')).toMatch(/path traversal/);
  });

  it('does not match bundled resources, only project files', async () => {
    writeResources('orders', ['refunds']);
    writeConfig(pipelineYaml('stripe_all', ['- "*"'], [], 'stripe'));

    expect(issuesOf(await validate()).join('\n')).toMatch(/resource_selector_empty/);
  });

  describe('overlap between pipelines of one source', () => {
    it('reports resource_selected_twice when two selectors pick the same resource', async () => {
      writeResources('orders', ['refunds', 'invoices']);
      writeResources('billing', ['plans']);
      writeConfig(
        pipelineYaml('orders_a', ["- 'orders/*'"]),
        pipelineYaml('orders_b', ["- 'orders/**'", "- 'billing/*'"])
      );

      const issues = issuesOf(await validate());
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatch(
        /^resource_selected_twice: Pipelines "orders_a" and "orders_b" of source "acme_files" both select 2 resource\(s\)/
      );
      expect(issues[0]).toContain('invoices, refunds');
    });

    it('accepts selectors that pick disjoint resources', async () => {
      writeResources('orders', ['refunds']);
      writeResources('billing', ['plans']);
      writeConfig(
        pipelineYaml('orders', ["- 'orders/*'"]),
        pipelineYaml('billing', ["- 'billing/*'"])
      );

      const result = await validate();
      expect(result.status).toBe('valid');
      expect(result.warnings).toEqual([]);
    });

    it('warns, without failing, when a selector picks a resource another pipeline lists', async () => {
      writeResources('orders', ['refunds', 'invoices']);
      writeConfig(
        pipelineYaml('orders', ["- 'orders/*'"]),
        pipelineYaml('refunds_only', ['- orders/refunds'])
      );

      const result = await validate();
      expect(result.status).toBe('valid');
      expect(result.warnings).toContainEqual(
        'Pipeline "orders" selects 1 resource(s) that pipeline "refunds_only" lists by name, so both load them: refunds.'
      );
    });

    it('does not count a resource a pipeline lists by name as selected by it', async () => {
      writeResources('orders', ['refunds', 'invoices']);
      writeConfig(
        pipelineYaml('orders_a', ["- 'orders/*'", '- resource: orders/refunds', '  table: r']),
        pipelineYaml('orders_b', ["- 'orders/*'"])
      );

      const result = await validate();
      // invoices is selected by both; refunds is listed by orders_a.
      expect(issuesOf(result).join('\n')).toMatch(
        /both select 1 resource\(s\) with a selector: invoices\./
      );
    });

    it('ignores a disabled pipeline', async () => {
      writeResources('orders', ['refunds']);
      writeConfig(
        pipelineYaml('orders', ["- 'orders/*'"]),
        pipelineYaml('orders_disabled', ["- 'orders/*'"], ['    enabled: false'])
      );

      const result = await validate();
      expect(result.status).toBe('valid');
      expect(result.warnings).toEqual([]);
    });

    it('does not compare pipelines of different sources', async () => {
      writeResources('orders', ['refunds']);
      writeResources('orders', ['refunds'], 'other_files');
      writeConfig(
        pipelineYaml('acme_orders', ["- 'orders/*'"]),
        pipelineYaml('other_orders', ["- 'orders/*'"], [], 'other_files')
      );

      expect((await validate()).status).toBe('valid');
    });

    it('keeps two pipelines that list the same name by hand unchecked, as before', async () => {
      writeResources('orders', ['refunds']);
      writeConfig(pipelineYaml('a', ['- orders/refunds']), pipelineYaml('b', ['- orders/refunds']));

      const result = await validate();
      expect(result.status).toBe('valid');
      expect(result.warnings).toEqual([]);
    });
  });

  it('lists an overridden resource by its declared name, so for_each parents resolve', async () => {
    writeResources('orders', ['accounts']);
    write(
      'resources/acme_files/orders/contacts.yml',
      `${resourceYaml('contacts')}`
        .replace('type: resource', 'type: resource\ninput:\n  account_id: { type: string }')
        .replace(
          '  incremental: { strategy: full_refresh }',
          '  incremental: { strategy: full_refresh }\n  for_each:\n    resource: accounts\n    input: account_id'
        )
    );
    writeConfig(
      pipelineYaml('orders', [
        "- 'orders/*'",
        '- resource: orders/accounts',
        '  table: account_table',
      ])
    );

    const result = await validate();
    expect(issuesOf(result)).toEqual([]);
    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(result.project.extractPipelines[0]?.resources).toEqual([
      { name: 'accounts', override: { table: 'account_table' } },
      { name: 'contacts', forEachParent: 'accounts' },
    ]);
  });

  describe('manifest', () => {
    it('compiles a selector Blueprint to the manifest of the equivalent explicit lists', async () => {
      writeResources('orders', ['refunds', 'invoices', 'customers']);
      writeResources('billing', ['plans', 'usage']);
      writeResources('billing/archive', ['old_plans']);
      writeConfig(
        pipelineYaml('orders', ["- 'orders/*'"]),
        pipelineYaml('billing', ["- 'billing/**'", '- resource: billing/plans', '  table: p'])
      );
      const withSelectors = await generateProjectManifest({
        projectRoot: root,
        validationCatalog: catalog,
        dogsledVersion: 'test-version',
      });

      writeConfig(
        pipelineYaml('orders', ['- customers', '- invoices', '- refunds']),
        pipelineYaml('billing', ['- old_plans', '- resource: plans', '  table: p', '- usage'])
      );
      const explicit = await generateProjectManifest({
        projectRoot: root,
        validationCatalog: catalog,
        dogsledVersion: 'test-version',
      });

      expect(JSON.stringify(withSelectors)).toBe(JSON.stringify(explicit));
      expect(withSelectors.version).toBe(7);
    });
  });

  // Resource lookups once rescanned the whole index for every name a pipeline listed, which took
  // minutes at this size. These bounds are far above today's time and far below that cost.
  describe.each([
    { files: 1_200, folders: 12, budgetMs: 5_000 },
    { files: 7_500, folders: 25, budgetMs: 20_000 },
  ])('a Project of $files resource files', ({ files, folders, budgetMs }) => {
    it(
      `expands ${folders} folder selectors within ${budgetMs} ms`,
      { timeout: 120_000 },
      async () => {
        for (let index = 0; index < files; index += 1) {
          const name = `table_${index}`;
          write(`resources/acme_files/folder_${index % folders}/${name}.yml`, resourceYaml(name));
        }
        writeConfig(
          ...Array.from({ length: folders }, (_, folder) =>
            pipelineYaml(`folder_${folder}`, [`- 'folder_${folder}/*'`])
          ),
          pipelineYaml('everything', ['- "*"'], ['    enabled: false'])
        );

        const startedAt = performance.now();
        const result = await validate();
        const elapsedMs = performance.now() - startedAt;

        expect(result.status).toBe('valid');
        if (result.status !== 'valid') return;
        const perFolder = result.project.extractPipelines
          .filter((pipeline) => pipeline.name !== 'everything')
          .map((pipeline) => pipeline.resources.length);
        expect(perFolder.reduce((total, count) => total + count, 0)).toBe(files);
        expect(
          result.project.extractPipelines.find((pipeline) => pipeline.name === 'everything')
            ?.resources
        ).toHaveLength(files);
        expect(elapsedMs).toBeLessThan(budgetMs);
      }
    );
  });

  describe('public resolvePipelines', () => {
    it('refuses selectors it cannot expand without the Project files', () => {
      const config = DogsledConfigSchema.parse({
        destinations: { warehouse: { type: 'duckdb', db_path: './data.duckdb' } },
        pipelines: {
          orders: {
            schedule: 'daily',
            source: 'acme_files',
            destination: 'warehouse',
            resources: ['orders/*'],
          },
        },
      });

      expect(() => resolvePipelines(config)).toThrow(/uses resource selectors \(orders\/\*\)/);
    });
  });

  describe('a run that names its resources', () => {
    // A task's sandbox holds the files of its own resources, not the whole Project.
    function writeOnlyNodeFiles(): void {
      writeResources('orders', ['refunds', 'invoices']);
      writeConfig(
        pipelineYaml('orders', ["- 'orders/*'"]),
        pipelineYaml('billing', ["- 'billing/**'"]),
        pipelineYaml('everything', ['- "*"'])
      );
    }

    it('fails to validate whole when another pipeline selects files this copy lacks', async () => {
      writeOnlyNodeFiles();

      expect(issuesOf(await validate()).join('\n')).toMatch(
        /resource_selector_empty: Selector "billing\/\*\*"/
      );
    });

    it('treats the named resources as authoritative and expands nothing', async () => {
      writeOnlyNodeFiles();

      const result = await validate({
        resourceSelection: { pipeline: 'orders', resources: ['invoices'] },
      });

      expect(result.status).toBe('valid');
      if (result.status !== 'valid') return;
      const byName = new Map(result.project.extractPipelines.map((p) => [p.name, p]));
      expect(byName.get('orders')?.resources).toEqual([{ name: 'invoices' }]);
      expect(byName.get('billing')?.resources).toEqual([]);
      expect(byName.get('everything')?.resources).toEqual([]);
      expect(byName.get('orders')).not.toHaveProperty('resourceSelectors');
    });

    it('keeps the override of a named resource the pipeline lists explicitly', async () => {
      writeResources('orders', ['refunds', 'invoices']);
      writeConfig(
        pipelineYaml('orders', ["- 'orders/*'", '- resource: orders/refunds', '  table: r'])
      );

      const result = await validate({
        resourceSelection: { pipeline: 'orders', resources: ['orders/refunds', 'invoices'] },
      });

      expect(result.status).toBe('valid');
      if (result.status !== 'valid') return;
      expect(result.project.extractPipelines[0]?.resources).toEqual([
        { name: 'orders/refunds', override: { table: 'r' } },
        { name: 'invoices' },
      ]);
    });

    it('finds the override of a resource authored by path when the run names its declared name', async () => {
      writeResources('orders', ['refunds', 'invoices']);
      writeConfig(
        pipelineYaml('orders', ["- 'orders/*'", '- resource: orders/refunds', '  table: r'])
      );

      const result = await validate({
        resourceSelection: { pipeline: 'orders', resources: ['refunds', 'invoices'] },
      });

      expect(result.status).toBe('valid');
      if (result.status !== 'valid') return;
      expect(result.project.extractPipelines[0]?.resources).toEqual([
        { name: 'refunds', override: { table: 'r' } },
        { name: 'invoices' },
      ]);
    });

    it('finds the override of a resource authored by its declared name when the run names its path', async () => {
      writeResources('orders', ['refunds', 'invoices']);
      writeConfig(pipelineYaml('orders', ["- 'orders/*'", '- resource: refunds', '  table: r']));

      const result = await validate({
        resourceSelection: { pipeline: 'orders', resources: ['orders/refunds', 'invoices'] },
      });

      expect(result.status).toBe('valid');
      if (result.status !== 'valid') return;
      expect(result.project.extractPipelines[0]?.resources).toEqual([
        { name: 'orders/refunds', override: { table: 'r' } },
        { name: 'invoices' },
      ]);
    });

    it('still resolves each named resource, so a missing file is an error', async () => {
      writeOnlyNodeFiles();

      const result = await validate({
        resourceSelection: { pipeline: 'orders', resources: ['missing'] },
      });

      expect(issuesOf(result).join('\n')).toMatch(/Resource "missing" not found/);
    });

    it('does not change a pipeline that authors no selector', async () => {
      writeResources('orders', ['refunds', 'invoices']);
      writeConfig(pipelineYaml('orders', ['- orders/refunds', '- orders/invoices']));

      const result = await validate({
        resourceSelection: { pipeline: 'orders', resources: ['orders/invoices'] },
      });

      expect(result.status).toBe('valid');
      if (result.status !== 'valid') return;
      expect(result.project.extractPipelines[0]?.resources).toEqual([
        { name: 'orders/refunds' },
        { name: 'orders/invoices' },
      ]);
    });

    it('resolves the pipeline for a run from a project holding only the node files', async () => {
      // The built-in `stripe` source, whose resources here are project files.
      writeResources('orders', ['refunds', 'invoices'], 'stripe');
      writeConfig(
        pipelineYaml('orders', ["- 'orders/*'"], [], 'stripe'),
        pipelineYaml('billing', ["- 'billing/**'"], [], 'stripe')
      );

      const { project } = await resolveDefaultPipelineRunProject({
        projectRoot: root,
        pipelineName: 'orders',
        resources: ['refunds'],
      });

      expect(project.pipeline.resources).toEqual([{ name: 'refunds' }]);
    });
  });
});
