import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerOntologyCommand } from '../../../src/commands/ontology.js';
it('validates a project without a database and returns JSON', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ontology-cli-'));
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    writeFileSync(
      join(root, 'a.yml'),
      "spec_version: '0.2'\ntype: ontology\nname: sales\nontology: [{concept: Order, type: EntityType}]\n"
    );
    const program = new Command();
    registerOntologyCommand(program);
    await program.parseAsync([
      'node',
      'dogsled',
      'ontology',
      'validate',
      '--project-root',
      root,
      '--json',
    ]);
    const result = JSON.parse(output.mock.calls.map((c) => String(c[0])).join(''));
    expect(result).toMatchObject({ ok: true, diagnostics: [] });
  } finally {
    output.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it('honors a project root passed before the command group', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ontology-root-'));
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    writeFileSync(
      join(root, 'a.yml'),
      "spec_version: '0.2'\ntype: ontology\nname: target_only\nontology: [{concept: Order, type: EntityType}]\n"
    );
    const program = new Command().option('--project-root <path>');
    registerOntologyCommand(program);
    await program.parseAsync(['node', 'dogsled', '--project-root', root, 'ontology', 'list']);
    expect(JSON.parse(output.mock.calls.map((c) => String(c[0])).join('')).entries).toEqual([
      expect.objectContaining({ name: 'target_only' }),
    ]);
  } finally {
    output.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it('previews imports without requiring a connection option', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ontology-import-'));
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    const input = join(root, 'ontology.yml');
    writeFileSync(
      input,
      'version: 0.2.0.dev0\nname: sales\nontology: [{concept: Order, type: EntityType}]\n'
    );
    const program = new Command();
    registerOntologyCommand(program);
    await program.parseAsync(['node', 'dogsled', 'ontology', 'import', input, '--json']);
    expect(JSON.parse(output.mock.calls.map((c) => String(c[0])).join(''))).toMatchObject({
      ok: true,
      files: [
        expect.objectContaining({
          document: expect.objectContaining({ type: 'ontology', name: 'sales' }),
        }),
      ],
    });
  } finally {
    output.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

function exportProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'ontology-vendor-'));
  writeFileSync(
    join(root, 'ontology.yml'),
    "spec_version: '0.2'\ntype: ontology\nname: sales\nontology: [{concept: Order, type: EntityType}]\n"
  );
  writeFileSync(
    join(root, 'mapping.yml'),
    [
      "spec_version: '0.2'",
      'type: ontology_mapping',
      'name: orders',
      'ontology_ref: {name: sales}',
      'semantic_model_ref: {name: warehouse_sales, bindings: {datasets: {orders: db.raw_orders}}}',
      'concept_mappings: []',
      '',
    ].join('\n')
  );
  writeFileSync(
    join(root, 'source.yml'),
    [
      "spec_version: '0.2'",
      'type: source',
      'source_type: warehouse_table',
      'name: raw_orders',
      'connection: db',
      'table: RAW.ORDERS',
      'schema: {columns: [{name: id, type: BIGINT}]}',
      '',
    ].join('\n')
  );
  return root;
}
async function exportWith(root: string, args: string[]) {
  const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const exitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    const program = new Command();
    registerOntologyCommand(program);
    await program.parseAsync([
      'node',
      'dogsled',
      'ontology',
      'export',
      '--project-root',
      root,
      '--ossie-version',
      '0.2.0.dev0',
      '--json',
      ...args,
    ]);
    return {
      exitCode: process.exitCode ?? 0,
      text: output.mock.calls.map((c) => String(c[0])).join(''),
    };
  } finally {
    process.exitCode = exitCode;
    output.mockRestore();
  }
}

it('exports with DOGSLED by default and with the name given to --vendor', async () => {
  const root = exportProject();
  try {
    const standard = await exportWith(root, []);
    expect(standard.exitCode, standard.text).toBe(0);
    expect(standard.text).toContain('"vendor_name":"DOGSLED"');

    const custom = await exportWith(root, ['--vendor', 'ACME_DATA']);
    expect(custom.exitCode, custom.text).toBe(0);
    expect(JSON.parse(custom.text).files).toHaveLength(3);
    expect(custom.text).toContain('"vendor_name":"ACME_DATA"');
    expect(custom.text).not.toContain('DOGSLED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('refuses a --vendor name that is not allowed with exit code 2', async () => {
  const root = exportProject();
  try {
    for (const [vendor, code] of [
      ['acme', 'invalid_vendor_name'],
      ['SNOWFLAKE', 'reserved_vendor_name'],
    ]) {
      const refused = await exportWith(root, ['--vendor', vendor!]);
      expect(refused.exitCode).toBe(2);
      expect(JSON.parse(refused.text)).toMatchObject({
        ok: false,
        files: [],
        diagnostics: [{ code, path: 'vendor' }],
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('has no --vendor option on import', async () => {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined });
  registerOntologyCommand(program);
  await expect(
    program.parseAsync(['node', 'dogsled', 'ontology', 'import', 'a.yml', '--vendor', 'ACME_DATA'])
  ).rejects.toMatchObject({ code: 'commander.unknownOption' });
});
