import * as fs from 'node:fs/promises';

import {
  StagingNotPermittedError,
  type DatabaseDestination,
  type LoadResult,
  type StagedPublishResult,
  type StagedTablePublish,
  type StagingDestination,
  type StagingTableRef,
} from '../../src/runtime/destinations/database.js';

import type { LoadStrategy } from '@bobsled-inc/protocol';

type Row = Record<string, unknown>;

async function readRows(filePath: string): Promise<Row[]> {
  const text = await fs.readFile(filePath, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Row);
}

/**
 * An in-memory warehouse for staged-mode tests. It keeps target and staging tables as row lists
 * and logs every statement-like call, so a test can check what reached a target and when.
 */
export class StagingWarehouse implements DatabaseDestination, StagingDestination {
  readonly maxTableNameLength = 63;
  readonly targets = new Map<string, Row[]>();
  readonly staging = new Map<string, Row[]>();
  readonly calls: string[] = [];
  /** Names a schema lists besides this run's staging tables, for the sweep. */
  readonly listed = new Map<string, string[]>();
  denyStaging = false;
  failPublishFor: string | undefined;
  private truncated = new Set<string>();

  static key(schema: string, table: string): string {
    return `${schema}.${table}`;
  }

  rows(schema: string, table: string): Row[] {
    return this.targets.get(StagingWarehouse.key(schema, table)) ?? [];
  }

  async initialize(): Promise<void> {}

  async ensureTable(schema: string, table: string): Promise<void> {
    const key = StagingWarehouse.key(schema, table);
    if (!this.targets.has(key)) this.targets.set(key, []);
  }

  async loadAndFinalize(
    schema: string,
    table: string,
    filePath: string,
    _columns: unknown,
    strategy: LoadStrategy
  ): Promise<LoadResult> {
    const key = StagingWarehouse.key(schema, table);
    const rows = await readRows(filePath);
    if (strategy === 'full_refresh' && !this.truncated.has(key)) {
      this.calls.push(`truncate ${key}`);
      this.targets.set(key, []);
      this.truncated.add(key);
    }
    this.calls.push(`load ${strategy} ${key} ${rows.length}`);
    this.targets.get(key)!.push(...rows);
    return { rowsAffected: rows.length };
  }

  async deleteRows(schema: string, table: string, column: string, values: string[]) {
    const key = StagingWarehouse.key(schema, table);
    this.calls.push(`delete ${key}`);
    this.targets.set(
      key,
      this.rows(schema, table).filter((row) => !values.includes(String(row[column])))
    );
  }

  async prepareStagingTable(ref: StagingTableRef): Promise<void> {
    if (this.denyStaging) throw new StagingNotPermittedError('The role cannot create tables.');
    const key = StagingWarehouse.key(ref.stagingSchema, ref.staging);
    if (!this.staging.has(key)) {
      this.calls.push(`create ${key}`);
      this.staging.set(key, []);
    }
  }

  async loadStagingFile(ref: StagingTableRef, filePath: string): Promise<LoadResult> {
    const rows = await readRows(filePath);
    const key = StagingWarehouse.key(ref.stagingSchema, ref.staging);
    this.calls.push(`stage ${key} ${rows.length}`);
    this.staging.get(key)!.push(...rows);
    return { rowsAffected: rows.length };
  }

  async publishStagedTable(unit: StagedTablePublish): Promise<StagedPublishResult> {
    const target = StagingWarehouse.key(unit.schema, unit.table);
    const key = StagingWarehouse.key(unit.stagingSchema, unit.staging);
    if (this.failPublishFor === target) throw new Error(`publish of ${target} failed`);
    const staged = this.staging.get(key);
    if (unit.created && !staged) return { rowsAffected: 0, alreadyPublished: true };
    this.calls.push(`publish ${target}`);
    let rows =
      unit.created && unit.strategy === 'full_refresh' ? [] : this.rows(unit.schema, unit.table);
    if (unit.replace) {
      const { key: column, values } = unit.replace;
      rows = rows.filter((row) => !values.includes(String(row[column])));
    }
    rows = [...rows, ...(staged ?? [])];
    this.targets.set(target, rows);
    this.staging.delete(key);
    return { rowsAffected: staged?.length ?? 0 };
  }

  async dropStagingTable(ref: Pick<StagingTableRef, 'stagingSchema' | 'staging'>) {
    const key = StagingWarehouse.key(ref.stagingSchema, ref.staging);
    this.calls.push(`drop ${key}`);
    this.staging.delete(key);
    for (const [schema, names] of this.listed) {
      this.listed.set(
        schema,
        names.filter((name) => StagingWarehouse.key(schema, name) !== key)
      );
    }
  }

  async listStagingTables(schema: string): Promise<string[]> {
    const own = [...this.staging.keys()]
      .filter((key) => key.startsWith(`${schema}.`))
      .map((key) => key.slice(schema.length + 1));
    return [...own, ...(this.listed.get(schema) ?? [])];
  }

  async close(): Promise<void> {}

  getTruncatedTables(): Set<string> {
    return new Set(this.truncated);
  }

  setTruncatedTables(tables: Set<string>): void {
    this.truncated = new Set(tables);
  }
}
