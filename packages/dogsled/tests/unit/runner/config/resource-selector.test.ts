import { describe, expect, it } from 'vitest';

import {
  parseResourceSelector,
  resourceSelectorProblem,
} from '../../../../src/runner/config/resource-selector.js';
import { DogsledConfigSchema } from '../../../../src/runner/config/schema.js';

describe('resource selector grammar', () => {
  it.each([
    ['*', { kind: 'all' }],
    ['orders/*', { kind: 'folder', folder: 'orders', recursive: false }],
    ['orders/**', { kind: 'folder', folder: 'orders', recursive: true }],
    ['orders/2024/*', { kind: 'folder', folder: 'orders/2024', recursive: false }],
    ['orders/2024/**', { kind: 'folder', folder: 'orders/2024', recursive: true }],
  ])('accepts %s', (value, selector) => {
    expect(parseResourceSelector(value)).toEqual({ status: 'selector', selector });
  });

  it.each(['orders', 'orders/invoices', 'orders/2024/invoices', 'billing_usage'])(
    'treats the plain name %s as a name',
    (value) => {
      expect(parseResourceSelector(value)).toEqual({ status: 'not_selector' });
    }
  );

  it.each([
    '**',
    'orders*',
    '*/orders',
    'orders/*/invoices',
    'orders/**/invoices',
    'or*ders/*',
    'orders/***',
    'orders/*.yml',
  ])('refuses the unsupported glob %s', (value) => {
    expect(resourceSelectorProblem(value)).toMatch(/not supported/);
  });

  it.each([
    '../orders/*',
    'orders/../billing/*',
    '/orders/*',
    'orders//2024/*',
    './orders/*',
    'orders/./2024/**',
    'orders\\2024/*',
    '..\\orders/*',
  ])('refuses the path that leaves resources/<source>/: %s', (value) => {
    expect(resourceSelectorProblem(value)).toMatch(/path traversal or names an empty folder/);
  });
});

function config(resources: unknown) {
  return {
    destinations: { warehouse: { type: 'duckdb', db_path: './data.duckdb' } },
    pipelines: {
      orders: {
        schedule: 'daily',
        source: 'acme_files',
        destination: 'warehouse',
        resources,
      },
    },
  };
}

describe('DogsledConfigSchema — resource selectors', () => {
  it('accepts selectors beside names and override objects', () => {
    const result = DogsledConfigSchema.safeParse(
      config(['orders/*', 'billing/**', 'root_table', { resource: 'orders/invoices', table: 'x' }])
    );
    expect(result.success).toBe(true);
  });

  it("treats resources: '*' as the one-entry list ['*']", () => {
    const result = DogsledConfigSchema.safeParse(config('*'));
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.pipelines['orders']).toMatchObject({ resources: ['*'] });
    }
  });

  it('still refuses an empty list and any other bare string', () => {
    expect(DogsledConfigSchema.safeParse(config([])).success).toBe(false);
    expect(DogsledConfigSchema.safeParse(config('orders')).success).toBe(false);
  });

  it('names the unsupported selector in the error', () => {
    const result = DogsledConfigSchema.safeParse(config(['orders/*/invoices']));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(
        /Resource selector "orders\/\*\/invoices" is not supported/
      );
      expect(result.error.issues[0]?.path).toEqual(['pipelines', 'orders', 'resources', 0]);
    }
  });

  it('refuses a selector in an override object, which overrides exactly one resource', () => {
    const result = DogsledConfigSchema.safeParse(
      config([{ resource: 'orders/*', load_strategy: 'merge' }])
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/resource must name one resource/);
    }
  });

  it('refuses traversal in a selector', () => {
    const result = DogsledConfigSchema.safeParse(config(['../other/*']));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/path traversal/);
    }
  });
});
