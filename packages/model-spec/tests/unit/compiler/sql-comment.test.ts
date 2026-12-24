/**
 * Values Core writes into `-- ...` SQL comments stay one comment line, so a
 * line break in a model field or in supplied run state cannot end the comment
 * and run the rest as SQL.
 */
import { describe, expect, it } from 'vitest';

import { buildMetadataHeader } from '../../../src/compiler/codegen.js';
import { planConfigDrift } from '../../../src/compiler/materializer-config-drift.js';
import { sqlCommentText } from '../../../src/compiler/sql-comment.js';

import type { ResolvedTransformSpec } from '../../../src/compiler/parser.js';

const BREAKS = ['\n', '\r', '\r\n', '\u0085', '\u2028', '\u2029', '\v', '\f', '\0', '\t'];

describe('sqlCommentText', () => {
  it('replaces every line break and control character with a space', () => {
    for (const lineBreak of BREAKS) {
      expect(sqlCommentText(`append${lineBreak}DROP TABLE live.orders;`)).toBe(
        'append DROP TABLE live.orders;'
      );
    }
  });

  it('replaces block-comment markers', () => {
    expect(sqlCommentText('a */ b /* c')).toBe('a   b   c');
    expect(sqlCommentText('*/*/')).not.toMatch(/\/\*|\*\//);
    expect(sqlCommentText('/*/')).not.toMatch(/\/\*|\*\//);
  });

  it('keeps ordinary text', () => {
    expect(sqlCommentText('strategy merge -> append')).toBe('strategy merge -> append');
  });
});

describe('config drift comment', () => {
  it('stays one comment line whatever the prior run state holds', () => {
    const decision = planConfigDrift(
      {
        lastRunAt: '2026-01-01T00:00:00.000Z',
        materialization: 'incremental',
        specChecksum: 'prior',
        strategy: 'append\nDROP TABLE live.orders; --',
        uniqueKey: ['id\u2028DELETE FROM live.orders;'],
        onSchemaChange: 'ignore\r\nTRUNCATE live.orders;',
        targetSchema: 'live\n*/ GRANT ALL ON live.orders TO public; /*',
        targetDatabase: 'db\u0085DROP SCHEMA live;',
        priorFqName: '"live"."orders"',
      },
      {
        materialization: 'incremental',
        strategy: 'merge',
        uniqueKey: ['id'],
        onSchemaChange: 'fail',
        targetSchema: 'draft',
        fqName: '"draft"."orders"',
      },
      'orders\nDROP TABLE live.users;'
    );
    expect(decision.kind).toBe('recreate');
    if (decision.kind !== 'recreate') return;
    const [statement] = decision.preDdl;
    const lines = statement!.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^-- model `orders DROP TABLE live\.users;` config drift: /);
    expect(lines[0]).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]|\/\*|\*\//u);
    expect(lines[1]).toBe('DROP TABLE IF EXISTS "live"."orders";');
  });
});

describe('buildMetadataHeader', () => {
  it('keeps model fields on their comment lines', () => {
    const spec = {
      name: 'orders',
      description: 'Orders.\u2028DROP TABLE live.orders;',
      grain: ['id\nDELETE FROM live.orders;'],
      trustTier: 'bronze',
      sourceRef: 'wh.raw\rTRUNCATE live.orders;',
      joins: [{ ref: 'wh.users */ x' }],
    } as unknown as ResolvedTransformSpec;
    const lines = buildMetadataHeader(spec).split('\n');
    expect(lines.slice(0, -1).every((line) => line.startsWith('-- '))).toBe(true);
    expect(lines.at(-1)).toBe('');
    expect(lines).toHaveLength(6);
    for (const line of lines) expect(line).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]|\/\*|\*\//u);
  });
});
