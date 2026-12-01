import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { buildEquipmentTimesheetRange, monthKeysInRange } from "../app/timesheetExportRange.ts";

const source = await readFile(new URL("../app/ExcelExportPreview.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("ExcelExportPreview.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let loader;
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "loadExportRange") loader = node;
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(loader);
const compiled = ts.transpileModule(loader.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const unit = { id: 7, equipmentType: "Кран", brand: "QA", model: "Тест", organization: "QA", registrationNumber: "А001" };
const entry = { ...unit, equipmentId: unit.id, workDate: "2032-10-31", hours: 8, subworkTypeName: "Работы" };
const months = () => [
  { month: "2032-10", units: [unit], entries: [entry], marks: [] },
  { month: "2032-11", units: [unit], entries: [], marks: [] },
];
function fixture(responseBody, { equipmentIds } = {}) {
  let result, error = "";
  const calls = [];
  const original = { workbook: { kind: "equipment-timesheet", siteName: "QA", dates: ["2032-10-01", "2032-10-31"] },
    source: { kind: "equipment-timesheet", siteId: 3, ...(equipmentIds ? { equipmentIds } : {}) } };
  const environment = {
    payload: original, baseTimesheetPayload: original, monthKeysInRange, buildEquipmentTimesheetRange,
    rangeInsideDates: (dates, start, end) => start >= dates[0] && end <= dates.at(-1),
    periodText: (start, end) => `${start} — ${end}`, dateHeaders: dates => dates, excelFileName: name => name,
    setRangeLoading() {}, setDownloadError() {}, setDownloaded() {}, setWaitingForEnd() {}, setCalendarOpen() {},
    setPayload(value) { result = value; }, setRangeError(value) { error = value; },
    async fetch(url) { calls.push(url); return Response.json(responseBody); },
  };
  return {
    load: new Function(...Object.keys(environment), `${compiled}\nreturn loadExportRange;`)(...Object.values(environment)),
    calls, result: () => result, error: () => error,
  };
}

test("actual Excel loader requests one equipment range and preserves accounting totals", async () => {
  const state = fixture({ months: months() });
  await state.load("2032-10-31", "2032-11-01");
  assert.equal(state.error(), "");
  assert.equal(state.calls.length, 1, "separate monthly requests cannot provide a common snapshot");
  const url = new URL(state.calls[0], "http://localhost");
  assert.equal(url.pathname, "/api/equipment");
  assert.equal(url.searchParams.get("startMonth"), "2032-10");
  assert.equal(url.searchParams.get("endMonth"), "2032-11");
  assert.equal(url.searchParams.has("month"), false);
  assert.equal(state.result().workbook.totalHours, 8);
  assert.deepEqual(state.result().workbook.rows[0].dailyValues, [8, ""]);
});

test("actual Excel loader refuses incomplete, duplicate and reversed month responses", async () => {
  const valid = months();
  for (const payload of [{}, { months: [valid[0]] }, { months: [valid[0], valid[0]] }, { months: [...valid].reverse() }]) {
    const state = fixture(payload);
    await state.load("2032-10-31", "2032-11-01");
    assert.match(state.error(), /неполный табель/i);
    assert.equal(state.result(), undefined, "bad response must not replace the existing export preview");
  }
});

test("range export retains the selected equipment filter across every month", async () => {
  const body = months();
  const other = { ...unit, id: 8, registrationNumber: "Б002" };
  body[0].units.push(other);
  body[0].entries.push({ ...entry, equipmentId: 8, hours: 9 });
  body[1].marks.push({ equipmentId: 8, workDate: "2032-11-01", productiveHours: 10, downtimeHours: 2, note: "", updatedBy: "QA" });
  const state = fixture({ months: body }, { equipmentIds: [7] });
  await state.load("2032-10-31", "2032-11-01");
  assert.equal(state.error(), "");
  assert.equal(state.result().workbook.totalHours, 8);
  assert.equal(state.result().workbook.rows.length, 1);
});
