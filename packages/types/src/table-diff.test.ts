import { describe, expect, it } from 'vitest';
import { summarizeTableDiff, tableRowDiff } from './table-diff';
import type { TableValue } from './field-values';

const UNIT = '0d4ee021-92eb-44a5-a1a4-6b04f7e3e159';

const col = (id: string, role: 'independent' | 'dependent' = 'dependent') => ({
  id,
  name: id.toUpperCase(),
  unit_id: UNIT,
  role,
});

const table = (rows: TableValue['rows'], columns = [col('x', 'independent'), col('y')]): TableValue => ({
  columns,
  rows,
  interpolation: 'linear',
});

const row = (id: string, values: Record<string, number | null>) => ({ id, values });

describe('tableRowDiff', () => {
  it('keys rows by their stable id — a changed cell is a changed row', () => {
    const before = table([row('r1', { x: 0, y: 10 }), row('r2', { x: 1, y: 20 })]);
    const after = table([row('r1', { x: 0, y: 10 }), row('r2', { x: 1, y: 25 })]);
    const diff = tableRowDiff(before, after);
    expect(diff.addedRows).toEqual([]);
    expect(diff.removedRows).toEqual([]);
    expect(diff.changedRows).toEqual([
      { key: 'r2', before: row('r2', { x: 1, y: 20 }), after: row('r2', { x: 1, y: 25 }) },
    ]);
    expect(diff.columnChanges).toBeUndefined();
  });

  it('reports added and removed rows', () => {
    const before = table([row('r1', { x: 0, y: 10 }), row('r2', { x: 1, y: 20 })]);
    const after = table([row('r1', { x: 0, y: 10 }), row('r3', { x: 2, y: 30 })]);
    const diff = tableRowDiff(before, after);
    expect(diff.addedRows).toEqual([row('r3', { x: 2, y: 30 })]);
    expect(diff.removedRows).toEqual([row('r2', { x: 1, y: 20 })]);
    expect(diff.changedRows).toEqual([]);
  });

  it('is empty for identical tables, even reordered (id-keyed, not index-keyed)', () => {
    const before = table([row('r1', { x: 0, y: 10 }), row('r2', { x: 1, y: 20 })]);
    const after = table([row('r2', { x: 1, y: 20 }), row('r1', { x: 0, y: 10 })]);
    const diff = tableRowDiff(before, after);
    expect(diff.addedRows).toEqual([]);
    expect(diff.removedRows).toEqual([]);
    expect(diff.changedRows).toEqual([]);
    expect(diff.columnChanges).toBeUndefined();
  });

  it('treats a null before (first version) as all rows added', () => {
    const after = table([row('r1', { x: 0, y: 10 })]);
    const diff = tableRowDiff(null, after);
    expect(diff.addedRows).toEqual(after.rows);
    expect(diff.removedRows).toEqual([]);
    expect(diff.changedRows).toEqual([]);
    // Columns are all new too.
    expect(diff.columnChanges?.added.map((c) => c.id)).toEqual(['x', 'y']);
  });

  it('reports column additions and removals by column id', () => {
    const before = table(
      [row('r1', { x: 0, y: 10 })],
      [col('x', 'independent'), col('y')],
    );
    const after = table(
      [row('r1', { x: 0, z: 5 })],
      [col('x', 'independent'), col('z')],
    );
    const diff = tableRowDiff(before, after);
    expect(diff.columnChanges?.added.map((c) => c.id)).toEqual(['z']);
    expect(diff.columnChanges?.removed.map((c) => c.id)).toEqual(['y']);
    // The surviving row's cells changed with the column swap.
    expect(diff.changedRows.map((c) => c.key)).toEqual(['r1']);
  });

  it('detects a cell nulled out or a key dropped as a change', () => {
    const before = table([row('r1', { x: 0, y: 10 })]);
    expect(tableRowDiff(before, table([row('r1', { x: 0, y: null })])).changedRows).toHaveLength(1);
    expect(tableRowDiff(before, table([row('r1', { x: 0 })])).changedRows).toHaveLength(1);
  });
});

describe('summarizeTableDiff', () => {
  it('composes the compact summary', () => {
    const before = table([row('r1', { x: 0, y: 1 }), row('r2', { x: 1, y: 2 }), row('r3', { x: 2, y: 3 })]);
    const after = table([row('r1', { x: 0, y: 9 }), row('r2', { x: 1, y: 8 }), row('r4', { x: 3, y: 4 })]);
    expect(summarizeTableDiff(tableRowDiff(before, after))).toBe(
      '2 rows changed, 1 row added, 1 row removed',
    );
  });

  it('singular/plural and column phrases', () => {
    const before = table([row('r1', { x: 0, y: 1 })], [col('x', 'independent'), col('y')]);
    const after = table([row('r1', { x: 0, z: 1 })], [col('x', 'independent'), col('z')]);
    expect(summarizeTableDiff(tableRowDiff(before, after))).toBe(
      '1 row changed, 1 column added, 1 column removed',
    );
  });

  it('handles a no-op diff and loose JSONB shapes', () => {
    const t = table([row('r1', { x: 0, y: 1 })]);
    expect(summarizeTableDiff(tableRowDiff(t, t))).toBe('no changes');
    expect(summarizeTableDiff(null)).toBe('no changes');
    expect(summarizeTableDiff({ addedRows: [row('r9', { x: 1 })] })).toBe('1 row added');
  });
});
