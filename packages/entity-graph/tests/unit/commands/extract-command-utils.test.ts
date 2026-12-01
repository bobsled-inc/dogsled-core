import { describe, expect, it } from 'vitest';

import {
  renderExtractHuman,
  type ExtractCommandResult,
} from '../../../src/commands/extract-command-utils.js';

function result(diagnostics?: unknown): ExtractCommandResult {
  return {
    ok: true,
    command: 'entity-graph.mentions.extract',
    entity: 'Customer',
    schema: 'entity_graph',
    dry_run: false,
    executed: true,
    spec_count: 1,
    specs: [],
    chunks_processed: 20,
    count: 13,
    by_resolution_method: { compromise_ner: 13 },
    budget_used: 0,
    diagnostics,
  };
}

describe('renderExtractHuman', () => {
  it('prints only the summary when no lookup failed', () => {
    expect(renderExtractHuman(result({ lookup_failures: {} }))).toBe(
      'entity-graph.mentions.extract: extracted 13 row(s) for Customer.'
    );
    expect(renderExtractHuman(result())).toBe(
      'entity-graph.mentions.extract: extracted 13 row(s) for Customer.'
    );
  });

  it('warns when profile lookups failed', () => {
    expect(
      renderExtractHuman(
        result({ lookup_failures: { profile_aliases: 1, candidate_retrieval: 13 } })
      )
    ).toBe(
      [
        'entity-graph.mentions.extract: extracted 13 row(s) for Customer.',
        'Warning: 14 profile lookup(s) failed. Run with --json to see diagnostics.lookup_errors.',
      ].join('\n')
    );
  });
});
