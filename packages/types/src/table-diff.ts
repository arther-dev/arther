import type { TableValue } from './field-values';

/**
 * F5.5 — row-level structured diffs for table field versions. The whole-value
 * before/after blob in field_versions.diff is useless for a 40-row derating
 * table; this module computes what actually changed, row by row.
 *
 * Keying: table rows carry a stable, unique `id` (tableValueSchema enforces
 * both), so rows are matched across versions by `row.id` — never by index.
 * A row whose id survives with different cell values is "changed"; an id only
 * in `after` is "added"; an id only in `before` is "removed". Reordering rows
 * without touching values is therefore a no-op diff, which is the honest
 * reading of "what changed".
 *
 * The result is plain JSON — it is stored verbatim in field_versions.diff
 * under the `rows` key (migration 0036) via update_spec_field_value's p_diff.
 */

type TableRow = TableValue['rows'][number];
type TableColumn = TableValue['columns'][number];

export interface TableRowChange {
  /** The stable row id both versions share. */
  key: string;
  before: TableRow;
  after: TableRow;
}

export interface TableColumnChanges {
  /** Columns (full descriptors) present only in `after`. */
  added: TableColumn[];
  /** Columns present only in `before`. */
  removed: TableColumn[];
}

export interface TableRowDiff {
  addedRows: TableRow[];
  removedRows: TableRow[];
  changedRows: TableRowChange[];
  /** Present only when the column set itself changed. */
  columnChanges?: TableColumnChanges;
}

function rowEquals(a: TableRow, b: TableRow): boolean {
  const aKeys = Object.keys(a.values);
  const bKeys = Object.keys(b.values);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => k in b.values && a.values[k] === b.values[k]);
}

/**
 * Row-level diff between two table values. `before` is null for the first
 * version of a field (everything is an addition).
 */
export function tableRowDiff(before: TableValue | null, after: TableValue): TableRowDiff {
  const beforeRows = new Map((before?.rows ?? []).map((r) => [r.id, r]));
  const afterRows = new Map(after.rows.map((r) => [r.id, r]));

  const addedRows = after.rows.filter((r) => !beforeRows.has(r.id));
  const removedRows = (before?.rows ?? []).filter((r) => !afterRows.has(r.id));
  const changedRows: TableRowChange[] = [];
  for (const [id, b] of beforeRows) {
    const a = afterRows.get(id);
    if (a && !rowEquals(b, a)) changedRows.push({ key: id, before: b, after: a });
  }

  const diff: TableRowDiff = { addedRows, removedRows, changedRows };

  const beforeCols = new Map((before?.columns ?? []).map((c) => [c.id, c]));
  const afterCols = new Map(after.columns.map((c) => [c.id, c]));
  const addedCols = after.columns.filter((c) => !beforeCols.has(c.id));
  const removedCols = (before?.columns ?? []).filter((c) => !afterCols.has(c.id));
  if (addedCols.length > 0 || removedCols.length > 0) {
    diff.columnChanges = { added: addedCols, removed: removedCols };
  }
  return diff;
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/**
 * Compact human summary for the history feed: "2 rows changed, 1 added".
 * Accepts the loosely-typed shape read back from JSONB (missing arrays are
 * treated as empty). Returns "no changes" for a no-op diff.
 */
export function summarizeTableDiff(diff: Partial<TableRowDiff> | null | undefined): string {
  const changed = diff?.changedRows?.length ?? 0;
  const added = diff?.addedRows?.length ?? 0;
  const removed = diff?.removedRows?.length ?? 0;
  const colsAdded = diff?.columnChanges?.added?.length ?? 0;
  const colsRemoved = diff?.columnChanges?.removed?.length ?? 0;

  const parts: string[] = [];
  if (changed > 0) parts.push(`${plural(changed, 'row')} changed`);
  if (added > 0) parts.push(`${plural(added, 'row')} added`);
  if (removed > 0) parts.push(`${plural(removed, 'row')} removed`);
  if (colsAdded > 0) parts.push(`${plural(colsAdded, 'column')} added`);
  if (colsRemoved > 0) parts.push(`${plural(colsRemoved, 'column')} removed`);
  return parts.length > 0 ? parts.join(', ') : 'no changes';
}
