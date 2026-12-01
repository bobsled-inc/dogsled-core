import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

// Mention extraction reads these columns from each <Entity>__entity_profile table.
// Without them, its name lookups fail and every mention stays unresolved.
const MENTION_LOOKUP_COLUMNS = ['entity_id', 'entity_type', 'canonical_name', 'profile_attrs'];

it('seeds the entity-resolution-sdk profile tables with the columns mention extraction reads', () => {
  const seed = readFileSync(
    path.resolve(import.meta.dirname, '../../examples/entity-resolution-sdk/fixtures/seed.sql'),
    'utf8'
  );
  const tables = [
    ...seed.matchAll(
      /CREATE OR REPLACE TABLE entity_graph\.(\w+)__entity_profile AS\s+SELECT\s+([\s\S]+?)\s+FROM\b/g
    ),
  ];

  expect(tables.map(([, entity]) => entity)).toEqual(['Customer', 'Deal', 'Document']);
  for (const [, entity, selectList] of tables) {
    const columns = selectList.split(',').map((column) => column.trim());
    expect(columns, entity).toEqual(expect.arrayContaining(MENTION_LOOKUP_COLUMNS));
  }
});
