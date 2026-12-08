import type { AgentAssignmentValidationOptions } from './assignment.js';
import type { SqlAppendRow } from '@bobsled-inc/connections';
import { parseVerifiedCheckpointWithin } from './checkpoint-verified.js';
import {
  bigQueryCheckpointIdentifier,
  bigQueryCheckpointInteger,
} from './bigquery-checkpoint-backend.js';
import {
  agenticStoredRows,
  rebuildAgenticSnapshot,
  type AgenticRowWrite,
} from './row-state-layout.js';
import { agenticStoredBounds, readAgenticWrites } from './row-state-rows.js';
import type { PublicationDb } from './sql-publication-storage.js';
import {
  AgenticStateError,
  digestAgenticState,
  type AgenticRunKey,
  type AgenticRunSnapshot,
} from './state.js';
import { AGENTIC_ROW_STORE_LIMITS } from './store-limits.js';

const limits = AGENTIC_ROW_STORE_LIMITS;
const bounds = agenticStoredBounds(limits);
const digest = /^[a-f0-9]{64}$/;
const partChars = 64 * 1024;

interface BigQueryLogLink {
  parent: string;
  revision: number;
  epoch: number;
  head: string;
  reclaimable: boolean;
  summaryHash: string;
  fence: boolean;
}

export interface BigQueryLogCommit extends BigQueryLogLink {
  id: string;
}

export function bigQueryCheckpointData(
  hash: string,
  writes: readonly AgenticRowWrite[]
): SqlAppendRow[] {
  return writes.flatMap((write) =>
    agenticStoredRows(write, partChars).map((row) => ({
      id: digestAgenticState([hash, row.write_id, row.item, row.part]),
      data: {
        ...row,
        run_hash: hash,
        epoch: 0,
        head: '',
        reclaimable: false,
        summary_hash: '',
        fence: false,
      },
    }))
  );
}

function commitId(hash: string, link: BigQueryLogLink): string {
  return digestAgenticState([
    hash,
    link.parent,
    link.revision,
    link.epoch,
    link.head,
    link.reclaimable,
    link.summaryHash,
    link.fence,
  ]);
}

export function bigQueryCommitRecord(
  hash: string,
  commit: Omit<BigQueryLogLink, 'summaryHash' | 'fence'> & { summary: string; fence?: boolean }
): SqlAppendRow {
  // The summary fits in one streamed row. Keep large payloads in the shared immutable rows.
  const { summary, fence = false, ...link } = commit;
  const summaryHash = digestAgenticState(summary);
  const id = commitId(hash, { ...link, summaryHash, fence });
  return {
    id,
    data: {
      run_hash: hash,
      write_id: id,
      parent: link.parent,
      revision: link.revision,
      epoch: link.epoch,
      head: link.head,
      reclaimable: link.reclaimable,
      summary_hash: summaryHash,
      fence,
      operation_id: 'commit',
      kind: 'commit',
      item: 0,
      part: 0,
      parts: 1,
      data: summary,
    },
  };
}

function parseLink(hash: string, row: Record<string, unknown>): BigQueryLogCommit {
  const { write_id: id, parent, head, reclaimable, summary_hash: summaryHash, fence } = row;
  const revision =
    row.revision === -1 || row.revision === '-1' ? -1 : bigQueryCheckpointInteger(row.revision);
  if (
    typeof id !== 'string' ||
    !digest.test(id) ||
    typeof parent !== 'string' ||
    (parent !== '' && !digest.test(parent)) ||
    typeof head !== 'string' ||
    (revision === -1 ? head !== '' || fence !== true : !digest.test(head)) ||
    typeof summaryHash !== 'string' ||
    !digest.test(summaryHash) ||
    typeof reclaimable !== 'boolean' ||
    typeof fence !== 'boolean'
  ) {
    throw new AgenticStateError('corrupt');
  }
  const epoch = bigQueryCheckpointInteger(row.epoch);
  const link = { parent, revision, epoch, head, reclaimable, summaryHash, fence };
  if (epoch === 0 || id !== commitId(hash, link)) throw new AgenticStateError('corrupt');
  return { id, ...link };
}

/** Follow the winning child at each step. A lower epoch can never extend a higher one. */
export function latestBigQueryCommit(hash: string, rows: readonly Record<string, unknown>[]) {
  const ids = new Set<string>();
  const children = new Map<string, { next: BigQueryLogCommit; tied: boolean }>();
  for (const row of rows) {
    const candidate = parseLink(hash, row);
    if (ids.has(candidate.id)) continue;
    ids.add(candidate.id);
    const child = children.get(candidate.parent);
    if (!child || candidate.epoch > child.next.epoch) {
      children.set(candidate.parent, { next: candidate, tied: false });
    } else if (candidate.epoch === child.next.epoch) {
      child.tied = true;
    }
  }

  let current: BigQueryLogCommit | null = null;
  let child = children.get('');
  if (rows.length && !child) throw new AgenticStateError('corrupt');
  while (child && child.next.epoch >= (current?.epoch ?? 1)) {
    const next = child.next;
    const valid = next.fence
      ? current
        ? next.epoch > current.epoch &&
          next.revision === current.revision &&
          next.head === current.head &&
          next.summaryHash === current.summaryHash &&
          next.reclaimable === current.reclaimable
        : next.revision === -1 && next.reclaimable && next.summaryHash === digestAgenticState('')
      : current
        ? next.revision > current.revision
        : next.revision === 0;
    if (child.tied || !valid) throw new AgenticStateError('corrupt');
    current = next;
    child = children.get(current.id);
  }
  return current;
}

export async function readBigQueryCommit(
  db: PublicationDb,
  table: string,
  hash: string,
  hasCommits = false
) {
  const rows = await db.query(
    `SELECT SUBSTR(write_id, 1, 65) AS write_id, SUBSTR(parent, 1, 65) AS parent,
            SUBSTR(head, 1, 65) AS head, SUBSTR(summary_hash, 1, 65) AS summary_hash,
            epoch, revision, reclaimable, fence
     FROM ${table} WHERE run_hash = ? AND kind = 'commit' LIMIT ${bounds.writes + 1}`,
    [hash]
  );
  if (rows.length > bounds.writes) {
    throw new AgenticStateError('limit', { reason: 'stored_rows_exceeded' });
  }
  const commit = latestBigQueryCommit(hash, rows);
  if (hasCommits && (!commit || commit.revision < 0)) {
    throw new AgenticStateError('corrupt', {
      reason: 'missing_commit_history',
      message: 'The BigQuery checkpoint log lost a previously saved run.',
      hint: 'Restore the checkpoint log before resuming the run.',
    });
  }
  return commit;
}

export async function readBigQuerySummary(
  db: PublicationDb,
  table: string,
  hash: string,
  commit: BigQueryLogCommit
): Promise<string> {
  const summaries = await db.query(
    `SELECT DISTINCT IF(BYTE_LENGTH(data) <= ${limits.maxCheckpointBytes}, data, NULL) AS data
     FROM ${table} WHERE run_hash = ? AND kind = 'commit' AND write_id = ? LIMIT 2`,
    [hash, commit.id]
  );
  const summary = summaries[0]?.data;
  if (
    summaries.length !== 1 ||
    typeof summary !== 'string' ||
    digestAgenticState(summary) !== commit.summaryHash
  ) {
    throw new AgenticStateError('corrupt');
  }
  return summary;
}

export async function readBigQuerySnapshot(
  db: PublicationDb,
  table: string,
  hash: string,
  key: AgenticRunKey,
  commit: BigQueryLogCommit,
  beforeStatement: () => Promise<void>,
  validation?: AgentAssignmentValidationOptions
): Promise<AgenticRunSnapshot> {
  const summary = await readBigQuerySummary(db, table, hash, commit);
  const writes = await readAgenticWrites(
    {
      db,
      dialect: { identifier: bigQueryCheckpointIdentifier, bind: () => '?' },
      table: `(SELECT * FROM ${table} WHERE kind <> 'commit')`,
      hash,
    },
    commit.head,
    commit.revision,
    false,
    limits,
    beforeStatement
  );
  try {
    return parseVerifiedCheckpointWithin(
      rebuildAgenticSnapshot({ key, revision: commit.revision, summary }, writes),
      limits,
      validation
    );
  } catch {
    throw new AgenticStateError('corrupt');
  }
}
