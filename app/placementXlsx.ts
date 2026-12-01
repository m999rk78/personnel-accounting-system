import { parsePersonnelImportDate } from "./personnelImportDates.ts";
import { createXlsxImportBudget, inspectXlsxXml, readBoundedXlsxStream, XlsxImportLimitError, type XlsxImportBudget } from "./xlsxImportLimits.ts";

type CellValue = string | number;

export type PlacementExportRow = {
  workDate: string;
  employeeName: string;
  employmentType: string;
  department: string;
  positionSnapshot: string;
  shiftName: string;
  zoneName: string;
  mainWorkTypeName: string;
  subworkTypeName: string;
  masterName: string;
  hours: number;
  note: string;
};

export type EquipmentPlacementExportRow = {
  workDate: string;
  equipmentName: string;
  shiftName: string;
  zoneName: string;
  mainWorkTypeName: string;
  subworkTypeName: string;
  note: string;
  hours: number;
};

export type PlacementTemplateData = {
  employees: Array<{ fullName: string; employmentType: string; department: string; position: string }>;
  shifts: string[];
  zones: string[];
  mainWorkTypes: string[];
  subworkTypes: string[];
  workTypePairs?: Array<{ mainWorkTypeName: string; subworkTypeName: string }>;
  masters: string[];
};

export type EquipmentPlacementTemplateData = {
  equipmentNames: string[];
  shifts: string[];
  zones: string[];
  mainWorkTypes: string[];
  subworkTypes: string[];
  workTypePairs?: Array<{ mainWorkTypeName: string; subworkTypeName: string }>;
};

export type PlacementImportRow = {
  workDate: string;
  employeeName: string;
  shiftName: string;
  zoneName: string;
  mainWorkTypeName: string;
  subworkTypeName: string;
  masterName: string;
  hours: string;
  note: string;
};

export type EquipmentRegistryImportRow = {
  organization: string;
  equipmentType: string;
  brand: string;
  model: string;
  registrationNumber: string;
  projectName?: string;
  note: string;
};

export type EquipmentEntryImportRow = {
  workDate: string;
  equipmentName: string;
  shiftName: string;
  zoneName: string;
  mainWorkTypeName: string;
  subworkTypeName: string;
  note: string;
  hours: string;
};

export type PersonnelTimesheetExportRow = {
  /** Dates belonging to the row, used when narrowing an export preview. */
  rosterDates?: string[];
  employmentType: string;
  department: string;
  fullName: string;
  position: string;
  positionNote: string;
  dailyValues: CellValue[];
  dailyTimesheetHours: number[];
  dailyReportHours: number[];
  dailyReportTracked?: boolean[];
  dailyMasters: string[];
  timesheetHours: number;
  reportHours: number;
  masters: string;
};

export function personnelTimesheetExportDifference(row: Pick<PersonnelTimesheetExportRow, "employmentType" | "dailyReportTracked" | "dailyTimesheetHours" | "dailyReportHours" | "timesheetHours" | "reportHours">) {
  if (!row.dailyReportTracked) return row.employmentType.trim().toLocaleUpperCase("ru-RU") === "ОПР" ? row.timesheetHours - row.reportHours : 0;
  return row.dailyReportTracked.reduce((total, tracked, index) => total + (tracked
    ? (row.dailyTimesheetHours[index] ?? 0) - (row.dailyReportHours[index] ?? 0) : 0), 0);
}

export type EquipmentTimesheetExportRow = {
  equipmentName: string;
  organization: string;
  equipmentType?: string;
  registrationNumber?: string;
  dailyValues: CellValue[];
  dailyProductiveHours: number[];
  dailyDowntimeHours: number[];
  dailyReportHours?: number[];
  productiveHours: number;
  downtimeHours: number;
  reportHours?: number;
  totalHours: number;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const placementHeaders = ["Дата", "ФИО", "Смена", "Зона", "Вид работы", "Подвид работы", "Примечание", "Мастер", "Часы", "Тип - 2"];
const placementTemplateHeaders = ["Дата", "ФИО", "Тип", "Отдел", "Должность", "Смена", "Зона", "Вид работы", "Подвид работы", "Мастер", "Часы", "Примечание"];
const letters = "ABCDEFGHIJKL";

function columnLetter(index: number) {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(65 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

function cellXmlColumnIndex(value: string) {
  const lettersOnly = value.match(/<c r="([A-Z]+)\d+"/)?.[1] ?? "A";
  return [...lettersOnly].reduce((result, character) => result * 26 + character.charCodeAt(0) - 64, 0);
}

function xml(value: CellValue) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function uint16(value: number) {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, true);
  return bytes;
}

function uint32(value: number) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function join(parts: Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function zip(files: Array<{ name: string; content: string }>) {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const content = encoder.encode(file.content);
    const checksum = crc32(content);
    const local = join([uint32(0x04034b50), uint16(20), uint16(0x0800), uint16(0), uint16(0), uint16(0), uint32(checksum), uint32(content.length), uint32(content.length), uint16(name.length), uint16(0), name, content]);
    localParts.push(local);
    centralParts.push(join([uint32(0x02014b50), uint16(20), uint16(20), uint16(0x0800), uint16(0), uint16(0), uint16(0), uint32(checksum), uint32(content.length), uint32(content.length), uint16(name.length), uint16(0), uint16(0), uint16(0), uint16(0), uint32(0), uint32(offset), name]));
    offset += local.length;
  }
  const central = join(centralParts);
  return join([...localParts, central, join([uint32(0x06054b50), uint16(0), uint16(0), uint16(files.length), uint16(files.length), uint32(central.length), uint32(offset), uint16(0)])]);
}

function spreadsheetText(value: string) {
  return value.replace(/_x[0-9a-f]{4}_/gi, (escape) => `_x005F_${escape.slice(1)}`)
    // XML 1.0 forbids these controls; Excel stores them as escaped text.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\r\uFFFE\uFFFF]|\p{Surrogate}/gu, (character) => `_x${character.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}_`);
}

function cell(reference: string, value: CellValue, style = 0) {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`Ячейка ${reference}: некорректное числовое значение.`);
  if (typeof value === "number") return `<c r="${reference}" s="${style}"><v>${value}</v></c>`;
  return `<c r="${reference}" t="inlineStr" s="${style}"><is><t xml:space="preserve">${xml(spreadsheetText(value))}</t></is></c>`;
}

function formulaCell(reference: string, formula: string, cachedValue: number, style = 0) {
  return `<c r="${reference}" s="${style}"><f>${xml(formula.replace(/^=/, ""))}</f><v>${cachedValue}</v></c>`;
}

const placementStylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="dd"/><numFmt numFmtId="165" formatCode="[$-419]d\\ mmm;@"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Aptos Narrow"/><family val="2"/></font><font><b/><sz val="11"/><name val="Aptos Narrow"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FFC00000"/><name val="Aptos Narrow"/><family val="2"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF7E8CC"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE2F0D9"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="12"><border/><border><left style="hair"><color rgb="FFB7B7B7"/></left><right style="hair"><color rgb="FFB7B7B7"/></right><top style="hair"><color rgb="FFB7B7B7"/></top><bottom style="hair"><color rgb="FFB7B7B7"/></bottom></border><border><left style="double"><color rgb="FF7F7F7F"/></left><right style="hair"><color rgb="FFB7B7B7"/></right><top style="hair"><color rgb="FFB7B7B7"/></top><bottom style="hair"><color rgb="FFB7B7B7"/></bottom></border><border><left style="hair"><color rgb="FFB7B7B7"/></left><right style="double"><color rgb="FF7F7F7F"/></right><top style="hair"><color rgb="FFB7B7B7"/></top><bottom style="hair"><color rgb="FFB7B7B7"/></bottom></border><border><left style="double"><color rgb="FF7F7F7F"/></left><right style="hair"><color rgb="FFB7B7B7"/></right><top style="double"><color rgb="FF7F7F7F"/></top><bottom style="double"><color rgb="FF7F7F7F"/></bottom></border><border><left style="hair"><color rgb="FFB7B7B7"/></left><right style="hair"><color rgb="FFB7B7B7"/></right><top style="double"><color rgb="FF7F7F7F"/></top><bottom style="double"><color rgb="FF7F7F7F"/></bottom></border><border><left style="hair"><color rgb="FFB7B7B7"/></left><right style="double"><color rgb="FF7F7F7F"/></right><top style="double"><color rgb="FF7F7F7F"/></top><bottom style="double"><color rgb="FF7F7F7F"/></bottom></border><border><left style="double"><color rgb="FF7F7F7F"/></left><right style="hair"><color rgb="FFB7B7B7"/></right><bottom style="double"><color rgb="FF7F7F7F"/></bottom></border><border><left style="hair"><color rgb="FFB7B7B7"/></left><right style="hair"><color rgb="FFB7B7B7"/></right><bottom style="double"><color rgb="FF7F7F7F"/></bottom></border><border><left style="hair"><color rgb="FFB7B7B7"/></left><right style="double"><color rgb="FF7F7F7F"/></right><bottom style="double"><color rgb="FF7F7F7F"/></bottom></border><border><left style="double"><color rgb="FF7F7F7F"/></left><right style="double"><color rgb="FF7F7F7F"/></right><top style="hair"><color rgb="FFB7B7B7"/></top><bottom style="hair"><color rgb="FFB7B7B7"/></bottom></border><border><left style="double"><color rgb="FF7F7F7F"/></left><right style="double"><color rgb="FF7F7F7F"/></right><top style="double"><color rgb="FF7F7F7F"/></top><bottom style="double"><color rgb="FF7F7F7F"/></bottom></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="17"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="4" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="5" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="6" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="3" borderId="6" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="2" borderId="7" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="2" borderId="8" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="2" borderId="9" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="3" borderId="9" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="165" fontId="0" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="3" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="3" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="10" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="11" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs></styleSheet>';

const timesheetStylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="dd"/></numFmts>
  <fonts count="5">
    <font><sz val="12"/><name val="Aptos Display"/><family val="2"/></font>
    <font><b/><sz val="12"/><name val="Aptos Display"/><family val="2"/></font>
    <font><b/><sz val="12"/><color rgb="FFC00000"/><name val="Aptos Display"/><family val="2"/></font>
    <font><sz val="12"/><color rgb="FFFFFFFF"/><name val="Aptos Display"/><family val="2"/></font>
    <font><b/><sz val="12"/><color rgb="FFFFFFFF"/><name val="Aptos Display"/><family val="2"/></font>
  </fonts>
  <fills count="8">
    <fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF7E8CC"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2F0D9"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F4EA"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFCE8E6"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF666666"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border/><border><left style="hair"><color rgb="FFB7B7B7"/></left><right style="hair"><color rgb="FFB7B7B7"/></right><top style="hair"><color rgb="FFB7B7B7"/></top><bottom style="hair"><color rgb="FFB7B7B7"/></bottom></border>
    <border><left style="double"><color rgb="FF777777"/></left><right style="double"><color rgb="FF777777"/></right><top style="double"><color rgb="FF777777"/></top><bottom style="double"><color rgb="FF777777"/></bottom></border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="17">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="1" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="2" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="7" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="5" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="6" borderId="2" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="4" fillId="6" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="5" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="1" fillId="3" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;

function safeSheetName(value: string, fallback: string) {
  return [...value].map((character) => character.charCodeAt(0) < 32 || "\\/?*[]:".includes(character) ? " " : character).join("").replace(/^'+|'+$/g, "").trim().slice(0, 31) || fallback;
}

function workbookFiles(sheet1: string, sheet2?: string, sheet1Name = "Расстановка", sheet2Name = "Справочники", stylesXml?: string) {
  sheet1Name = safeSheetName(sheet1Name, "Лист 1");
  sheet2Name = safeSheetName(sheet2Name, "Лист 2");
  if (sheet1Name.toLocaleLowerCase() === sheet2Name.toLocaleLowerCase()) sheet2Name = `${sheet2Name.slice(0, 29)} 2`;
  const hasReferences = Boolean(sheet2);
  const sheetOverride = hasReferences ? '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' : "";
  const secondSheet = hasReferences ? `<sheet name="${xml(sheet2Name)}" sheetId="2" r:id="rId2"/>` : "";
  const secondRelationship = hasReferences ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' : "";
  const styleId = hasReferences ? "rId3" : "rId2";
  const files = [
    { name: "[Content_Types].xml", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>${sheetOverride}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>` },
    { name: "_rels/.rels", content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: "xl/workbook.xml", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(sheet1Name)}" sheetId="1" r:id="rId1"/>${secondSheet}</sheets><calcPr calcId="191029" calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>${secondRelationship}<Relationship Id="${styleId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: "xl/styles.xml", content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd"/></numFmts><fonts count="7"><font><sz val="10"/><name val="Arial"/></font><font><b/><sz val="16"/><color rgb="FF24272A"/><name val="Arial"/></font><font><b/><sz val="10"/><color rgb="FF24272A"/><name val="Arial"/></font><font><b/><sz val="11"/><color rgb="FF173E27"/><name val="Aptos"/></font><font><sz val="10"/><color rgb="FF24272A"/><name val="Aptos"/></font><font><b/><sz val="10"/><color rgb="FF24272A"/><name val="Aptos"/></font><font><b/><sz val="10"/><color rgb="FFC00000"/><name val="Aptos"/></font></fonts><fills count="9"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2AD24"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFC6EFCE"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE2F0D9"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF7FBF7"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE2F0D9"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFCE8E6"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="4"><border/><border><left style="thin"><color rgb="FFD9D9D6"/></left><right style="thin"><color rgb="FFD9D9D6"/></right><top style="thin"><color rgb="FFD9D9D6"/></top><bottom style="thin"><color rgb="FFD9D9D6"/></bottom></border><border><left style="thin"><color rgb="FFA6A6A6"/></left><right style="thin"><color rgb="FFA6A6A6"/></right><top style="thin"><color rgb="FFA6A6A6"/></top><bottom style="thin"><color rgb="FFA6A6A6"/></bottom></border><border><left style="medium"><color rgb="FF7F7F7F"/></left><right style="medium"><color rgb="FF7F7F7F"/></right><top style="medium"><color rgb="FF7F7F7F"/></top><bottom style="medium"><color rgb="FF7F7F7F"/></bottom></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="16"><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="3" fillId="3" borderId="3" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="164" fontId="3" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="5" fillId="4" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="4" fillId="5" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="4" fillId="5" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="4" fillId="6" borderId="2" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="5" fillId="7" borderId="3" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="6" fillId="8" borderId="3" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="4" fillId="5" borderId="3" xfId="0" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="5" fillId="7" borderId="3" xfId="0" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf><xf numFmtId="0" fontId="5" fillId="7" borderId="3" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="6" fillId="8" borderId="3" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf></cellXfs></styleSheet>' },
    { name: "xl/worksheets/sheet1.xml", content: sheet1 },
  ];
  const styles = files.find((file) => file.name === "xl/styles.xml")!;
  styles.content = stylesXml ?? styles.content;
  // All three style families share base xf 0. Register it as Excel's Normal
  // style so spreadsheet readers do not invent a replacement default style.
  if (!/<cellStyles\b/.test(styles.content)) styles.content = styles.content.replace("</cellXfs>", '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>');
  if (sheet2) files.push({ name: "xl/worksheets/sheet2.xml", content: sheet2 });
  return files;
}

function downloadBlob(bytes: Uint8Array) {
  return new Blob([bytes.slice().buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}

export function createPlacementXlsx(siteName: string, rangeStart: string, rangeEnd: string, rows: PlacementExportRow[]) {
  void siteName; void rangeStart; void rangeEnd;
  const lastRow = Math.max(4, rows.length + 3);
  const totalHours = rows.reduce((sum, row) => sum + Number(row.hours || 0), 0);
  const dataRows = rows.map((row, index) => {
    const rowNumber = index + 4;
    return `<row r="${rowNumber}" ht="16">${cell(`B${rowNumber}`, excelDateSerial(row.workDate), 11)}${cell(`C${rowNumber}`, row.employeeName, 12)}${cell(`D${rowNumber}`, row.shiftName, 12)}${cell(`E${rowNumber}`, row.zoneName, 12)}${cell(`F${rowNumber}`, row.mainWorkTypeName, 12)}${cell(`G${rowNumber}`, row.subworkTypeName, 12)}${cell(`H${rowNumber}`, row.note, 12)}${cell(`I${rowNumber}`, row.masterName, 12)}${cell(`J${rowNumber}`, row.hours, 15)}${cell(`K${rowNumber}`, row.positionSnapshot, 14)}</row>`;
  }).join("");
  const headerCells = placementHeaders.map((header, index) => cell(`${columnLetter(index + 1)}2`, header, index === 0 ? 3 : index === placementHeaders.length - 1 ? 6 : index === 8 ? 16 : 4)).join("");
  const filterCells = placementHeaders.map((_, index) => cell(`${columnLetter(index + 1)}3`, "-", index === 0 ? 7 : index === placementHeaders.length - 1 ? 10 : 8)).join("");
  const worksheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="B1:K${lastRow}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="3" topLeftCell="B4" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/><cols><col min="1" max="1" width="2.832" customWidth="1"/><col min="2" max="2" width="9.164" customWidth="1"/><col min="3" max="3" width="32.5" customWidth="1"/><col min="4" max="4" width="11" customWidth="1"/><col min="5" max="5" width="19.832" customWidth="1"/><col min="6" max="6" width="42.832" customWidth="1"/><col min="7" max="7" width="38.5" customWidth="1"/><col min="8" max="8" width="31.332" customWidth="1"/><col min="9" max="9" width="30.164" customWidth="1"/><col min="10" max="10" width="9" customWidth="1"/><col min="11" max="11" width="56.164" customWidth="1"/></cols><sheetData><row r="1" ht="16">${cell("I1", "ИТОГО ПО ФИЛЬТРУ", 1)}${formulaCell("J1", `SUBTOTAL(9,J4:J${lastRow})`, totalHours, 2)}</row><row r="2" ht="28">${headerCells}</row><row r="3" ht="12">${filterCells}</row>${dataRows}</sheetData><autoFilter ref="B3:K${lastRow}"/></worksheet>`;
  return downloadBlob(zip(workbookFiles(worksheet, undefined, "Расстановка1", "Справочники", placementStylesXml)));
}

export function createEquipmentPlacementXlsx(siteName: string, rangeStart: string, rangeEnd: string, rows: EquipmentPlacementExportRow[]) {
  void siteName; void rangeStart; void rangeEnd;
  const headers = ["Дата", "Уникальное наименование единицы", "Смена", "Зона", "Вид работы", "Подвид работы", "Примечание", "Часы"];
  const lastRow = Math.max(4, rows.length + 3);
  const totalHours = rows.reduce((sum, row) => sum + Number(row.hours || 0), 0);
  const dataRows = rows.map((row, index) => {
    const rowNumber = index + 4;
    return `<row r="${rowNumber}" ht="16">${cell(`B${rowNumber}`, excelDateSerial(row.workDate), 11)}${cell(`C${rowNumber}`, row.equipmentName, 12)}${cell(`D${rowNumber}`, row.shiftName, 12)}${cell(`E${rowNumber}`, row.zoneName, 12)}${cell(`F${rowNumber}`, row.mainWorkTypeName, 12)}${cell(`G${rowNumber}`, row.subworkTypeName, 12)}${cell(`H${rowNumber}`, row.note, 12)}${cell(`I${rowNumber}`, row.hours, 13)}</row>`;
  }).join("");
  const headerCells = headers.map((header, index) => cell(`${columnLetter(index + 1)}2`, header, index === 0 ? 3 : index === headers.length - 1 ? 5 : 4)).join("");
  const filterCells = headers.map((_, index) => cell(`${columnLetter(index + 1)}3`, "-", index === 0 ? 7 : index === headers.length - 1 ? 9 : 8)).join("");
  const worksheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="B1:I${lastRow}"/><sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="3" topLeftCell="B4" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/><cols><col min="1" max="1" width="2.832" customWidth="1"/><col min="2" max="2" width="8.664" customWidth="1"/><col min="3" max="3" width="46.664" customWidth="1"/><col min="4" max="4" width="11" customWidth="1"/><col min="5" max="5" width="19.832" customWidth="1"/><col min="6" max="6" width="42.832" customWidth="1"/><col min="7" max="7" width="37.5" customWidth="1"/><col min="8" max="8" width="31.332" customWidth="1"/><col min="9" max="9" width="9" customWidth="1"/></cols><sheetData><row r="1" ht="16">${cell("F1", "ИТОГО ПО ФИЛЬТРУ", 1)}${formulaCell("I1", `SUBTOTAL(9,I4:I${lastRow})`, totalHours, 2)}</row><row r="2" ht="28">${headerCells}</row><row r="3" ht="12">${filterCells}</row>${dataRows}</sheetData><autoFilter ref="B3:I${lastRow}"/></worksheet>`;
  return downloadBlob(zip(workbookFiles(worksheet, undefined, "Расстановка2", "Справочники", placementStylesXml)));
}

export function createPlacementTemplateXlsx(siteName: string, workDate: string, data: PlacementTemplateData) {
  const blankRows = Array.from({ length: 100 }, (_, index) => {
    const rowNumber = index + 5;
    return `<row r="${rowNumber}" ht="24">${cell(`A${rowNumber}`, workDate)}${Array.from({ length: 11 }, (__, column) => cell(`${letters[column + 1]}${rowNumber}`, "")).join("")}</row>`;
  }).join("");
  const sheet1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="1" width="13" customWidth="1"/><col min="2" max="2" width="34" customWidth="1"/><col min="3" max="4" width="13" customWidth="1"/><col min="5" max="5" width="34" customWidth="1"/><col min="6" max="7" width="18" customWidth="1"/><col min="8" max="10" width="30" customWidth="1"/><col min="11" max="11" width="10" customWidth="1"/><col min="12" max="12" width="28" customWidth="1"/></cols><sheetData><row r="1" ht="34">${cell("A1", `Шаблон отчёта персонала — ${siteName}`, 1)}</row><row r="2" ht="22">${cell("A2", "Дата в каждой строке определяет день отчёта. Тип, отдел и должность система подставит по ФИО.", 0)}</row><row r="4" ht="30">${placementTemplateHeaders.map((header, index) => cell(`${letters[index]}4`, header, 2)).join("")}</row>${blankRows}</sheetData><autoFilter ref="A4:L104"/><mergeCells count="2"><mergeCell ref="A1:L1"/><mergeCell ref="A2:L2"/></mergeCells></worksheet>`;
  const referenceRows = Math.max(data.employees.length, data.shifts.length, data.zones.length, data.mainWorkTypes.length, data.subworkTypes.length, data.workTypePairs?.length ?? 0, data.masters.length);
  const references = Array.from({ length: referenceRows }, (_, index) => `<row r="${index + 2}">${cell(`A${index + 2}`, data.employees[index]?.fullName ?? "")}${cell(`B${index + 2}`, data.employees[index]?.employmentType ?? "")}${cell(`C${index + 2}`, data.employees[index]?.department ?? "")}${cell(`D${index + 2}`, data.employees[index]?.position ?? "")}${cell(`E${index + 2}`, data.shifts[index] ?? "")}${cell(`F${index + 2}`, data.zones[index] ?? "")}${cell(`G${index + 2}`, data.workTypePairs ? data.workTypePairs[index]?.mainWorkTypeName ?? "" : data.mainWorkTypes[index] ?? "")}${cell(`H${index + 2}`, data.workTypePairs ? data.workTypePairs[index]?.subworkTypeName ?? "" : data.subworkTypes[index] ?? "")}${cell(`I${index + 2}`, data.masters[index] ?? "")}</row>`).join("");
  const sheet2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="34" customWidth="1"/><col min="2" max="3" width="14" customWidth="1"/><col min="4" max="4" width="34" customWidth="1"/><col min="5" max="6" width="22" customWidth="1"/><col min="7" max="9" width="34" customWidth="1"/></cols><sheetData><row r="1">${["ФИО", "Тип", "Отдел", "Должность", "Смена", "Зона", "Вид работы", "Подвид работы", "Мастер"].map((header, index) => cell(`${"ABCDEFGHI"[index]}1`, header, 2)).join("")}</row>${references}</sheetData><autoFilter ref="A1:I${Math.max(2, referenceRows + 1)}"/></worksheet>`;
  return downloadBlob(zip(workbookFiles(sheet1, sheet2)));
}

export function createEquipmentPlacementTemplateXlsx(siteName: string, workDate: string, data: EquipmentPlacementTemplateData) {
  const headers = ["Дата", "Уникальное наименование единицы", "Смена", "Зона", "Вид работы", "Подвид работы", "Примечание", "Часы"];
  const blanks = Array.from({ length: 100 }, (_, index) => {
    const rowNumber = index + 5;
    return `<row r="${rowNumber}" ht="24">${headers.map((_, column) => cell(`${columnLetter(column)}${rowNumber}`, column === 0 ? workDate : "")).join("")}</row>`;
  }).join("");
  const sheet1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="1" width="14" customWidth="1"/><col min="2" max="2" width="60" customWidth="1"/><col min="3" max="4" width="22" customWidth="1"/><col min="5" max="6" width="40" customWidth="1"/><col min="7" max="7" width="36" customWidth="1"/><col min="8" max="8" width="12" customWidth="1"/></cols><sheetData><row r="1" ht="34">${cell("A1", `Шаблон отчёта техники — ${siteName}`, 1)}</row><row r="2" ht="24">${cell("A2", "Технику и работы скопируйте с листа «Справочники». Подвид должен относиться к выбранному виду работы.")}</row><row r="4" ht="30">${headers.map((header, column) => cell(`${columnLetter(column)}4`, header, 2)).join("")}</row>${blanks}</sheetData><autoFilter ref="A4:H104"/><mergeCells count="2"><mergeCell ref="A1:H1"/><mergeCell ref="A2:H2"/></mergeCells></worksheet>`;
  const referenceHeaders = ["Уникальное наименование единицы", "Смена", "Зона", "Вид работы", "Подвид работы"];
  const count = Math.max(data.equipmentNames.length, data.shifts.length, data.zones.length, data.workTypePairs?.length ?? data.mainWorkTypes.length, data.workTypePairs ? 0 : data.subworkTypes.length);
  const referenceRows = Array.from({ length: count }, (_, index) => {
    const values = [data.equipmentNames[index] ?? "", data.shifts[index] ?? "", data.zones[index] ?? "", data.workTypePairs ? data.workTypePairs[index]?.mainWorkTypeName ?? "" : data.mainWorkTypes[index] ?? "", data.workTypePairs ? data.workTypePairs[index]?.subworkTypeName ?? "" : data.subworkTypes[index] ?? ""];
    return `<row r="${index + 2}">${values.map((value, column) => cell(`${columnLetter(column)}${index + 2}`, value)).join("")}</row>`;
  }).join("");
  const sheet2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="60" customWidth="1"/><col min="2" max="3" width="22" customWidth="1"/><col min="4" max="5" width="40" customWidth="1"/></cols><sheetData><row r="1">${referenceHeaders.map((header, column) => cell(`${columnLetter(column)}1`, header, 2)).join("")}</row>${referenceRows}</sheetData><autoFilter ref="A1:E${Math.max(2, count + 1)}"/></worksheet>`;
  return downloadBlob(zip(workbookFiles(sheet1, sheet2, "Отчёт техники")));
}

export function createTableXlsx(sheetName: string, title: string, tableHeaders: string[], rows: CellValue[][], columnWidths?: number[]) {
  if (!tableHeaders.length) throw new Error("Не указаны столбцы таблицы для экспорта.");
  if (rows.some((values) => values.length > tableHeaders.length)) throw new Error("В строке экспорта больше значений, чем столбцов.");
  const lastLetter = columnLetter(tableHeaders.length - 1);
  const dataRows = rows.map((values, index) => {
    const rowNumber = index + 4;
    return `<row r="${rowNumber}" ht="24">${tableHeaders.map((_, column) => cell(`${columnLetter(column)}${rowNumber}`, values[column] ?? "")).join("")}</row>`;
  }).join("");
  const columns = tableHeaders.map((_, index) => `<col min="${index + 1}" max="${index + 1}" width="${columnWidths?.[index] ?? (index === 0 ? 36 : 24)}" customWidth="1"/>`).join("");
  const worksheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${columns}</cols><sheetData><row r="1" ht="34">${cell("A1", title, 1)}</row><row r="3" ht="30">${tableHeaders.map((header, index) => cell(`${columnLetter(index)}3`, header, 2)).join("")}</row>${dataRows}</sheetData><autoFilter ref="A3:${lastLetter}${Math.max(3, rows.length + 3)}"/>${tableHeaders.length > 1 ? `<mergeCells count="1"><mergeCell ref="A1:${lastLetter}1"/></mergeCells>` : ""}</worksheet>`;
  return downloadBlob(zip(workbookFiles(worksheet, undefined, sheetName)));
}

function excelDateSerial(date: string) {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000) + 25569;
}

function timesheetSheetName(dates: string[]) {
  const months = Array.from(new Set(dates.map((date) => date.slice(0, 7)).filter(Boolean)));
  if (!months.length) return "Табель";
  const monthName = (month: string, short = false) => {
    const value = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", month: short ? "short" : "long" }).format(new Date(`${month}-01T00:00:00Z`));
    return value.charAt(0).toLocaleUpperCase("ru-RU") + value.slice(1).replace(".", "");
  };
  if (months.length === 1) return monthName(months[0]);
  const first = months[0];
  const last = months.at(-1)!;
  const year = first.slice(0, 4) === last.slice(0, 4) ? last.slice(0, 4) : `${first.slice(0, 4)}–${last.slice(0, 4)}`;
  return `${monthName(first, true)}–${monthName(last, true)} ${year}`.slice(0, 31);
}

export function createPersonnelTimesheetXlsx(siteName: string, monthLabel: string, dates: string[], rows: PersonnelTimesheetExportRow[], dayTotals: number[], totalHours: number, totalDifference: number) {
  const dayStartColumn = 6;
  const dayColumnCount = Math.max(31, dates.length);
  const hoursColumn = dayStartColumn + dayColumnCount;
  const differenceColumn = hoursColumn + 1;
  const masterColumn = differenceColumn + 1;
  const panelLabelColumn = masterColumn + 2;
  const panelValueColumn = panelLabelColumn + 1;
  const panelStartColumn = panelLabelColumn + 3;
  const panelEndColumn = panelLabelColumn + 4;
  const reportHoursColumn = masterColumn + 7;
  const firstDayLetter = columnLetter(dayStartColumn);
  const lastDayLetter = columnLetter(dayStartColumn + dayColumnCount - 1);
  const hoursLetter = columnLetter(hoursColumn);
  const differenceLetter = columnLetter(differenceColumn);
  const masterLetter = columnLetter(masterColumn);
  const reportHoursLetter = columnLetter(reportHoursColumn);
  const headers = ["Тип", "Отдел", "Фамилия, имя, отчество", "Должность", "Примечание к должности"];
  const headerCells = headers.map((header, index) => cell(`${columnLetter(index + 1)}2`, header, 4)).join("");
  const dateCells = Array.from({ length: dayColumnCount }, (_, index) => dates[index]
    ? cell(`${columnLetter(dayStartColumn + index)}2`, excelDateSerial(dates[index]), 5)
    : cell(`${columnLetter(dayStartColumn + index)}2`, "", 5)).join("");
  const summaryHeaders = [
    cell(`${columnLetter(hoursColumn)}2`, "ЧАСЫ", 4),
    cell(`${columnLetter(differenceColumn)}2`, "РАСТ", 4),
    cell(`${columnLetter(masterColumn)}2`, "Мастер", 4),
    cell(`${columnLetter(panelLabelColumn)}2`, "Проверка", 4),
    cell(`${columnLetter(panelValueColumn)}2`, "Сумма", 4),
    cell(`${columnLetter(panelStartColumn)}2`, "Нач", 4),
    cell(`${columnLetter(panelEndColumn)}2`, "Кон", 4),
  ].join("");
  const firstDataRow = 4;
  const lastDataRow = rows.length + 3;
  const sumDataColumn = (column: string) => rows.length ? `SUM(${column}${firstDataRow}:${column}${lastDataRow})` : "0";
  const rowCells = new Map<number, string[]>();
  const rowHeights = new Map<number, number>([[1, 10.5], [2, 32], [3, 12]]);
  const addRowCells = (rowNumber: number, value: string) => rowCells.set(rowNumber, [...(rowCells.get(rowNumber) ?? []), value]);
  addRowCells(2, `${headerCells}${dateCells}${summaryHeaders}`);
  addRowCells(3, Array.from({ length: masterColumn }, (_, index) => cell(`${columnLetter(index + 1)}3`, "-", 6)).join(""));
  const dataRows = rows.map((row, index) => {
    const rowNumber = index + firstDataRow;
    const identityValues: CellValue[] = [row.employmentType, row.department, row.fullName, row.position, row.positionNote];
    const identityCells = identityValues.map((value, column) => cell(`${columnLetter(column + 1)}${rowNumber}`, value, 7)).join("");
    const dailyCells = Array.from({ length: dayColumnCount }, (_, dayIndex) => {
      const date = dates[dayIndex];
      const dayOfWeek = date ? new Date(`${date}T00:00:00Z`).getUTCDay() : -1;
      return cell(`${columnLetter(dayStartColumn + dayIndex)}${rowNumber}`, row.dailyValues[dayIndex] ?? "", dayOfWeek === 0 || dayOfWeek === 6 ? 9 : 8);
    }).join("");
    const difference = personnelTimesheetExportDifference(row);
    const trackedCells = row.dailyReportTracked ? [] as string[] : undefined;
    if (trackedCells) {
      // Excel SUM accepts at most 255 arguments; runs also keep a year-long
      // export compact when every day belongs to OPR.
      let runStart = -1;
      for (let dayIndex = 0; dayIndex <= dates.length; dayIndex++) {
        if (dayIndex < dates.length && row.dailyReportTracked?.[dayIndex]) {
          if (runStart < 0) runStart = dayIndex;
        } else if (runStart >= 0) {
          const first = `${columnLetter(dayStartColumn + runStart)}${rowNumber}`;
          const last = `${columnLetter(dayStartColumn + dayIndex - 1)}${rowNumber}`;
          trackedCells.push(first === last ? first : `${first}:${last}`);
          runStart = -1;
        }
      }
    }
    const trackedReportHours = row.dailyReportTracked?.reduce((total, tracked, index) => total + (tracked ? row.dailyReportHours[index] ?? 0 : 0), 0) ?? row.reportHours;
    const differenceFormula = trackedCells
      ? trackedCells.length ? `SUM(${trackedCells.join(",")})-${trackedReportHours}` : "0"
      : `IF(B${rowNumber}="ОПР",${hoursLetter}${rowNumber}-${reportHoursLetter}${rowNumber},0)`;
    rowHeights.set(rowNumber, 22);
    return `${identityCells}${dailyCells}${formulaCell(`${hoursLetter}${rowNumber}`, `SUM(${firstDayLetter}${rowNumber}:${lastDayLetter}${rowNumber})`, row.timesheetHours, 10)}${formulaCell(`${differenceLetter}${rowNumber}`, differenceFormula, difference, difference === 0 ? 14 : 15)}${cell(`${masterLetter}${rowNumber}`, row.masters, 12)}${cell(`${reportHoursLetter}${rowNumber}`, row.reportHours)}`;
  });
  dataRows.forEach((value, index) => addRowCells(index + firstDataRow, value));
  const totalsRow = Math.max(lastDataRow + 2, 8);
  addRowCells(totalsRow, `${cell(`B${totalsRow}`, "Итого", 10)}${Array.from({ length: dayColumnCount }, (_, index) => formulaCell(`${columnLetter(dayStartColumn + index)}${totalsRow}`, sumDataColumn(columnLetter(dayStartColumn + index)), dayTotals[index] ?? 0, 10)).join("")}${formulaCell(`${hoursLetter}${totalsRow}`, sumDataColumn(hoursLetter), totalHours, 10)}${formulaCell(`${differenceLetter}${totalsRow}`, sumDataColumn(differenceLetter), totalDifference, 10)}`);
  const reportHoursTotal = rows.reduce((sum, row) => sum + row.reportHours, 0);
  const firstDate = dates[0] ?? "";
  const lastDate = dates.at(-1) ?? firstDate;
  const formatShortDate = (value: string) => {
    const [year, month, day] = value.split("-");
    return value ? `${day}/${month}/${year.slice(-2)}` : "";
  };
  addRowCells(4, `${cell(`${columnLetter(panelLabelColumn)}4`, "Часы по табелю", 13)}${formulaCell(`${columnLetter(panelValueColumn)}4`, sumDataColumn(hoursLetter), totalHours, 15)}${cell(`${columnLetter(panelStartColumn)}4`, formatShortDate(firstDate), 14)}${cell(`${columnLetter(panelEndColumn)}4`, formatShortDate(lastDate), 14)}`);
  addRowCells(5, `${cell(`${columnLetter(panelLabelColumn)}5`, "Часы по расстановке", 13)}${formulaCell(`${columnLetter(panelValueColumn)}5`, sumDataColumn(reportHoursLetter), reportHoursTotal, 15)}`);
  addRowCells(6, `${cell(`${columnLetter(panelLabelColumn)}6`, "Итого по расстановке", 13)}${formulaCell(`${columnLetter(panelValueColumn)}6`, sumDataColumn(reportHoursLetter), reportHoursTotal, 15)}`);
  const columns = [
    '<col min="1" max="1" width="3" customWidth="1"/>',
    '<col min="2" max="2" width="10" customWidth="1"/>',
    '<col min="3" max="3" width="14" customWidth="1"/>',
    '<col min="4" max="4" width="34" customWidth="1"/>',
    '<col min="5" max="5" width="36" customWidth="1"/>',
    '<col min="6" max="6" width="16" customWidth="1"/>',
    ...Array.from({ length: dayColumnCount }, (_, index) => `<col min="${dayStartColumn + index + 1}" max="${dayStartColumn + index + 1}" width="5.5" customWidth="1"/>`),
    `<col min="${hoursColumn + 1}" max="${differenceColumn + 1}" width="10" customWidth="1"/>`,
    `<col min="${masterColumn + 1}" max="${masterColumn + 1}" width="28" customWidth="1"/>`,
    `<col min="${masterColumn + 2}" max="${masterColumn + 2}" width="3" customWidth="1"/>`,
    `<col min="${panelLabelColumn + 1}" max="${panelLabelColumn + 1}" width="21" customWidth="1"/>`,
    `<col min="${panelValueColumn + 1}" max="${panelValueColumn + 1}" width="11" customWidth="1"/>`,
    `<col min="${panelLabelColumn + 3}" max="${panelLabelColumn + 3}" width="3" customWidth="1"/>`,
    `<col min="${panelStartColumn + 1}" max="${panelEndColumn + 1}" width="13" customWidth="1"/>`,
    `<col min="${reportHoursColumn + 1}" max="${reportHoursColumn + 1}" width="0" hidden="1" customWidth="1"/>`,
  ].join("");
  const lastContentRow = totalsRow;
  const sheetRows = Array.from({ length: lastContentRow }, (_, index) => index + 1).map((rowNumber) => {
    const sortedCells = ((rowCells.get(rowNumber) ?? []).join("").match(/<c\b.*?<\/c>/g) ?? [])
      .sort((left, right) => cellXmlColumnIndex(left) - cellXmlColumnIndex(right));
    return `<row r="${rowNumber}"${rowHeights.has(rowNumber) ? ` ht="${rowHeights.get(rowNumber)}"` : ""}>${sortedCells.join("")}</row>`;
  }).join("");
  const worksheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="B2:${reportHoursLetter}${lastContentRow}"/><sheetViews><sheetView workbookViewId="0"><pane xSplit="6" ySplit="3" topLeftCell="G4" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="18"/><cols>${columns}</cols><sheetData>${sheetRows}</sheetData><autoFilter ref="B3:${masterLetter}${Math.max(3, lastDataRow)}"/><pageMargins left="0.25" right="0.25" top="0.5" bottom="0.5" header="0.2" footer="0.2"/><pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/><headerFooter><oddHeader>&amp;C${xml(`${siteName} — ${monthLabel}`)}</oddHeader></headerFooter></worksheet>`;
  return downloadBlob(zip(workbookFiles(worksheet, undefined, timesheetSheetName(dates), "Справочники", timesheetStylesXml)));
}

export function createEquipmentTimesheetXlsx(siteName: string, monthLabel: string, dates: string[], rows: EquipmentTimesheetExportRow[], dayTotals: number[], productiveTotal: number, downtimeTotal: number, totalHours: number) {
  const identityColumnCount = 4;
  const dayStartColumn = identityColumnCount;
  const dayColumnCount = Math.max(31, dates.length);
  const productiveColumn = dayStartColumn + dayColumnCount;
  const downtimeColumn = productiveColumn + 1;
  const differenceColumn = downtimeColumn + 1;
  const firstDataRow = 6;
  const lastDataRow = rows.length + 5;
  const totalsRow = lastDataRow + 2;
  const headerCells = ["Тип", "Уникальное наименование единицы", "ГРЗ"].map((header, index) => cell(`${columnLetter(index + 1)}4`, header, 4)).join("");
  const dateCells = Array.from({ length: dayColumnCount }, (_, index) => dates[index]
    ? cell(`${columnLetter(dayStartColumn + index)}4`, excelDateSerial(dates[index]), 5)
    : cell(`${columnLetter(dayStartColumn + index)}4`, "", 5)).join("");
  const summaryHeaders = [
    cell(`${columnLetter(productiveColumn)}4`, "ЧАСЫ", 4),
    cell(`${columnLetter(downtimeColumn)}4`, "ПРОСТОЙ", 4),
    cell(`${columnLetter(differenceColumn)}4`, "РАСТ", 4),
  ].join("");
  const metaCells = [
    cell("B2", monthLabel, 1),
    cell("C2", dates.length ? `${dates[0]} — ${dates.at(-1)}` : "", 3),
    cell("D2", "Дни недели:", 3),
    ...Array.from({ length: dayColumnCount }, (_, index) => {
      const date = dates[index];
      const weekday = date ? new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", weekday: "short" }).format(new Date(`${date}T00:00:00Z`)).replace(".", "") : "";
      return cell(`${columnLetter(dayStartColumn + index)}2`, weekday, 3);
    }),
  ].join("");
  const filterCells = Array.from({ length: differenceColumn }, (_, index) => cell(`${columnLetter(index + 1)}5`, "-", 6)).join("");
  const parseName = (row: EquipmentTimesheetExportRow) => {
    const slashParts = row.equipmentName.split("//").map((part) => part.trim());
    const bulletParts = row.equipmentName.split("•").map((part) => part.trim());
    return {
      type: row.equipmentType || (slashParts.length > 1 ? slashParts[0] : row.equipmentName.split(/\s+/)[0]) || "",
      registration: row.registrationNumber || slashParts[2] || bulletParts[1] || "",
    };
  };
  const dataRows = rows.map((row, index) => {
    const rowNumber = index + firstDataRow;
    const parsed = parseName(row);
    const productiveByDay = row.dailyProductiveHours;
    const downtimeByDay = row.dailyDowntimeHours;
    const identityCells = [parsed.type, row.equipmentName, parsed.registration]
      .map((value, column) => cell(`${columnLetter(column + 1)}${rowNumber}`, value, 7)).join("");
    const dailyCells = Array.from({ length: dayColumnCount }, (_, dayIndex) => {
      const date = dates[dayIndex];
      const dayOfWeek = date ? new Date(`${date}T00:00:00Z`).getUTCDay() : -1;
      const productive = productiveByDay[dayIndex] ?? 0;
      const downtime = downtimeByDay[dayIndex] ?? 0;
      const display = row.dailyValues[dayIndex] ?? (downtime ? (productive ? `${productive} / П ${downtime}` : `П ${downtime}`) : productive || "");
      return cell(`${columnLetter(dayStartColumn + dayIndex)}${rowNumber}`, display, dayOfWeek === 0 || dayOfWeek === 6 ? 9 : 8);
    }).join("");
    const reportHours = row.reportHours ?? row.totalHours;
    const difference = row.productiveHours + row.downtimeHours - reportHours;
    return `<row r="${rowNumber}" ht="20">${identityCells}${dailyCells}${cell(`${columnLetter(productiveColumn)}${rowNumber}`, row.productiveHours, 10)}${cell(`${columnLetter(downtimeColumn)}${rowNumber}`, row.downtimeHours, row.downtimeHours > 0 ? 11 : 10)}${formulaCell(`${columnLetter(differenceColumn)}${rowNumber}`, `${columnLetter(productiveColumn)}${rowNumber}+${columnLetter(downtimeColumn)}${rowNumber}-${reportHours}`, difference, difference === 0 ? 14 : 15)}</row>`;
  }).join("");
  const sumDataColumn = (column: string) => rows.length ? `SUM(${column}${firstDataRow}:${column}${lastDataRow})` : "0";
  const totalDifference = totalHours - rows.reduce((sum, row) => sum + (row.reportHours ?? row.totalHours), 0);
  const totalDailyCells = Array.from({ length: dayColumnCount }, (_, dayIndex) => cell(`${columnLetter(dayStartColumn + dayIndex)}${totalsRow}`, dayTotals[dayIndex] ?? 0, 10)).join("");
  const totals = `<row r="${totalsRow}" ht="24">${cell(`B${totalsRow}`, "Итого", 10)}${totalDailyCells}${formulaCell(`${columnLetter(productiveColumn)}${totalsRow}`, sumDataColumn(columnLetter(productiveColumn)), productiveTotal, 10)}${formulaCell(`${columnLetter(downtimeColumn)}${totalsRow}`, sumDataColumn(columnLetter(downtimeColumn)), downtimeTotal, 10)}${formulaCell(`${columnLetter(differenceColumn)}${totalsRow}`, sumDataColumn(columnLetter(differenceColumn)), totalDifference, totalDifference === 0 ? 14 : 15)}</row>`;
  const columns = [
    '<col min="1" max="1" width="3.164" customWidth="1"/>',
    '<col min="2" max="2" width="15.332" customWidth="1"/>',
    '<col min="3" max="3" width="54.164" customWidth="1"/>',
    '<col min="4" max="4" width="12.832" customWidth="1"/>',
    ...Array.from({ length: dayColumnCount }, (_, index) => `<col min="${dayStartColumn + index + 1}" max="${dayStartColumn + index + 1}" width="${index === 0 ? 3.664 : 13}" customWidth="1"/>`),
    `<col min="${productiveColumn + 1}" max="${differenceColumn + 1}" width="12.664" customWidth="1"/>`,
  ].join("");
  const lastColumn = columnLetter(differenceColumn);
  const worksheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="B2:${lastColumn}${totalsRow}"/><sheetViews><sheetView workbookViewId="0"><pane xSplit="4" ySplit="5" topLeftCell="E6" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="18"/><cols>${columns}</cols><sheetData><row r="1" ht="16"></row><row r="2" ht="18">${metaCells}</row><row r="3" ht="15"></row><row r="4" ht="32">${headerCells}${dateCells}${summaryHeaders}</row><row r="5" ht="12">${filterCells}</row>${dataRows}${totals}</sheetData><autoFilter ref="B5:${lastColumn}${Math.max(lastDataRow, 5)}"/><pageMargins left="0.25" right="0.25" top="0.5" bottom="0.5" header="0.2" footer="0.2"/><pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/><headerFooter><oddHeader>&amp;C${xml(`${siteName} — ${monthLabel}`)}</oddHeader></headerFooter></worksheet>`;
  return downloadBlob(zip(workbookFiles(worksheet, undefined, timesheetSheetName(dates), "Справочники", timesheetStylesXml)));
}

type ZipPart = { method: number; checksum: number; size: number; compressedSize: number; dataOffset: number };

function readZipParts(buffer: ArrayBuffer, budget: XlsxImportBudget) {
  budget.file(buffer.byteLength);
  const view = new DataView(buffer);
  const invalid = () => new Error("Файл не является корректным XLSX. Используйте книгу Excel в формате .xlsx.");
  const inBounds = (offset: number, length: number) => offset >= 0 && length >= 0 && offset + length <= buffer.byteLength;
  if (buffer.byteLength < 22) throw invalid();
  let eocd = buffer.byteLength - 22;
  const earliest = Math.max(0, eocd - 65_535);
  while (eocd >= earliest && !(view.getUint32(eocd, true) === 0x06054b50 && eocd + 22 + view.getUint16(eocd + 20, true) === buffer.byteLength)) eocd -= 1;
  if (eocd < earliest) throw invalid();
  if (view.getUint16(eocd + 4, true) || view.getUint16(eocd + 6, true)) throw invalid();
  const entries = view.getUint16(eocd + 10, true);
  budget.archive(entries);
  if (entries !== view.getUint16(eocd + 8, true)) throw invalid();
  const directoryStart = view.getUint32(eocd + 16, true);
  const directoryEnd = directoryStart + view.getUint32(eocd + 12, true);
  if (directoryEnd !== eocd) throw invalid();
  let offset = directoryStart;
  const parts = new Map<string, ZipPart>();
  for (let index = 0; index < entries; index += 1) {
    if (!inBounds(offset, 46) || view.getUint32(offset, true) !== 0x02014b50) throw invalid();
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const checksum = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    if (flags & 1) throw new Error("Книга XLSX защищена паролем. Сохраните копию без пароля для импорта.");
    budget.part(size);
    if (!inBounds(offset + 46, nameLength + extraLength + commentLength) || !inBounds(localOffset, 30) || view.getUint32(localOffset, true) !== 0x04034b50) throw invalid();
    const name = decoder.decode(new Uint8Array(buffer, offset + 46, nameLength));
    const localNameLength = view.getUint16(localOffset + 26, true);
    const dataOffset = localOffset + 30 + localNameLength + view.getUint16(localOffset + 28, true);
    if (!name || name.length > 1_024 || parts.has(name) || !inBounds(dataOffset, compressedSize) || dataOffset + compressedSize > directoryStart) throw invalid();
    if (view.getUint16(localOffset + 8, true) !== method || decoder.decode(new Uint8Array(buffer, localOffset + 30, localNameLength)) !== name) throw invalid();
    parts.set(name, { method, checksum, size, compressedSize, dataOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (offset !== directoryEnd) throw invalid();
  return async (name: string) => {
    const part = parts.get(name);
    if (!part) return null;
    const compressed = new Uint8Array(buffer, part.dataOffset, part.compressedSize);
    let bytes: Uint8Array;
    if (part.method === 0) {
      if (part.compressedSize !== part.size) throw invalid();
      budget.expanded(compressed.byteLength);
      bytes = compressed;
    }
    else if (part.method === 8) {
      try {
        const stream = new Blob([compressed.slice().buffer]).stream().pipeThrough(new DecompressionStream("deflate-raw" as CompressionFormat));
        bytes = await readBoundedXlsxStream(stream, part.size, budget);
      } catch (error) {
        if (error instanceof XlsxImportLimitError) throw error;
        throw new Error("Не удалось распаковать XLSX. Пересохраните файл в Excel и попробуйте снова.");
      }
    } else throw new Error("Этот способ сжатия XLSX пока не поддерживается.");
    if (bytes.length !== part.size || crc32(bytes) !== part.checksum) throw new Error("Файл XLSX повреждён. Скачайте или сохраните его ещё раз.");
    return decoder.decode(bytes);
  };
}

function normalizeHeader(value: string) {
  return value.trim().toLocaleLowerCase("ru-RU").replaceAll("ё", "е").replace(/\s+/g, " ");
}

function elementsByLocalName(container: Document | Element, name: string) {
  return Array.from(container.getElementsByTagNameNS("*", name));
}

function parseXml(parser: DOMParser, source: string, budget: XlsxImportBudget, label = "структуру XLSX") {
  inspectXlsxXml(source, budget);
  const document = parser.parseFromString(source, "application/xml");
  if (elementsByLocalName(document, "parsererror").length) throw new Error(`Не удалось прочитать ${label}.`);
  return document;
}

function spreadsheetString(container: Element, budget: XlsxImportBudget) {
  let encodedLength = 0;
  const value = elementsByLocalName(container, "t").filter((node) => {
    // Pronunciation guides are not part of the visible value of an Excel cell.
    for (let parent = node.parentElement; parent && parent !== container; parent = parent.parentElement) if (parent.localName === "rPh") return false;
    return true;
  }).map((node) => {
    const text = node.textContent ?? "";
    encodedLength += text.length;
    // Excel's _xHHHH_ escape takes seven characters per visible character.
    if (encodedLength > budget.limits.stringCharacters * 7) throw new XlsxImportLimitError(`более ${budget.limits.stringCharacters} символов в ячейке`);
    return text;
  }).join("").replace(/_x([0-9a-f]{4})_/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  return budget.text(value, false);
}

type WorksheetRow = { values: Map<number, string>; number: number; errors: Map<number, string> };

function readIntegerPaddingFormats(parser: DOMParser, source: string | null, budget: XlsxImportBudget) {
  const result = new Map<number, number>();
  if (!source) return result;
  const styles = parseXml(parser, source, budget, "форматы ячеек XLSX");
  const formats = new Map(elementsByLocalName(styles, "numFmt").map((format) => [Number(format.getAttribute("numFmtId")), format.getAttribute("formatCode") ?? ""]));
  const cellFormats = elementsByLocalName(styles, "cellXfs")[0];
  if (!cellFormats) return result;
  elementsByLocalName(cellFormats, "xf").forEach((format, index) => {
    const code = formats.get(Number(format.getAttribute("numFmtId"))) ?? "";
    // Interpret only the unambiguous integer mask. Date, decimal, conditional
    // and other custom formats retain their raw value for the import contract.
    if (format.getAttribute("applyNumberFormat") !== "0" && /^0{2,}$/.test(code)) {
      budget.text(code, false);
      result.set(index, code.length);
    }
  });
  return result;
}

function readWorksheetRows(document: Document, shared: string[], integerPadding: Map<number, number>, budget: XlsxImportBudget) {
  let previousRow = 0;
  return elementsByLocalName(document, "row").map((row): WorksheetRow => {
    const values = new Map<number, string>();
    const errors = new Map<number, string>();
    const number = Number(row.getAttribute("r")) || previousRow + 1;
    if (!Number.isSafeInteger(number) || number < 1 || number > 1_048_576) throw new Error("Некорректный номер строки в XLSX.");
    previousRow = number;
    let previousColumn = -1;
    for (const cellNode of elementsByLocalName(row, "c")) {
      const lettersOnly = cellNode.getAttribute("r")?.match(/^([A-Za-z]+)\d+$/)?.[1];
      let column = 0;
      if (lettersOnly) for (const character of lettersOnly.toUpperCase()) column = column * 26 + character.charCodeAt(0) - 64;
      column = lettersOnly ? column - 1 : previousColumn + 1;
      if (!Number.isSafeInteger(column) || column < 0 || column >= 16_384) throw new Error(`Строка Excel ${number}: некорректный номер столбца.`);
      previousColumn = column;
      const type = cellNode.getAttribute("t");
      const valueNode = elementsByLocalName(cellNode, "v")[0];
      const raw = valueNode?.textContent ?? "";
      const inline = elementsByLocalName(cellNode, "is")[0];
      if (type === "e") errors.set(column, `Ошибка формулы Excel (${raw || "неизвестная ошибка"}). Исправьте ячейку перед импортом.`);
      else if (elementsByLocalName(cellNode, "f").length && !valueNode && !inline) errors.set(column, "У формулы нет рассчитанного значения. Откройте и сохраните книгу в Excel перед импортом.");
      if (type === "s" && (raw.trim() === "" || !Number.isInteger(Number(raw)) || shared[Number(raw)] === undefined)) errors.set(column, "Повреждена ссылка на текст ячейки в XLSX.");
      let value = type === "inlineStr" ? (inline ? spreadsheetString(inline, budget) : "") : type === "s" ? shared[Number(raw)] ?? "" : raw.replace(/_x([0-9a-f]{4})_/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
      const padding = integerPadding.get(Number(cellNode.getAttribute("s") ?? 0));
      const numeric = Number(raw);
      if ((!type || type === "n") && padding && raw.trim() && Number.isSafeInteger(numeric)) {
        value = `${numeric < 0 ? "-" : ""}${String(Math.abs(numeric)).padStart(padding, "0")}`;
      }
      values.set(column, budget.text(value));
    }
    return { values, number, errors };
  });
}

function resolvePart(base: string, target: string) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.includes("\\")) throw new Error("Некорректная внутренняя ссылка в XLSX.");
  const segments = (target.startsWith("/") ? target.slice(1) : `${base.slice(0, base.lastIndexOf("/") + 1)}${target}`).split("/");
  const result: string[] = [];
  for (const segment of segments) {
    if (segment === "..") {
      if (!result.length) throw new Error("Некорректная внутренняя ссылка в XLSX.");
      result.pop();
    } else if (segment && segment !== ".") result.push(segment);
  }
  return result.join("/");
}

async function readWorkbook(file: File) {
  const budget = createXlsxImportBudget();
  budget.file(file.size);
  const readPart = readZipParts(await file.arrayBuffer(), budget);
  const parser = new DOMParser();
  const packageRelationsXml = await readPart("_rels/.rels");
  const packageRelations = packageRelationsXml ? elementsByLocalName(parseXml(parser, packageRelationsXml, budget), "Relationship") : [];
  const officeDocument = packageRelations.find((relation) => relation.getAttribute("Type")?.endsWith("/officeDocument") && relation.getAttribute("TargetMode") !== "External");
  const workbookPath = officeDocument ? resolvePart("", officeDocument.getAttribute("Target") ?? "") : "xl/workbook.xml";
  const workbookXml = await readPart(workbookPath);
  if (!workbookXml) throw new Error("В файле нет книги Excel. Используйте формат .xlsx.");
  const workbook = parseXml(parser, workbookXml, budget, "настройки книги XLSX");
  const date1904 = /^(1|true)$/i.test(elementsByLocalName(workbook, "workbookPr")[0]?.getAttribute("date1904") ?? "");
  const slash = workbookPath.lastIndexOf("/");
  const relationPath = `${workbookPath.slice(0, slash + 1)}_rels/${workbookPath.slice(slash + 1)}.rels`;
  const relationsXml = await readPart(relationPath);
  if (!relationsXml) throw new Error("В файле нет связей с листами Excel.");
  const relations = elementsByLocalName(parseXml(parser, relationsXml, budget), "Relationship").filter((relation) => relation.getAttribute("TargetMode") !== "External");
  const sharedRelation = relations.find((relation) => relation.getAttribute("Type")?.endsWith("/sharedStrings"));
  const sharedXml = await readPart(sharedRelation ? resolvePart(workbookPath, sharedRelation.getAttribute("Target") ?? "") : "xl/sharedStrings.xml");
  const stylesRelation = relations.find((relation) => relation.getAttribute("Type")?.endsWith("/styles"));
  const stylesXml = await readPart(stylesRelation ? resolvePart(workbookPath, stylesRelation.getAttribute("Target") ?? "") : "xl/styles.xml");
  const integerPadding = readIntegerPaddingFormats(parser, stylesXml, budget);
  const shared = sharedXml ? elementsByLocalName(parseXml(parser, sharedXml, budget, "текст ячеек XLSX"), "si").map((item) => budget.text(spreadsheetString(item, budget))) : [];
  const sheets: Array<{ name: string; path: string }> = [];
  for (const sheet of elementsByLocalName(workbook, "sheet")) {
    const relationId = Array.from(sheet.attributes).find((attribute) => attribute.localName === "id")?.value;
    const relation = relations.find((item) => item.getAttribute("Id") === relationId && item.getAttribute("Type")?.endsWith("/worksheet"));
    if (relation) sheets.push({ name: sheet.getAttribute("name") ?? "Лист", path: resolvePart(workbookPath, relation.getAttribute("Target") ?? "") });
  }
  if (!sheets.length) throw new Error("В файле нет листов Excel.");
  return {
    date1904,
    sheets,
    async readSheet(sheet: { name: string; path: string }) {
      const source = await readPart(sheet.path);
      if (!source) throw new Error(`В файле отсутствует лист «${sheet.name}».`);
      return readWorksheetRows(parseXml(parser, source, budget), shared, integerPadding, budget);
    },
  };
}

function headerColumns(row: WorksheetRow) {
  const columns = new Map<string, number>();
  for (const [column, value] of row.values) {
    const header = normalizeHeader(value);
    if (!header) continue;
    if (columns.has(header)) throw new Error(`Строка Excel ${row.number}: столбец «${value.trim()}» повторяется. Оставьте один столбец с этим названием.`);
    columns.set(header, column);
  }
  return columns;
}

function requiredCellErrors(row: WorksheetRow, columns: Array<number | undefined>) {
  for (const column of columns) {
    if (column === undefined) continue;
    const error = row.errors.get(column);
    if (error) throw new Error(`Строка Excel ${row.number}, столбец ${columnLetter(column)}: ${error}`);
  }
}

function isReportFilterRow(row: WorksheetRow, index: number) {
  return index === 0 && row.values.size > 0 && [...row.values.values()].every((value) => !value.trim() || value.trim() === "-");
}

export async function parseTableXlsx(file: File, requiredHeaders: string[]) {
  if (!requiredHeaders.length) throw new Error("Не указаны обязательные столбцы для импорта.");
  const workbook = await readWorkbook(file);
  const normalizedRequired = requiredHeaders.map(normalizeHeader);
  for (const sheet of workbook.sheets) {
    const rows = await workbook.readSheet(sheet);
    const headerIndex = rows.findIndex((row) => normalizedRequired.every((header) => [...row.values.values()].some((value) => normalizeHeader(value) === header)));
    if (headerIndex < 0) continue;
    const headers = headerColumns(rows[headerIndex]);
    return rows.slice(headerIndex + 1).map((row) => {
      requiredCellErrors(row, requiredHeaders.map((header) => headers.get(normalizeHeader(header))));
      return Object.fromEntries(requiredHeaders.map((header) => [header, row.values.get(headers.get(normalizeHeader(header))!)?.trim() ?? ""]));
    }).filter((row) => Object.values(row).some(Boolean));
  }
  throw new Error(`Не найдены обязательные столбцы: ${requiredHeaders.join(", ")}. Используйте шаблон этого раздела.`);
}

export async function parsePlacementXlsx(file: File): Promise<PlacementImportRow[]> {
  const workbook = await readWorkbook(file);
  let incompleteHeader: WorksheetRow | undefined;
  for (const sheet of workbook.sheets) {
    const rows = await workbook.readSheet(sheet);
    const headerIndex = rows.findIndex((row) => {
      const headers = [...row.values.values()].map(normalizeHeader);
      if (headers.includes("фио")) incompleteHeader ??= row;
      return ["фио", "дата", "смена", "зона", "часы"].every((header) => headers.includes(header));
    });
    if (headerIndex < 0) continue;
    const headers = headerColumns(rows[headerIndex]);
    const column = (...names: string[]) => names.map(normalizeHeader).map((name) => headers.get(name)).find((value) => value !== undefined);
    const employeeColumn = column("ФИО");
    const dateColumn = column("Дата");
    const shiftColumn = column("Смена");
    const zoneColumn = column("Зона");
    const mainColumn = column("Вид работы", "Основная работа", "Виды основных работ", "Работа");
    const subworkColumn = column("Подвид работы", "Вид подработ", "Виды подработ", "Подработа");
    const masterColumn = column("Мастер");
    const hoursColumn = column("Часы");
    const noteColumn = column("Примечание");
    const importColumns = [employeeColumn, shiftColumn, zoneColumn, mainColumn, subworkColumn, masterColumn, hoursColumn, noteColumn];
    if ([employeeColumn, shiftColumn, zoneColumn, mainColumn, subworkColumn, masterColumn, hoursColumn].some((value) => value === undefined)) throw new Error(`Строка Excel ${rows[headerIndex].number}: в XLSX отсутствуют обязательные столбцы. Используйте скачанный шаблон.`);
    return rows.slice(headerIndex + 1).flatMap((row, index) => {
      if (isReportFilterRow(row, index)) return [];
      // Dates are pre-filled in the template; they do not create blank reports.
      if (!importColumns.some((columnIndex) => columnIndex !== undefined && (row.values.get(columnIndex)?.trim() || row.errors.has(columnIndex)))) return [];
      requiredCellErrors(row, [dateColumn, ...importColumns]);
      const get = (columnIndex: number | undefined) => columnIndex === undefined ? "" : row.values.get(columnIndex)?.trim() ?? "";
      try {
        return [{ workDate: parsePersonnelImportDate(get(dateColumn), { date1904: workbook.date1904 }), employeeName: get(employeeColumn), shiftName: get(shiftColumn), zoneName: get(zoneColumn), mainWorkTypeName: get(mainColumn), subworkTypeName: get(subworkColumn), masterName: get(masterColumn), hours: get(hoursColumn), note: get(noteColumn) }];
      } catch (failure) {
        throw new Error(`Строка Excel ${row.number}: ${failure instanceof Error ? failure.message : "Некорректная дата отчёта."}`);
      }
    });
  }
  if (incompleteHeader) {
    const hasDate = [...incompleteHeader.values.values()].some((value) => normalizeHeader(value) === "дата");
    throw new Error(`Строка Excel ${incompleteHeader.number}: ${hasDate ? "в XLSX отсутствуют обязательные столбцы" : "отсутствует обязательный столбец «Дата»"}. Используйте скачанный шаблон.`);
  }
  throw new Error("Не найдена строка заголовков отчёта персонала. Используйте скачанный шаблон.");
}

export async function parseEquipmentRegistryXlsx(file: File): Promise<EquipmentRegistryImportRow[]> {
  const workbook = await readWorkbook(file);
  const required = ["организация", "тип", "марка", "модель"];
  for (const sheet of workbook.sheets) {
    const rows = await workbook.readSheet(sheet);
    const headerIndex = rows.findIndex((row) => {
      const values = [...row.values.values()].map(normalizeHeader);
      return required.every((header) => values.includes(header)) && values.some((header) => header.includes("грз") || header.includes("инв."));
    });
    if (headerIndex < 0) continue;
    const headers = headerColumns(rows[headerIndex]);
    const column = (...names: string[]) => {
      const normalizedNames = names.map(normalizeHeader);
      return normalizedNames.map((name) => headers.get(name)).find((value) => value !== undefined)
        ?? [...headers.entries()].find(([header]) => normalizedNames.some((name) => header.includes(name)))?.[1];
    };
    const organizationColumn = column("Организация");
    const typeColumn = column("Тип");
    const brandColumn = column("Марка");
    const modelColumn = column("Модель");
    const registrationColumn = column("ГРЗ / Инв. №", "ГРЗ", "Инв. №");
    const projectColumn = column("Проект", "Объект");
    const noteColumn = column("Примечание");
    if ([organizationColumn, typeColumn, brandColumn, modelColumn, registrationColumn].some((value) => value === undefined)) continue;
    return rows.slice(headerIndex + 1).flatMap((row) => {
      const columns = [organizationColumn, typeColumn, brandColumn, modelColumn, registrationColumn, projectColumn, noteColumn];
      if (!columns.some((columnIndex) => columnIndex !== undefined && (row.values.get(columnIndex)?.trim() || row.errors.has(columnIndex)))) return [];
      requiredCellErrors(row, columns);
      const get = (columnIndex: number | undefined) => columnIndex === undefined ? "" : row.values.get(columnIndex)?.trim() ?? "";
      return [{ organization: get(organizationColumn), equipmentType: get(typeColumn), brand: get(brandColumn), model: get(modelColumn), registrationNumber: get(registrationColumn), projectName: projectColumn === undefined ? undefined : get(projectColumn), note: get(noteColumn) }];
    });
  }
  throw new Error("Не найден лист реестра техники со столбцами «Организация», «Тип», «Марка», «Модель» и «ГРЗ / Инв. №».");
}

export async function parseEquipmentEntriesXlsx(file: File): Promise<EquipmentEntryImportRow[]> {
  const workbook = await readWorkbook(file);
  for (const sheet of workbook.sheets) {
    const rows = await workbook.readSheet(sheet);
    const headerIndex = rows.findIndex((row) => {
      const values = [...row.values.values()].map(normalizeHeader);
      return ["дата", "уникальное наименование единицы", "смена", "зона", "часы"].every((header) => values.includes(header));
    });
    if (headerIndex < 0) continue;
    const headers = headerColumns(rows[headerIndex]);
    const column = (...names: string[]) => names.map(normalizeHeader).map((name) => headers.get(name)).find((value) => value !== undefined);
    const dateColumn = column("Дата");
    const equipmentColumn = column("Уникальное наименование единицы");
    const shiftColumn = column("Смена");
    const zoneColumn = column("Зона");
    const mainColumn = column("Вид работы", "Виды основных работ", "Основная работа");
    const subworkColumn = column("Подвид работы", "Виды подработ", "Вид подработ");
    const noteColumn = column("Примечание");
    const hoursColumn = column("Часы");
    if ([dateColumn, equipmentColumn, shiftColumn, zoneColumn, mainColumn, subworkColumn, hoursColumn].some((value) => value === undefined)) throw new Error(`Строка Excel ${rows[headerIndex].number}: отсутствуют столбцы вида или подвида работ. Используйте шаблон отчёта техники.`);
    return rows.slice(headerIndex + 1).flatMap((row, index) => {
      if (isReportFilterRow(row, index)) return [];
      const importColumns = [equipmentColumn, shiftColumn, zoneColumn, mainColumn, subworkColumn, noteColumn, hoursColumn];
      if (!importColumns.some((columnIndex) => columnIndex !== undefined && (row.values.get(columnIndex)?.trim() || row.errors.has(columnIndex)))) return [];
      requiredCellErrors(row, [dateColumn, ...importColumns]);
      const get = (columnIndex: number | undefined) => columnIndex === undefined ? "" : row.values.get(columnIndex)?.trim() ?? "";
      try {
        return [{ workDate: parsePersonnelImportDate(get(dateColumn), { date1904: workbook.date1904 }), equipmentName: get(equipmentColumn), shiftName: get(shiftColumn), zoneName: get(zoneColumn), mainWorkTypeName: get(mainColumn), subworkTypeName: get(subworkColumn), note: get(noteColumn), hours: get(hoursColumn) }];
      } catch (failure) {
        throw new Error(`Строка Excel ${row.number}: ${failure instanceof Error ? failure.message : "Некорректная дата отчёта."}`);
      }
    });
  }
  throw new Error("Не найден лист отчёта техники с датой, техникой, сменой, зоной, работами и часами.");
}
