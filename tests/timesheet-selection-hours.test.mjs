import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { formatTimesheetHours } from "../app/timesheetFormatting.ts";

async function declaration(path, name, kind = "property") {
  const file = ts.createSourceFile(path, await readFile(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const matches = [];
  const visit = node => {
    if (kind === "property" && ts.isPropertyAssignment(node) && node.name.getText(file) === name) matches.push(node.initializer.getText(file));
    if (kind === "function" && ts.isFunctionDeclaration(node) && node.name?.text === name) matches.push(node.getText(file).replace(/^export\s+/, ""));
    ts.forEachChild(node, visit);
  };
  visit(file);
  assert.equal(matches.length, 1, `Exactly one actual ${name} declaration must be covered`);
  return matches[0];
}

function evaluate(expression, scope = {}) {
  const javascript = ts.transpileModule(`return (${expression});`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  return new Function(...Object.keys(scope), javascript)(...Object.values(scope));
}

const personnelExpression = await declaration("../app/TimesheetView.tsx", "getNumericValue");
const equipmentExpression = await declaration("../app/EquipmentAccountingView.tsx", "getNumericValue");
const days = [1, 2, 4, 8, 9, 10, 11];
const dateForDay = (month, day) => `${month}-${String(day).padStart(2, "0")}`;
const cellKey = (id, date) => `${id}:${date}`;

function personnel() {
  const marksByCell = new Map(), entriesByCell = new Map();
  const reconciliationRows = new Map([[101, { timesheet: 12.5, reports: 13.75, difference: -1.25 }], [102, { timesheet: 0, reports: 0, difference: 0 }]]);
  const scope = { visibleEmployees: [{ id: 101, fullName: "123", department: "456" }, { id: 102 }, { id: 103 }], visibleDays: days, month: "2026-12", marksByCell, entriesByCell, reconciliationRows, cellKey, dateForDay };
  const mark = (day, value) => marksByCell.set(cellKey(101, dateForDay(scope.month, day)), value);
  const entry = (day, hours) => entriesByCell.set(cellKey(101, dateForDay(scope.month, day)), { hours });
  return { get: evaluate(personnelExpression, scope), mark, entry };
}

test("personnel selection reads raw displayed hours, prioritizes manual marks and ignores codes and blank cells", () => {
  const { get, mark, entry } = personnel();
  entry(1, 8); mark(1, { hours: 4.5 });
  entry(2, 8); mark(2, { code: "О", hours: 8 });
  entry(4, 9); mark(4, { hours: 0 });
  entry(8, 7.25); mark(8, { hours: null });
  entry(10, 0);
  assert.deepEqual(days.map((day, index) => [day, get(0, index)]), [[1, 4.5], [2, null], [4, 0], [8, 7.25], [9, null], [10, null], [11, null]]);
  assert.equal(get(2, 0), null, "A visible employee without hours is not a numeric zero");
  for (const column of [-5, -4, -3, -2, -1]) assert.equal(get(0, column), null, "Numeric metadata and row numbers are not hours");
  assert.equal(get(-1, 0), null);
  assert.equal(get(3, 0), null);
});

test("personnel selected totals include signed differences but omit zero totals displayed as dashes", () => {
  const { get } = personnel();
  assert.deepEqual([0, 1, 2].map(offset => get(0, days.length + offset)), [12.5, 13.75, -1.25]);
  assert.deepEqual([0, 1, 2].map(offset => get(1, days.length + offset)), [null, null, null]);
  assert.equal(get(2, days.length), null);
  assert.equal(get(0, days.length + 3), null);
});

test("equipment selection sums work and downtime within a day without parsing only the leading number", () => {
  const month = "2026-12";
  const values = [
    [1, { productive: 8, downtime: 2 }],
    [2, { productive: 0, downtime: 2 }],
    [4, { productive: 0, downtime: 0, mark: {} }],
    [8, { productive: 0, downtime: 0 }],
    [10, { productive: 1.25, downtime: 0.75 }],
  ];
  const row = { unit: { id: 1, organization: "123", registrationNumber: "456" }, productive: 9.25, downtime: 2.75, total: 12,
    byDate: new Map(values.map(([day, value]) => [dateForDay(month, day), value])) };
  const get = evaluate(equipmentExpression, { monthRows: [row, { ...row, productive: 0, downtime: 0, total: 0 }], visibleMonthDays: days, month });
  assert.deepEqual(days.map((day, index) => [day, get(0, index)]), [[1, 10], [2, 2], [4, 0], [8, null], [9, null], [10, 2], [11, null]]);
  for (const column of [-3, -2, -1]) assert.equal(get(0, column), null, "Numeric metadata never contributes hours");
  assert.deepEqual([0, 1, 2].map(offset => get(0, days.length + offset)), [9.25, 2.75, 12]);
  assert.deepEqual([0, 1, 2].map(offset => get(1, days.length + offset)), [null, null, null]);
  assert.equal(get(2, 0), null);
  assert.equal(get(0, days.length + 3), null);
});

const statusSource = await declaration("../app/TimesheetSelectionStatus.tsx", "TimesheetSelectionStatus", "function");
const statusJavascript = ts.transpileModule(`${statusSource}; return TimesheetSelectionStatus;`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
const SelectionStatus = new Function("React", "formatTimesheetHours", statusJavascript)(React, formatTimesheetHours);

test("existing totals label shows the selection sum without reserving another footer row", () => {
  const empty = renderToStaticMarkup(React.createElement(SelectionStatus, { summary: null }));
  assert.match(empty, /timesheet-selection-status/);
  assert.match(empty, /^<span[^>]*>Итого по дням<\/span>$/);
  assert.doesNotMatch(empty, /<output|Сумма:/);
  const fractional = renderToStaticMarkup(React.createElement(SelectionStatus, { summary: { sum: 0.1 + 0.2, count: 2 } }));
  assert.match(fractional, /aria-label="Сумма выделенных часов"/);
  assert.match(fractional, /class="timesheet-selection-caption">Сумма: <\/span>/);
  assert.match(fractional, /0,3<span class="timesheet-selection-unit"> ч<\/span>/);
  assert.doesNotMatch(fractional, /0000000000/);
  const zero = renderToStaticMarkup(React.createElement(SelectionStatus, { summary: { sum: 0, count: 1 } }));
  assert.match(zero, /Сумма выделенных часов: 0 ч/);
  assert.match(zero, /Ячеек: 1/);
  const negative = renderToStaticMarkup(React.createElement(SelectionStatus, { summary: { sum: -1.25, count: 1 } }));
  assert.match(negative, /Сумма выделенных часов: -1,25 ч/);
});

test("selected metadata stays clipped and discrepancy styles cannot reintroduce red frames", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const mismatchRules = rules.filter(([, selector]) => /td\.mismatch/.test(selector));
  assert.ok(mismatchRules.length >= 2);
  for (const [, selector, declarations] of mismatchRules) {
    assert.doesNotMatch(declarations, /(?:box-shadow|outline)\s*:/, `No discrepancy frame in ${selector.trim()}`);
  }
  const overflowRules = rules.filter(([, selector, declarations]) => /timesheet-cell-selected/.test(selector) && /overflow\s*:\s*visible/.test(declarations));
  assert.equal(overflowRules.length, 1, "Only the actual external dropdown may overflow a selected cell");
  assert.match(overflowRules[0][1], /:has\(> \.timesheet-cell-dropdown\)/);
});
