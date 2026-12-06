import { describe, expect, it } from 'vitest';

import {
  destinationLoadStrategy,
  effectiveLoadStrategy,
  loadStrategyForKeys,
  vectorMoveEntry,
  vectorMoveMode,
  type VectorColumnPlanEntry,
  type VectorMovePlan,
} from '../../src/index.js';

describe("a stream's load strategy", () => {
  it("takes the stream's override first", () => {
    expect(destinationLoadStrategy('merge', 'full_refresh')).toBe('merge');
    expect(effectiveLoadStrategy(destinationLoadStrategy('merge', 'full_refresh'), 'append')).toBe(
      'merge'
    );
  });

  it("takes the run's strategy without an override", () => {
    expect(destinationLoadStrategy(undefined, 'full_refresh')).toBe('full_refresh');
    expect(effectiveLoadStrategy(destinationLoadStrategy(undefined, 'full_refresh'), 'merge')).toBe(
      'full_refresh'
    );
  });

  it("takes the SCHEMA's strategy when the destination sets none", () => {
    expect(destinationLoadStrategy(undefined, undefined)).toBeNull();
    expect(effectiveLoadStrategy(null, 'merge')).toBe('merge');
  });

  it('appends when nothing sets a strategy', () => {
    expect(effectiveLoadStrategy(null, undefined)).toBe('append');
  });

  it('appends a merge without key properties, and keeps every other strategy', () => {
    expect(loadStrategyForKeys('merge', [])).toBe('append');
    expect(loadStrategyForKeys('merge', ['id'])).toBe('merge');
    expect(loadStrategyForKeys('full_refresh', [])).toBe('full_refresh');
  });
});

describe("a moving column's mode", () => {
  const move = (
    phase: VectorMovePlan['phase'],
    destinationStrategy: VectorMovePlan['destinationStrategy'] = null
  ): VectorMovePlan => ({
    kind: 'fill',
    currentModel: 'a',
    currentDimensions: 3,
    targetModel: 'b',
    targetDimensions: 4,
    phase,
    reason: null,
    needsFullRefresh: phase !== 'ready',
    nextColumn: 'v__next',
    destinationStrategy,
    actions: [],
  });
  const entry = (plan: VectorMovePlan): VectorColumnPlanEntry => ({
    stream: 'docs',
    table: 'docs',
    column: 'v',
    sourceColumn: 'body',
    model: 'a',
    dimensions: 3,
    label: 'matched',
    foundLabel: null,
    foreignComment: false,
    requestedModel: null,
    columnDimensions: null,
    move: plan,
    fullRefresh: {
      model: 'b',
      dimensions: 4,
      label: 'written',
      foundLabel: null,
      foreignComment: false,
      requestedModel: null,
      columnDimensions: null,
      move: {
        ...plan,
        kind: 'full_refresh',
        phase: 'ready',
        needsFullRefresh: false,
        actions: ['drop_column'],
      },
    },
  });
  const keyed = { stream: 'docs', key_properties: ['id'], columns: [{ name: 'id' }] };
  const keyless = { stream: 'docs', key_properties: [], columns: [{ name: 'id' }] };

  it('finishes in a load that is a full refresh, from the SCHEMA or the destination', () => {
    expect(
      vectorMoveMode(entry(move('filling')), { ...keyed, load_strategy: 'full_refresh' })
    ).toBe('full_refresh');
    expect(
      vectorMoveMode(entry(move('filling', 'full_refresh')), { ...keyed, load_strategy: 'merge' })
    ).toBe('full_refresh');
    expect(
      vectorMoveMode(entry(move('filling', 'merge')), { ...keyed, load_strategy: 'full_refresh' })
    ).toBe('fill');
  });

  it('keeps a working column in a keyed table, and blocks one in a keyless table', () => {
    expect(vectorMoveMode(entry(move('filling')), { ...keyed, load_strategy: 'merge' })).toBe(
      'fill'
    );
    expect(vectorMoveMode(entry(move('filling')), { ...keyless, load_strategy: 'append' })).toBe(
      'blocked'
    );
    // A move that keeps no working column needs no key.
    expect(vectorMoveMode(entry(move('ready')), { ...keyless, load_strategy: 'append' })).toBe(
      'fill'
    );
    expect(
      vectorMoveMode(entry(move('filling')), { ...keyless, load_strategy: 'full_refresh' })
    ).toBe('full_refresh');
  });

  it("gives the full-refresh decision's fields for that mode only", () => {
    const planned = entry(move('filling'));
    expect(vectorMoveEntry(planned, 'fill')).toBe(planned);
    expect(vectorMoveEntry(planned, 'blocked')).toBe(planned);
    const full = vectorMoveEntry(planned, 'full_refresh');
    expect(full).toMatchObject({ model: 'b', dimensions: 4, label: 'written' });
    expect(full.move).toMatchObject({ kind: 'full_refresh', phase: 'ready' });
    expect(full).not.toHaveProperty('fullRefresh');
  });
});
