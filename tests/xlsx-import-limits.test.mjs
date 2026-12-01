import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { parseTableXlsx, createTableXlsx } from "../app/placementXlsx.ts";
import { createXlsxImportBudget, inspectXlsxXml, readBoundedXlsxStream, XLSX_IMPORT_LIMITS, XlsxImportLimitError } from "../app/xlsxImportLimits.ts";

const budget = (overrides = {}) => createXlsxImportBudget({ ...XLSX_IMPORT_LIMITS, ...overrides });
const workbookFile = (data) => new File([data], "test.xlsx");
const limitError = /Файл Excel слишком большой.*Разделите/;

test("XLSX file limit is checked before the file is read into memory", async () => {
  let reads = 0;
  await assert.rejects(parseTableXlsx({ size: XLSX_IMPORT_LIMITS.fileBytes + 1, async arrayBuffer() { reads++; throw new Error("must not read"); } }, ["Название"]), limitError);
  assert.equal(reads, 0);
});

test("ZIP declared part size, entry count and inconsistent directory are rejected before XML parsing", async () => {
  const original = new Uint8Array(await createTableXlsx("Тест", "Тест", ["Название"], [["Тест"]]).arrayBuffer());
  const mutate = (change) => { const bytes = original.slice(); const view = new DataView(bytes.buffer); const end = bytes.length - 22; change(view, end, view.getUint32(end + 16, true)); return workbookFile(bytes); };
  await assert.rejects(parseTableXlsx(mutate((view, _end, central) => view.setUint32(central + 24, XLSX_IMPORT_LIMITS.partBytes + 1, true)), ["Название"]), limitError);
  await assert.rejects(parseTableXlsx(mutate((view, end) => view.setUint16(end + 10, XLSX_IMPORT_LIMITS.archiveEntries + 1, true)), ["Название"]), limitError);
  await assert.rejects(parseTableXlsx(mutate((view, end) => view.setUint32(end + 12, 1, true)), ["Название"]), /корректным XLSX/);
});

test("ZIP total advertised bytes are bounded even when each part is individually allowed", () => {
  const limits = budget({ partBytes: 20, expandedBytes: 30 });
  limits.part(16);
  assert.throws(() => limits.part(16), limitError);
});

test("bounded DEFLATE reads preserve legitimate compressed payloads and reject false declared sizes", async () => {
  const source = new TextEncoder().encode("Название: проверка & XML. ".repeat(100));
  const packed = deflateRawSync(source);
  const inflate = () => new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  assert.deepEqual(await readBoundedXlsxStream(inflate(), source.length, budget()), source);
  await assert.rejects(readBoundedXlsxStream(inflate(), 16, budget()), XlsxImportLimitError);
  await assert.rejects(readBoundedXlsxStream(inflate(), source.length, budget({ partBytes: 128 })), XlsxImportLimitError);
});

test("stream cancels immediately at the limit rather than retaining remaining inflated data", async () => {
  let canceled = false;
  let produced = 0;
  const stream = new ReadableStream({
    pull(controller) { produced++; controller.enqueue(new Uint8Array(8)); },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  await assert.rejects(readBoundedXlsxStream(stream, 16, budget()), limitError);
  assert.equal(canceled, true);
  assert.equal(produced, 3);
});

test("actual expanded bytes share a budget across separate parts", async () => {
  const limits = budget({ expandedBytes: 12 });
  const stream = () => new Blob([new Uint8Array(8)]).stream();
  await readBoundedXlsxStream(stream(), 8, limits);
  await assert.rejects(readBoundedXlsxStream(stream(), 8, limits), limitError);
});

test("XML preflight rejects DTD/entity declarations and excessive nesting before DOM allocation", () => {
  assert.throws(() => inspectXlsxXml('<!DOCTYPE s [<!ENTITY value "data">]><s>&value;</s>', budget()), /объявления XML/);
  assert.throws(() => inspectXlsxXml("<a><b><c/></b></a>", budget({ xmlDepth: 2 })), limitError);
  assert.throws(() => inspectXlsxXml("<root><x/><y/></root>", budget({ xmlElements: 2 })), limitError);
  assert.throws(() => inspectXlsxXml("<root><x></root>", budget()), /структуру XLSX/);
});

test("XML counts rows, cells, sheets and shared strings with arbitrary namespace prefixes", () => {
  for (const [tag, setting] of [["row", "rows"], ["c", "cells"], ["sheet", "sheets"], ["si", "sharedStrings"]]) {
    const limits = budget({ [setting]: 2 });
    inspectXlsxXml(`<s:root xmlns:s="example"><s:${tag}/><s:${tag}/></s:root>`, limits);
    assert.throws(() => inspectXlsxXml(`<${tag}/>`, limits), limitError);
  }
});

test("preflight does not treat comments, CDATA, processing instructions or quoted > as XML nodes", () => {
  inspectXlsxXml('<?xml version="1.0"?><root note="a > b"><!-- <row/> --><![CDATA[<row/><c/>]]><row/></root>', budget({ rows: 1, cells: 0, xmlElements: 2 }));
});

test("cell text and repeated shared-string references cannot multiply beyond the text budget", () => {
  const limits = budget({ stringCharacters: 8, textCharacters: 12 });
  limits.text("12345678", false);
  limits.text("12345678");
  assert.throws(() => limits.text("12345678"), limitError);
  assert.throws(() => budget({ stringCharacters: 8 }).text("123456789"), limitError);
});
