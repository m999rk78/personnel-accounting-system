import { createTableXlsx, createPlacementXlsx, createPlacementTemplateXlsx, createEquipmentPlacementXlsx, createEquipmentPlacementTemplateXlsx, parseTableXlsx, parsePlacementXlsx, parseEquipmentEntriesXlsx, parseEquipmentRegistryXlsx } from "../../app/placementXlsx";
import { XLSX_IMPORT_LIMITS } from "../../app/xlsxImportLimits";

const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationshipNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const enc = new TextEncoder();
const dec = new TextDecoder();
const escapeXml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
const equal = (actual: unknown, expected: unknown) => assert(JSON.stringify(actual) === JSON.stringify(expected), `Ожидалось ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)}`);
async function rejects(action: () => Promise<unknown>, pattern: RegExp) { try { await action(); } catch (error) { assert(pattern.test(String(error)), `Непонятная ошибка: ${error}`); return; } throw new Error("Ошибка не обнаружена"); }
const file = (blob: Blob) => new File([blob], "проверка.xlsx");
const inline = (reference: string, text: string) => `<c r="${reference}" t="inlineStr"><is><t>${escapeXml(text)}</t></is></c>`;
const letter = (index: number) => { let result = ""; for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) result = String.fromCharCode(65 + (value - 1) % 26) + result; return result; };
const row = (number: number, values: string[]) => `<row r="${number}">${values.map((value, index) => inline(`${letter(index)}${number}`, value)).join("")}</row>`;
const worksheet = (rows: string) => `<worksheet xmlns="${ns}"><sheetData>${rows}</sheetData></worksheet>`;
function crc(bytes: Uint8Array) { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = value >>> 1 ^ ((value & 1) ? 0xedb88320 : 0); } return (value ^ 0xffffffff) >>> 0; }
function integer(value: number, length: number) { const bytes = new Uint8Array(length); const view = new DataView(bytes.buffer); if (length === 2) view.setUint16(0, value, true); else view.setUint32(0, value, true); return bytes; }
function concat(parts: Uint8Array[]) { const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { bytes.set(part, at); at += part.length; } return bytes; }
async function fixtureZip(parts: Array<{ name: string; content: string }>, compressed = false) {
  const entries: Uint8Array[] = []; const central: Uint8Array[] = []; let offset = 0;
  for (const part of parts) {
    const name = enc.encode(part.name); const source = enc.encode(part.content);
    const payload = compressed ? new Uint8Array(await new Response(new Blob([source]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer()) : source;
    const local = concat([integer(0x04034b50, 4), integer(20, 2), integer(0x800, 2), integer(compressed ? 8 : 0, 2), integer(0, 4), integer(crc(source), 4), integer(payload.length, 4), integer(source.length, 4), integer(name.length, 2), integer(0, 2), name, payload]);
    entries.push(local);
    central.push(concat([integer(0x02014b50, 4), integer(20, 2), integer(20, 2), integer(0x800, 2), integer(compressed ? 8 : 0, 2), integer(0, 4), integer(crc(source), 4), integer(payload.length, 4), integer(source.length, 4), integer(name.length, 2), integer(0, 2), integer(0, 2), integer(0, 2), integer(0, 2), integer(0, 4), integer(offset, 4), name]));
    offset += local.length;
  }
  const directory = concat(central);
  return file(new Blob([concat([...entries, directory, integer(0x06054b50, 4), integer(0, 2), integer(0, 2), integer(parts.length, 2), integer(parts.length, 2), integer(directory.length, 4), integer(offset, 4), integer(0, 2)])]));
}
async function customWorkbook(sheets: string[], { date1904 = false, shared = "", styles = "", compressed = false, paths = sheets.map((_, index) => `worksheets/custom-${index + 29}.xml`) } = {}) {
  const workbook = `<s:workbook xmlns:s="${ns}" xmlns:link="${relationshipNs}"><s:workbookPr date1904="${date1904 ? 1 : 0}"/><s:sheets>${sheets.map((_, index) => `<s:sheet name="Лист ${index + 1}" sheetId="${index + 1}" link:id="custom${index}"/>`).join("")}</s:sheets></s:workbook>`;
  const rels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${paths.map((path, index) => `<Relationship Id="custom${index}" Type="${relationshipNs}/worksheet" Target="${path}"/>`).join("")}<Relationship Id="strings" Type="${relationshipNs}/sharedStrings" Target="strings.xml"/>${styles ? `<Relationship Id="styles" Type="${relationshipNs}/styles" Target="styles.xml"/>` : ""}</Relationships>`;
  return fixtureZip([{ name: "xl/workbook.xml", content: workbook }, { name: "xl/_rels/workbook.xml.rels", content: rels }, ...sheets.map((source, index) => ({ name: paths[index].startsWith("/") ? paths[index].slice(1) : `xl/${paths[index]}`, content: source })), ...(shared ? [{ name: "xl/strings.xml", content: `<sst xmlns="${ns}">${shared}</sst>` }] : []), ...(styles ? [{ name: "xl/styles.xml", content: styles }] : [])], compressed);
}
async function unpackStored(blob: Blob) {
  const data = await blob.arrayBuffer(); const view = new DataView(data); const parts: Array<{ name: string; content: string }> = []; let at = 0;
  while (view.getUint32(at, true) === 0x04034b50) { const length = view.getUint32(at + 18, true); const nameLength = view.getUint16(at + 26, true); const extraLength = view.getUint16(at + 28, true); const name = dec.decode(new Uint8Array(data, at + 30, nameLength)); const start = at + 30 + nameLength + extraLength; parts.push({ name, content: dec.decode(new Uint8Array(data, start, length)) }); at = start + length; }
  return parts;
}
const placementHeaders = ["Дата", "ФИО", "Смена", "Зона", "Вид работы", "Подвид работы", "Мастер", "Часы", "Примечание"];
const equipmentHeaders = ["Дата", "Уникальное наименование единицы", "Смена", "Зона", "Вид работы", "Подвид работы", "Примечание", "Часы"];
const placement = { workDate: "2026-10-28", employeeName: "Иванов <Иван> & Пётр", employmentType: "ОПР", department: "МУТТ", positionSnapshot: "Монтажник", shiftName: "день", zoneName: "Зона А", mainWorkTypeName: "Вспомогательные", subworkTypeName: "Перевозка персонала", masterName: "Петров", hours: 8, note: "=не формула" };
const equipment = { workDate: "2026-10-28", equipmentName: "Кран // SANY // 00123 // ООО Техника", shiftName: "день", zoneName: "Зона А", mainWorkTypeName: "Монтаж", subworkTypeName: "Перемещение", note: "Тест", hours: 8 };
const tests: Array<[string, () => Promise<void>]> = [
  ["Справочники: полный обмен текста и безопасные формулы", async () => { const values = ["Текст & <XML> \"кавычки\"", "Первая\nВторая\r\nТретья", "_x0041_", "=HYPERLINK(\"example\")", "Нулевой\u0001символ", "00123"]; const blob = createTableXlsx("Тест/справочник", "Тест", ["Название"], values.map((value) => [value])); equal(await parseTableXlsx(file(blob), ["Название"]), values.map((value) => ({ Название: value }))); }],
  ["Таблицы: 35 колонок и сохранение пустых значений", async () => { const headers = Array.from({ length: 35 }, (_, index) => `Столбец ${index + 1}`); equal(await parseTableXlsx(file(createTableXlsx("Широкая", "Тест", headers, [headers.map((_, index) => index === 32 ? "" : `Значение ${index}`)])), headers), [Object.fromEntries(headers.map((header, index) => [header, index === 32 ? "" : `Значение ${index}`]))]); }],
  ["Отчёт персонала: экспорт импортируется без служебной строки", async () => { const result = await parsePlacementXlsx(file(createPlacementXlsx("Проект", placement.workDate, placement.workDate, [placement]))); equal(result, [{ workDate: placement.workDate, employeeName: placement.employeeName, shiftName: placement.shiftName, zoneName: placement.zoneName, mainWorkTypeName: placement.mainWorkTypeName, subworkTypeName: placement.subworkTypeName, masterName: placement.masterName, hours: "8", note: placement.note }]); }],
  ["Отчёт техники: экспорт импортируется без потери строк", async () => { equal(await parseEquipmentEntriesXlsx(file(createEquipmentPlacementXlsx("Проект", equipment.workDate, equipment.workDate, [equipment]))), [{ ...equipment, hours: "8" }]); }],
  ["Пустые шаблоны персонала и техники не создают записей", async () => { equal(await parsePlacementXlsx(file(createPlacementTemplateXlsx("Проект", "2026-10-28", { employees: [], shifts: [], zones: [], mainWorkTypes: [], subworkTypes: [], masters: [] }))), []); equal(await parseEquipmentEntriesXlsx(file(createEquipmentPlacementTemplateXlsx("Проект", "2026-10-28", { equipmentNames: [], shifts: [], zones: [], mainWorkTypes: [], subworkTypes: [] }))), []); }],
  ["Excel: DEFLATE, порядок листов, нестандартные пути, пространства имён и rich text", async () => { const source = `<s:worksheet xmlns:s="${ns}"><s:sheetData><s:row r="5"><s:c t="s"><s:v>0</s:v></s:c><s:c t="inlineStr"><s:is><s:t>Подвид работы</s:t></s:is></s:c></s:row><s:row r="6"><s:c t="s"><s:v>1</s:v></s:c><s:c t="inlineStr"><s:is><s:r><s:t>Уборка </s:t></s:r><s:r><s:t>территории</s:t></s:r></s:is></s:c></s:row></s:sheetData></s:worksheet>`; const book = await customWorkbook([worksheet(row(1, ["Инструкция"])), source], { compressed: true, paths: ["worksheets/instructions.xml", "/xl/worksheets/report99.xml"], shared: `<si><t>Вид работы</t></si><si>\n<r><t>Вспомогательные</t></r><rPh><t>не включать</t></rPh>\n</si>` }); equal(await parseTableXlsx(book, ["Вид работы", "Подвид работы"]), [{ "Вид работы": "Вспомогательные", "Подвид работы": "Уборка территории" }]); }],
  ["Excel 1904: дата и дробное время не сдвигают день в отчётах", async () => { const people = await customWorkbook([worksheet(row(1, placementHeaders) + row(2, ["44861.9999", "Иванов", "день", "А", "Монтаж", "Подготовка", "Мастер", "8", ""]))], { date1904: true }); const machines = await customWorkbook([worksheet(row(1, equipmentHeaders) + row(2, ["44861.9999", "Кран", "день", "А", "Монтаж", "Подготовка", "", "8"]))], { date1904: true }); equal((await parsePlacementXlsx(people))[0].workDate, "2026-10-28"); equal((await parseEquipmentEntriesXlsx(machines))[0].workDate, "2026-10-28"); }],
  ["Неверная дата техники сообщает реальную строку вместо потери записи", async () => { const book = await customWorkbook([worksheet(row(7, equipmentHeaders) + row(12, ["31.02.2026", "Кран", "день", "А", "Монтаж", "Подготовка", "", "8"]))]); await rejects(() => parseEquipmentEntriesXlsx(book), /Строка Excel 12.*календарная дата/); }],
  ["Неполная строка техники доходит до проверки полей, а не исчезает", async () => { const book = await customWorkbook([worksheet(row(1, equipmentHeaders) + row(2, ["2026-10-28", "Кран", "день", "А", "Монтаж", "Подготовка", "", ""]))]); equal((await parseEquipmentEntriesXlsx(book)).length, 1); }],
  ["Реестр техники: номер с нулями и неполная строка сохраняются", async () => { const headers = ["Организация", "Тип", "Марка", "Модель", "ГРЗ / Инв. №", "Проект", "Примечание"]; const book = createTableXlsx("Реестр", "Тест", headers, [["ООО", "Кран", "SANY", "50т", "00123", "Проект", "Тест"], ["ООО", "Кран", "", "", "", "", ""]]); const result = await parseEquipmentRegistryXlsx(file(book)); equal(result.length, 2); equal(result[0].registrationNumber, "00123"); equal(result[1].model, ""); }],
  ["Числовые коды с форматом 00000 сохраняют нули; даты и текст не преобразуются", async () => {
    const styles = `<styleSheet xmlns="${ns}"><numFmts count="2"><numFmt numFmtId="164" formatCode="00000"/><numFmt numFmtId="165" formatCode="dd.mm.yyyy"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="165" applyNumberFormat="1"/></cellXfs></styleSheet>`;
    const source = worksheet(row(1, ["Код", "Текст", "Дата"]) + `<row r="2"><c r="A2" s="1"><v>123</v></c>${inline("B2", "00123")}<c r="C2" s="2"><v>46323.75</v></c></row><row r="3"><c r="A3" t="n" s="1"><v>0</v></c>${inline("B3", "00000")}<c r="C3" s="2"><v>46324</v></c></row><row r="4"><c r="A4" s="1"><v>-7</v></c>${inline("B4", "00007")}<c r="C4" s="2"><v>46325</v></c></row><row r="5"><c r="A5" s="1"><v>12.5</v></c>${inline("B5", "00012")}<c r="C5" s="2"><v>46326</v></c></row>`);
    equal(await parseTableXlsx(await customWorkbook([source], { styles }), ["Код", "Текст", "Дата"]), [{ Код: "00123", Текст: "00123", Дата: "46323.75" }, { Код: "00000", Текст: "00000", Дата: "46324" }, { Код: "-00007", Текст: "00007", Дата: "46325" }, { Код: "12.5", Текст: "00012", Дата: "46326" }]);
    const registry = worksheet(row(1, ["Организация", "Тип", "Марка", "Модель", "ГРЗ / Инв. №"]) + `<row r="2">${inline("A2", "ООО Техника")}${inline("B2", "Кран")}${inline("C2", "SANY")}${inline("D2", "50т")}<c r="E2" s="1"><v>123</v></c></row>`);
    equal((await parseEquipmentRegistryXlsx(await customWorkbook([registry], { styles })))[0].registrationNumber, "00123");
  }],
  ["Дубликаты заголовков дают понятную ошибку", async () => { const book = createTableXlsx("Тест", "Тест", ["Название", "Название"], [["Первое", "Второе"]]); await rejects(() => parseTableXlsx(file(book), ["Название"]), /повторяется/); }],
  ["Кэшированные формулы импортируются, ошибки Excel не скрываются", async () => { const book = await customWorkbook([worksheet(row(1, ["Название", "Часы"]) + `<row r="2">${inline("A2", "Тест")}<c r="B2"><f>4+4</f><v>8</v></c></row>`)]); equal(await parseTableXlsx(book, ["Название", "Часы"]), [{ Название: "Тест", Часы: "8" }]); const errorBook = await customWorkbook([worksheet(row(1, ["Название"]) + '<row r="19"><c r="A19" t="e"><f>1/0</f><v>#DIV/0!</v></c></row>')]); await rejects(() => parseTableXlsx(errorBook, ["Название"]), /Строка Excel 19.*Ошибка формулы/); }],
  ["Формула без рассчитанного значения не превращается в пустую ячейку", async () => { const book = await customWorkbook([worksheet(row(1, ["Название"]) + '<row r="9"><c r="A9"><f>1+1</f></c></row>')]); await rejects(() => parseTableXlsx(book, ["Название"]), /Строка Excel 9.*рассчитанного значения/); }],
  ["Сломанный ZIP и повреждённые данные XLSX дают понятную ошибку", async () => { await rejects(() => parseTableXlsx(new File(["abc"], "bad.xlsx"), ["Название"]), /корректным XLSX/); const original = createTableXlsx("Тест", "Тест", ["Название"], [["Тест"]]); const bytes = new Uint8Array(await original.arrayBuffer()); const marker = enc.encode("Название"); const at = bytes.findIndex((_, index) => marker.every((byte, offset) => bytes[index + offset] === byte)); bytes[at] ^= 1; await rejects(() => parseTableXlsx(new File([bytes], "bad.xlsx"), ["Название"]), /повреждён/); }],
  ["XML в выгрузке валиден, имена листов совместимы с Excel", async () => { const parts = await unpackStored(createTableXlsx("'Очень длинное имя / таблицы : ? * [test]'", "Тест", ["Название"], [["Значение\u0002"]])); const parser = new DOMParser(); for (const part of parts) assert(!parser.parseFromString(part.content, "application/xml").querySelector("parsererror"), `Ошибка XML: ${part.name}`); const workbook = parser.parseFromString(parts.find((part) => part.name === "xl/workbook.xml")!.content, "application/xml"); const name = workbook.getElementsByTagName("sheet")[0].getAttribute("name")!; assert(name.length <= 31 && ![...name].some((character) => "\\/?*[]:".includes(character)), "Имя листа несовместимо с Excel"); assert(!parts.find((part) => part.name === "xl/worksheets/sheet1.xml")!.content.includes('mergeCell ref="A1:A1"'), "Нельзя объединять одну ячейку"); }],
  ["Лимиты импорта: большой обычный экспорт сохраняет 2000 строк и 35 столбцов", async () => {
    const headers = Array.from({ length: 35 }, (_, index) => `Колонка ${index + 1}`);
    const values = Array.from({ length: 2_000 }, (_, rowIndex) => headers.map((_, column) => `${rowIndex + 1}/${column + 1}`));
    const result = await parseTableXlsx(file(createTableXlsx("Большая таблица", "Проверка", headers, values)), headers);
    equal(result.length, 2_000); equal(result[0]["Колонка 1"], "1/1"); equal(result[1_999]["Колонка 35"], "2000/35");
  }],
  ["Лимиты импорта: DEFLATE останавливается при поддельном распакованном размере", async () => {
    const book = await customWorkbook([worksheet(row(1, ["Название"]) + row(2, ["Тест"]))], { compressed: true });
    const bytes = await book.arrayBuffer(); const view = new DataView(bytes); const central = view.getUint32(bytes.byteLength - 22 + 16, true);
    view.setUint32(central + 24, 1, true);
    await rejects(() => parseTableXlsx(file(new Blob([bytes])), ["Название"]), /распакованные данные превышают/);
  }],
  ["Лимиты импорта: чрезмерное число строк отклоняется до создания XML-таблицы", async () => {
    const book = await customWorkbook([worksheet("<row/>".repeat(XLSX_IMPORT_LIMITS.rows + 1))], { compressed: true });
    await rejects(() => parseTableXlsx(book, ["Название"]), /более 100000 строк/);
  }],
  ["Лимиты импорта: DTD и чрезмерные текстовые значения отклоняются", async () => {
    const dtd = '<!DOCTYPE worksheet [<!ENTITY example "Значение">]>' + worksheet(row(1, ["Название"]));
    const dtdBook = await customWorkbook([dtd]);
    await rejects(() => parseTableXlsx(dtdBook, ["Название"]), /объявления XML/);
    const longText = await customWorkbook([worksheet(row(1, ["Название"]) + row(2, ["x".repeat(XLSX_IMPORT_LIMITS.stringCharacters + 1)]))]);
    await rejects(() => parseTableXlsx(longText, ["Название"]), /символов в ячейке/);
  }],
];

const run = document.getElementById("run") as HTMLButtonElement;
run.addEventListener("click", async () => {
  run.disabled = true; const results = document.getElementById("results")!; results.replaceChildren(); let passed = 0;
  for (const [title, action] of tests) { const item = document.createElement("li"); results.appendChild(item); try { await action(); item.textContent = `PASS — ${title}`; item.style.color = "#166534"; passed++; } catch (error) { item.textContent = `FAIL — ${title}: ${error}`; item.style.color = "#b91c1c"; } }
  document.getElementById("summary")!.textContent = `Завершено: ${passed} / ${tests.length}. Ошибок: ${tests.length - passed}.`; run.disabled = false;
});
