import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';

import { CommandError } from '@bobsled-inc/protocol';

import {
  StagingNotPermittedError,
  type DatabaseDestination,
  type LoadResult,
  type StagingDestination,
  type StagingPrepared,
} from '../runtime/destinations/database.js';
import { PendingReplacements } from '../runtime/replace-scope.js';
import {
  isExpiredStagingTable,
  stagingTableName,
  writeStagedManifest,
  type StagedRunOptions,
  type StagedTable,
} from '../runtime/staged/manifest.js';
import {
  assertPublishFits,
  publishRates,
  StagedTotals,
  type PublishRates,
} from '../runtime/staged/limits.js';

import type {
  BatchEncoding,
  LoadStrategy,
  ReplaceMessage,
  SchemaColumn,
} from '@bobsled-inc/protocol';
import type { LoaderLogger } from '../runtime/logger.js';

type StagingCapableDestination = DatabaseDestination & StagingDestination;

/**
 * The staging tables of one staged database load. Appended and fully refreshed streams load into a
 * staging table per stream and attempt; merge streams load as they always have. The manifest lists
 * each staging table as soon as it exists, so a crash leaves a record for `load discard`.
 */
export class StagedTables {
  private readonly tables = new Map<string, StagedTable>();
  private readonly strategies = new Map<string, LoadStrategy>();
  private readonly stagingId = randomUUID();
  private readonly loaded = new Set<string>();
  private readonly direct = new Set<string>();
  private readonly replacements = new PendingReplacements();
  private readonly totals = new StagedTotals();
  private readonly rates: PublishRates;
  private readonly stagedAt = new Date();

  constructor(
    private readonly options: StagedRunOptions,
    private readonly destination: StagingCapableDestination,
    private readonly dest: string,
    private readonly logger: LoaderLogger
  ) {
    this.rates = publishRates(dest);
  }

  /** Whether a stream's rows wait in staging: append and full refresh do, unless they fell back. */
  stages(table: string, strategy: LoadStrategy): boolean {
    return (strategy === 'append' || strategy === 'full_refresh') && !this.direct.has(table);
  }

  /** Validate before schema changes or buffered rows can reach the destination. */
  recordStrategy(table: string, stream: string, strategy: LoadStrategy): void {
    const previous = this.strategies.get(table);
    if (previous !== undefined && previous !== strategy) {
      throw new CommandError(
        `Stream "${stream}" changed its load strategy from ${previous} to ${strategy} within one staged run.`,
        2
      );
    }
    this.strategies.set(table, strategy);
  }

  /**
   * Create a stream's staging table once ensureTable prepared its target, or give the staging
   * table the target's new columns. A role that cannot create the table makes the stream load
   * straight into its target, as a load without staged mode does, with a warning.
   */
  async prepare(
    schema: string,
    table: string,
    stream: string,
    strategy: LoadStrategy,
    columns: SchemaColumn[],
    ownershipMarker: string | undefined
  ): Promise<void> {
    if (!this.stages(table, strategy)) return;
    const existing = this.tables.get(table);
    const entry: StagedTable = existing ?? {
      stream,
      schema,
      table,
      stagingSchema: schema,
      staging: stagingTableName(
        table,
        `${this.options.attempt}:${this.stagingId}`,
        this.stagedAt,
        this.destination.maxTableNameLength
      ),
      strategy: strategy as StagedTable['strategy'],
      created: false,
      rows: 0,
      bytes: 0,
      ...(ownershipMarker !== undefined ? { ownershipMarker } : {}),
    };
    let prepared: StagingPrepared | void;
    try {
      prepared = await this.destination.prepareStagingTable(entry, columns);
    } catch (error) {
      if (!(error instanceof StagingNotPermittedError) || existing) throw error;
      this.direct.add(table);
      this.logger.warn(
        `${stream}: loading straight into ${table}, without staging: ${error.message} ` +
          'Rows from a run that fails later stay in the table.',
        { stream }
      );
      return;
    }
    const replaceTarget = prepared?.replaceTarget;
    const replacing =
      replaceTarget !== undefined &&
      JSON.stringify(replaceTarget) !== JSON.stringify(entry.replaceTarget);
    if (replacing) entry.replaceTarget = replaceTarget;
    if (!existing) {
      entry.created = true;
      this.tables.set(table, entry);
    }
    if (!existing || replacing) await this.writeManifest(false);
  }

  /** Load a flushed file into the stream's staging table. */
  async load(
    table: string,
    filePath: string,
    columns: SchemaColumn[],
    sourceEncoding: BatchEncoding
  ): Promise<LoadResult> {
    const entry = this.tables.get(table);
    if (!entry) throw new Error(`No staging table was prepared for ${table}`);
    const bytes = (await fs.stat(filePath).catch(() => undefined))?.size ?? 0;
    const result = await this.destination.loadStagingFile(entry, filePath, columns, sourceEncoding);
    entry.rows += result.rowsAffected;
    entry.bytes += bytes;
    this.loaded.add(table);
    this.totals.addTableLoad(entry.stream, entry.staging, bytes, result.rowsAffected);
    assertPublishFits(this.options.deadlineAt, this.totals, this.rates);
    return result;
  }

  /** Keep a REPLACE for publish, which deletes the old rows of its slices with the insert. */
  replace(table: string, message: ReplaceMessage, columns: SchemaColumn[] | undefined): void {
    this.replacements.add(table, message, columns);
  }

  /**
   * Finish the manifest. A full refresh that loaded nothing keeps the target's rows, as a load
   * without staged mode does. A staging table that loaded nothing is dropped now, so a staging
   * table publish finds empty or gone was always emptied by a publish that committed. A stream
   * with REPLACE deletes keeps its entry for them.
   */
  async finish(): Promise<void> {
    for (const [table, entry] of this.tables) {
      const replace = this.replacements.take(table);
      if (replace) entry.replace = replace;
      if (this.loaded.has(table)) continue;
      if (entry.strategy === 'full_refresh') entry.strategy = 'append';
      delete entry.replaceTarget;
      if (entry.created) {
        await this.destination.dropStagingTable(entry);
        entry.created = false;
      }
      if (!entry.replace) this.tables.delete(table);
    }
    await this.writeManifest(true);
    this.logger.info(
      `Staged ${this.totals.rows} rows in ${this.tables.size} staging tables; nothing is ` +
        'visible until publish.',
      { stagedTables: this.tables.size, stagedRows: this.totals.rows }
    );
  }

  /** Drop every staging table this run created, after a failure. Best effort. */
  async dropAll(): Promise<void> {
    await Promise.allSettled(
      [...this.tables.values()].map((entry) => this.destination.dropStagingTable(entry))
    );
  }

  /** Drop leftovers from attempts that ended more than three days ago. Best effort. */
  async sweep(schemas: Iterable<string>, now: Date = new Date()): Promise<void> {
    for (const schema of new Set(schemas)) {
      try {
        const expired = (await this.destination.listStagingTables(schema)).filter((name) =>
          isExpiredStagingTable(name, now)
        );
        for (const staging of expired) {
          await this.destination.dropStagingTable({ stagingSchema: schema, staging });
        }
        if (expired.length > 0) {
          this.logger.info(`Dropped ${expired.length} staging tables over three days old`, {
            schema,
            dropped: expired.length,
          });
        }
      } catch (error) {
        this.logger.warn(
          `Could not drop old staging tables in ${schema}: ` +
            (error instanceof Error ? error.message : String(error)),
          { schema }
        );
      }
    }
  }

  private async writeManifest(complete: boolean): Promise<void> {
    await writeStagedManifest(this.options.dir, {
      version: 1,
      attempt: this.options.attempt,
      dest: this.dest,
      complete,
      files: [],
      tables: [...this.tables.values()],
    });
  }
}
