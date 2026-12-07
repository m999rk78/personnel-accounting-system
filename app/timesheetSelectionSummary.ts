export type TimesheetSelectionSummary = { sum: number; count: number };

type Point = { rowIndex: number; columnIndex: number };
type Range = { start: Point; end: Point };
type Selection = { start: Point | null; end: Point | null; additionalRanges?: readonly Range[] };

/** Read the selected model cells, not the mounted DOM window. Row bands and
 * unioned column sets keep overlapping Ctrl-ranges from counting cells twice
 * without allocating an entry for every selected cell. */
export function summarizeTimesheetSelection(selection: Selection | null, rowCount: number, columnIndexes: readonly number[], getNumericValue: (row: number, column: number) => number | null): TimesheetSelectionSummary | null {
  if (!selection?.start || !selection.end || !Number.isSafeInteger(rowCount) || rowCount <= 0) return null;
  const columns = [...new Set(columnIndexes.filter(Number.isSafeInteger))];
  if (!columns.length) return null;
  const ranges = [...(selection.additionalRanges ?? []), { start: selection.start, end: selection.end }].flatMap(({ start, end }) => {
    if (![start.rowIndex, start.columnIndex, end.rowIndex, end.columnIndex].every(Number.isSafeInteger)) return [];
    const rowStart = Math.max(0, Math.min(start.rowIndex, end.rowIndex));
    const rowEnd = Math.min(rowCount - 1, Math.max(start.rowIndex, end.rowIndex));
    return rowStart <= rowEnd ? [{ rowStart, rowEnd, columnStart: Math.min(start.columnIndex, end.columnIndex), columnEnd: Math.max(start.columnIndex, end.columnIndex) }] : [];
  });
  const boundaries = [...new Set(ranges.flatMap(range => [range.rowStart, range.rowEnd + 1]))].sort((a, b) => a - b);
  let count = 0, sum = 0, compensation = 0;
  for (let band = 0; band < boundaries.length - 1; band++) {
    const start = boundaries[band], end = boundaries[band + 1];
    const active = ranges.filter(range => range.rowStart <= start && range.rowEnd >= start);
    if (!active.length) continue;
    const selectedColumns = columns.filter(column => active.some(range => column >= range.columnStart && column <= range.columnEnd));
    for (let row = start; row < end; row++) for (const column of selectedColumns) {
      const value = getNumericValue(row, column);
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const next = sum + value;
      compensation += Math.abs(sum) >= Math.abs(value) ? (sum - next) + value : (value - next) + sum;
      sum = next;
      count++;
    }
  }
  const total = sum + compensation;
  return count && Number.isFinite(total) ? { count, sum: Number(total.toPrecision(15)) } : null;
}
