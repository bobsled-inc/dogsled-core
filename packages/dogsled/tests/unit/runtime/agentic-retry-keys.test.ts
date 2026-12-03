import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDuckDbRunner, type DuckDbIntegration } from '@bobsled-inc/connections';
import { afterAll, describe, expect, it } from 'vitest';
import { normalizeAgenticInputValue } from '../../../src/runtime/agentic-input.js';
import { incrementalSelect } from '../../../src/runtime/agentic-host.js';

const directory = mkdtempSync(join(tmpdir(), 'dogsled-retry-keys-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const integration: DuckDbIntegration = {
  spec_version: '1',
  type: 'integration',
  name: 'local',
  source_type: 'duckdb',
  auth: { type: 'file', path: join(directory, 'keys.duckdb') },
};

describe('carried keys read back from DuckDB', () => {
  it('match their own rows after the values went through input normalization', async () => {
    const runner = await buildDuckDbRunner(integration);
    try {
      await runner.run(
        'CREATE TABLE source (name VARCHAR, n BIGINT, flag BOOLEAN, day DATE, updated_at BIGINT)'
      );
      await runner.run(
        `INSERT INTO source VALUES ('o''brien', 1, TRUE, DATE '2026-01-02', 1), ('back\\slash', 2, FALSE, DATE '2026-02-03', 2), ('café ✓', 9007199254740991, TRUE, DATE '2026-03-04', 3), ('plain', 4, FALSE, DATE '2026-04-05', 50)`
      );
      const types = { name: 'string', n: 'integer', flag: 'boolean', day: 'date' } as const;
      const rows = await runner.query!(
        'SELECT name, n, flag, day FROM source WHERE updated_at < 10'
      );
      const keys = rows.map((row) =>
        Object.fromEntries(
          Object.entries(types).map(([name, type]) => [
            name,
            normalizeAgenticInputValue(row[name], type) as string | number | boolean,
          ])
        )
      );
      const sql = incrementalSelect({
        columns: ['name', 'n', 'flag', 'day', 'updated_at'],
        from: 'source',
        cursor: 'updated_at',
        after: 10,
        retryKeys: keys,
        ordered: true,
        limit: 100,
        dialect: 'duckdb',
      });
      const found = await runner.query!(sql);
      // Every carried row comes back once, after its key took the same path as in a run, and
      // the row past the cursor comes back too.
      expect(found.map((row) => row.name)).toEqual(["o'brien", 'back\\slash', 'café ✓', 'plain']);
    } finally {
      await runner.close?.();
    }
  });
});
