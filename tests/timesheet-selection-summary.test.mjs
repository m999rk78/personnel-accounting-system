import assert from "node:assert/strict";
import test from "node:test";
import { summarizeTimesheetSelection } from "../app/timesheetSelectionSummary.ts";

const area = (rowStart, columnStart, rowEnd = rowStart, columnEnd = columnStart) => ({
  start: { rowIndex: rowStart, columnIndex: columnStart }, end: { rowIndex: rowEnd, columnIndex: columnEnd },
});

test("selected model hours include zero, fractions and negative totals, excluding text, empty and invalid cells", () => {
  const cells = [[null, 8, 0, 0.1, null], [null, 3.5, -2, 0.2, Infinity], [null, NaN, undefined, "8", "О"]];
  assert.deepEqual(summarizeTimesheetSelection(area(0, -1, 2, 3), cells.length, [-1, 0, 1, 2, 3], (row, column) => cells[row][column + 1]), { count: 6, sum: 9.8 });
  assert.equal(summarizeTimesheetSelection(area(2, 0, 2, 3), cells.length, [-1, 0, 1, 2, 3], (row, column) => cells[row][column + 1]), null);
});

test("overlapping and reversed Ctrl-ranges count every selected cell exactly once", () => {
  const visits = [];
  const selection = { ...area(2, 3, 0, 1), additionalRanges: [area(1, 2, 3, 4), area(0, 1), area(2, 4)] };
  const summary = summarizeTimesheetSelection(selection, 4, [0, 1, 2, 3, 4], (row, column) => { visits.push(`${row}:${column}`); return 1; });
  assert.deepEqual(summary, { count: 14, sum: 14 });
  assert.equal(new Set(visits).size, visits.length);
  assert.equal(visits.includes("0:4"), false);
  assert.equal(visits.includes("3:1"), false);
});

test("nonadjacent Ctrl selections do not sum unselected gaps", () => {
  const selection = { ...area(50, 3), additionalRanges: [area(2, 1)] };
  const visits = [];
  assert.deepEqual(summarizeTimesheetSelection(selection, 100, [0, 1, 2, 3], (row, column) => { visits.push([row, column]); return row; }), { count: 2, sum: 52 });
  assert.deepEqual(visits, [[2, 1], [50, 3]]);
});

test("only visible column IDs are read, including reordered or signed metadata indices", () => {
  const visits = [];
  const summary = summarizeTimesheetSelection(area(0, -5, 1, 3), 2, [3, -5, 1, 1], (row, column) => {
    visits.push([row, column]); return column < 0 ? null : column;
  });
  assert.deepEqual(summary, { count: 4, sum: 8 });
  assert.deepEqual(visits, [[0, 3], [0, -5], [0, 1], [1, 3], [1, -5], [1, 1]]);
});

test("select-all and whole-column ranges sum offscreen model rows without reading a DOM", () => {
  let visits = 0;
  const summary = summarizeTimesheetSelection(area(0, -3, 99_999, 3), 100_000, [-3, 0, 2], (_row, column) => {
    visits++; return column < 0 ? null : column === 0 ? 8 : 2;
  });
  assert.deepEqual(summary, { count: 200_000, sum: 1_000_000 });
  assert.equal(visits, 300_000);
});

test("empty, header-only or wholly stale ranges return no summary and stale endpoints are clamped", () => {
  const read = () => { throw new Error("An empty selection must not read data"); };
  for (const [selection, rows, columns] of [[null, 2, [0]], [{ start: null, end: null, includeHeaders: true }, 2, [0]], [area(0, 0), 0, [0]], [area(0, 0), 2, []], [area(5, 0), 2, [0]], [area(0, Infinity), 2, [0]], [area(0, 0), Infinity, [0]]]) {
    assert.equal(summarizeTimesheetSelection(selection, rows, columns, read), null);
  }
  const visits = [];
  assert.deepEqual(summarizeTimesheetSelection(area(-20, -8, 80, 8), 3, [0], (row, column) => { visits.push([row, column]); return 0; }), { count: 3, sum: 0 });
  assert.deepEqual(visits, [[0, 0], [1, 0], [2, 0]]);
});

test("compensated totals avoid floating tails and preserve cancellation", () => {
  assert.deepEqual(summarizeTimesheetSelection(area(0, 0, 0, 1), 1, [0, 1], (_row, column) => [0.1, 0.2][column]), { count: 2, sum: 0.3 });
  assert.deepEqual(summarizeTimesheetSelection(area(0, 0, 0, 2), 1, [0, 1, 2], (_row, column) => [1e16, 1, -1e16][column]), { count: 3, sum: 1 });
});
