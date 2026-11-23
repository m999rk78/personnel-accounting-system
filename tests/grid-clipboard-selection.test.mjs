import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { selectedSpreadsheetCells, spreadsheetSelectionValues, toggleSpreadsheetCell } from "../app/gridMultiSelection.ts";
import { isStructuralSpreadsheetRow, spreadsheetDataColumns, spreadsheetHeaderValues, spreadsheetPointRowIndex } from "../app/gridSpreadsheetRows.ts";
import { parseSpreadsheetText, serializeSpreadsheetText, spreadsheetClipboardHtml } from "../app/spreadsheetClipboard.ts";

const source = ts.createSourceFile("GridFilters.tsx", await readFile(new URL("../app/GridFilters.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function declaration(name) {
  let found;
  const visit = node => {
    if (!found && (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name?.getText(source) === name) found = node;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(found, `Missing actual grid callback: ${name}`);
  return ts.isVariableDeclaration(found) ? found.initializer.getText(source) : found.getText(source);
}
function bind(name, environment) {
  const code = ts.transpileModule(`return (${declaration(name)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return Function(...Object.keys(environment), code)(...Object.values(environment));
}

/** AG's native clipboard knows only its focused cell. The real grid callbacks
 * must serialize the independently selected model, including virtual rows. */
function harness({ rows = 8, includeHeaders = false, format = "excel", fail = false } = {}) {
  const fields = ["zone", "welders", "installers", "other", "total"];
  const names = ["Зона", "Сварщики", "Монтажники", "Прочие", "Всего"];
  const data = Array.from({ length: rows }, (_, index) => ({
    id: `zone-${index}`, rowIndex: index,
    data: { zone: index === 0 ? "29-36-RD-700/3-ONHP-PI-TK1" : `Зона ${index + 1}`, welders: `${index + 10},5`, installers: String(index + 20), other: "0", total: `${index * 2 + 30},5` },
  }));
  const columns = ["ag-Grid-SelectionColumn", ...fields, "actions"].map(id => ({
    getColId: () => id,
    getColDef: () => ({ headerName: names[fields.indexOf(id)], type: id === "zone" ? undefined : id === "installers" ? ["numericColumn"] : "numericColumn" }),
  }));
  const reads = [], writes = [], notices = [];
  const api = {
    getAllDisplayedColumns: () => columns,
    getDisplayedRowAtIndex: index => data[index],
    getRowNode: id => data.find(row => row.id === id),
    getCellValue: ({ rowNode, colKey, useFormatter }) => {
      assert.equal(useFormatter, true);
      const id = colKey.getColId(); reads.push([rowNode.id, id]); return rowNode.data[id];
    },
    getDisplayNameForColumn: (column, location) => { assert.equal(location, "header"); return names[fields.indexOf(column.getColId())]; },
    getFocusedCell: () => ({ column: columns.find(column => column.getColId() === "zone"), rowIndex: 0 }),
  };
  const selectionRef = { current: null }, selectionIncludesHeaders = { current: includeHeaders }, lastHeaderClipboard = { current: null };
  const environment = {
    api, selectionRef, selectionIncludesHeaders, lastHeaderClipboard, spreadsheetClipboardFormat: format,
    useCallback: callback => callback,
    spreadsheetDataColumns, spreadsheetPointRowIndex, isStructuralSpreadsheetRow, spreadsheetHeaderValues,
    selectedSpreadsheetCells, spreadsheetSelectionValues, serializeSpreadsheetText, spreadsheetClipboardHtml,
    writeTableClipboardText: (text, html) => { writes.push({ text, html }); return fail ? Promise.reject(new Error("Clipboard access denied")) : Promise.resolve(); },
    showCopyToast: message => notices.push(message),
  };
  environment.spreadsheetColumns = bind("spreadsheetColumns", environment);
  environment.spreadsheetBounds = bind("spreadsheetBounds", environment);
  environment.selectedText = bind("selectedText", environment);
  environment.selectedClipboardHtml = bind("selectedClipboardHtml", environment);
  const send = bind("sendSelectionToClipboard", environment);
  const point = (rowIndex, columnId) => ({ rowIndex, rowId: data[rowIndex]?.id, columnId });
  return {
    api, fields, data, reads, writes, notices, selectionRef, selectionIncludesHeaders, lastHeaderClipboard, point, send,
    range(startRow = 0, startColumn = "zone", endRow = data.length - 1, endColumn = "total") {
      selectionRef.current = { start: point(startRow, startColumn), end: point(endRow, endColumn) };
    },
    async copy(nativeData = data[0]?.data.zone ?? "Нативная ячейка") { send({ data: nativeData }); await Promise.resolve(); },
  };
}
const dimensions = html => [...html.matchAll(/<tr>(.*?)<\/tr>/gs)].map(row => [...row[1].matchAll(/<td(?:\s[^>]*)?>/g)].length);

test("native AG copy of a focused first cell writes the complete 8 by 5 selected range in both formats", async () => {
  const ui = harness(); ui.range();
  await ui.copy();
  assert.equal(ui.writes.length, 1, "one authoritative clipboard write, rather than competing native and custom payloads");
  const { text, html } = ui.writes[0];
  assert.deepEqual(parseSpreadsheetText(text), ui.data.map(row => ui.fields.map(id => row.data[id])));
  assert.deepEqual(dimensions(html), Array(8).fill(5));
  assert.ok(html.includes(ui.data.at(-1).data.zone), "Excel's HTML format must include the last selected row too");
  assert.match(html, /x:num="10\.5">10,5<\/td>/);
  assert.equal(ui.reads.length, 40);
  assert.deepEqual(ui.notices, ["Скопировано"]);
});

test("a reversed selected rectangle copies only its chosen rows and columns in display order", async () => {
  const ui = harness(); ui.range(6, "other", 2, "welders");
  await ui.copy("Нативная первая ячейка вне диапазона");
  const { text, html } = ui.writes[0];
  assert.deepEqual(parseSpreadsheetText(text), ui.data.slice(2, 7).map(row => [row.data.welders, row.data.installers, row.data.other]));
  assert.deepEqual(dimensions(html), Array(5).fill(3));
  assert.equal(ui.reads.length, 15);
  assert.doesNotMatch(text, /Нативная|Зона/);
});

test("disjoint Command/Ctrl selections keep holes empty and never leak unselected intersections", async () => {
  const ui = harness();
  for (const [rowIndex, columnId] of [[6, "total"], [1, "zone"], [1, "welders"]]) {
    ui.selectionRef.current = toggleSpreadsheetCell(ui.api, ui.selectionRef.current, ui.point(rowIndex, columnId));
  }
  await ui.copy();
  const { text, html } = ui.writes[0];
  assert.deepEqual(parseSpreadsheetText(text), [["Зона 2", "11,5", ""], ["", "", "42,5"]]);
  assert.deepEqual(dimensions(html), [3, 3]);
  assert.deepEqual(ui.reads, [["zone-1", "zone"], ["zone-1", "welders"], ["zone-6", "total"]]);
});

test("single selected cells override stale native focus and preserve a literal numeric zone label", async () => {
  const ui = harness(); ui.data[3].data.zone = "0012345678901234567890"; ui.range(3, "zone", 3, "zone");
  await ui.copy();
  assert.deepEqual(parseSpreadsheetText(ui.writes[0].text), [["0012345678901234567890"]]);
  assert.deepEqual(dimensions(ui.writes[0].html), [1]);
  assert.match(ui.writes[0].html, /mso-number-format:[^>]+>0012345678901234567890<\/td>/);
  assert.doesNotMatch(ui.writes[0].html, /x:num=/);
});

test("explicit selected headers and an empty table's header-only selection survive native clipboard entry", async () => {
  const ui = harness({ includeHeaders: true }); ui.range(0, "zone", 1, "total");
  await ui.copy();
  assert.deepEqual(parseSpreadsheetText(ui.writes[0].text)[0], ["Зона", "Сварщики", "Монтажники", "Прочие", "Всего"]);
  assert.deepEqual(dimensions(ui.writes[0].html), [5, 5, 5]);
  assert.equal(ui.lastHeaderClipboard.current, ui.writes[0].text);
  const empty = harness({ rows: 0, includeHeaders: true });
  await empty.copy("Нативный заголовок");
  assert.deepEqual(parseSpreadsheetText(empty.writes[0].text), [["Зона", "Сварщики", "Монтажники", "Прочие", "Всего"]]);
  assert.deepEqual(dimensions(empty.writes[0].html), [5]);
});

test("no custom selection preserves native AG clipboard data, including text-mode consumers", async () => {
  for (const format of ["excel", "text"]) {
    const ui = harness({ format });
    const nativeData = 'Нативная ячейка\t8,5\n"Другая\tячейка"\t9';
    await ui.copy(nativeData);
    assert.equal(ui.writes[0].text, nativeData);
    assert.equal(ui.reads.length, 0);
    if (format === "text") assert.equal(ui.writes[0].html, undefined);
    else assert.deepEqual(dimensions(ui.writes[0].html), [2, 2]);
  }
});

test("empty selected values do not fall back to a stale native cell", async () => {
  const ui = harness(); ui.data[4].data.zone = ""; ui.range(4, "zone", 4, "zone");
  await ui.copy("Старое значение активной ячейки");
  assert.equal(ui.writes[0].text, "");
  assert.deepEqual(dimensions(ui.writes[0].html), [1]);
});

test("clipboard failure reports an error without emitting a success message", async () => {
  const ui = harness({ fail: true }); ui.range();
  await ui.copy();
  assert.equal(parseSpreadsheetText(ui.writes[0].text).length, 8);
  assert.deepEqual(ui.notices, ["Не удалось скопировать"]);
});
