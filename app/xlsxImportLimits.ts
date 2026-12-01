/** Browser import budgets, independent of the ZIP directory's untrusted sizes.
 * Enough for large project reports; oversized books must be split before import.
 * Rows/cells/XML nodes/text are cumulative across the parts actually inspected.
 */
export const XLSX_IMPORT_LIMITS = Object.freeze({
  fileBytes: 32 * 1024 * 1024,
  archiveEntries: 2_048,
  partBytes: 32 * 1024 * 1024,
  expandedBytes: 64 * 1024 * 1024,
  sheets: 64,
  rows: 100_000,
  cells: 500_000,
  sharedStrings: 100_000,
  stringCharacters: 32_767,
  textCharacters: 16 * 1024 * 1024,
  xmlElements: 1_500_000,
  xmlDepth: 64,
});

export type XlsxImportLimits = { [K in keyof typeof XLSX_IMPORT_LIMITS]: number };

export class XlsxImportLimitError extends Error {
  constructor(detail: string) {
    super(`Файл Excel слишком большой для импорта: ${detail}. Разделите его на несколько файлов.`);
    this.name = "XlsxImportLimitError";
  }
}

export function createXlsxImportBudget(limits: XlsxImportLimits = XLSX_IMPORT_LIMITS) {
  let advertisedBytes = 0;
  let expandedBytes = 0;
  let textCharacters = 0;
  let xmlElements = 0;
  const counts = { sheet: 0, row: 0, c: 0, si: 0 };
  const countLimits = { sheet: limits.sheets, row: limits.rows, c: limits.cells, si: limits.sharedStrings };
  const countLabels = { sheet: "листов", row: "строк", c: "ячеек", si: "общих текстовых значений" };
  return {
    limits,
    file(size: number) {
      if (!Number.isSafeInteger(size) || size < 0 || size > limits.fileBytes) {
        throw new XlsxImportLimitError(`размер файла не должен превышать ${Math.floor(limits.fileBytes / 1024 / 1024)} МБ`);
      }
    },
    archive(entries: number) {
      if (entries > limits.archiveEntries) throw new XlsxImportLimitError(`более ${limits.archiveEntries} частей книги`);
    },
    part(size: number) {
      if (size > limits.partBytes) throw new XlsxImportLimitError("слишком большой распакованный лист или служебная часть");
      advertisedBytes += size;
      if (advertisedBytes > limits.expandedBytes) throw new XlsxImportLimitError("превышен общий объём распакованных данных");
    },
    expanded(size: number) {
      expandedBytes += size;
      if (expandedBytes > limits.expandedBytes) throw new XlsxImportLimitError("превышен общий объём распакованных данных");
    },
    text(value: string, account = true) {
      if (value.length > limits.stringCharacters) throw new XlsxImportLimitError(`более ${limits.stringCharacters} символов в ячейке`);
      if (account) {
        textCharacters += value.length;
        if (textCharacters > limits.textCharacters) throw new XlsxImportLimitError("превышен общий объём текста ячеек");
      }
      return value;
    },
    element(localName: string, depth: number) {
      if (++xmlElements > limits.xmlElements || depth > limits.xmlDepth) {
        throw new XlsxImportLimitError("слишком сложная структура книги");
      }
      if (Object.hasOwn(counts, localName)) {
        const key = localName as keyof typeof counts;
        if (++counts[key] > countLimits[key]) throw new XlsxImportLimitError(`более ${countLimits[key]} ${countLabels[key]}`);
      }
    },
  };
}

export type XlsxImportBudget = ReturnType<typeof createXlsxImportBudget>;

/** Stop reading before retaining an over-budget chunk. Cancel the inflater too. */
export async function readBoundedXlsxStream(stream: ReadableStream<Uint8Array>, expectedBytes: number, budget: XlsxImportBudget) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > budget.limits.partBytes || length > expectedBytes) {
        throw new XlsxImportLimitError("распакованные данные превышают допустимый или указанный в файле размер");
      }
      budget.expanded(value.byteLength);
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** A bounded single pass before DOMParser allocates an XML tree.
 * Comments, CDATA and quoted attributes are skipped rather than counted as tags.
 * XLSX does not need DTDs or entity declarations; reject them before parsing.
 */
export function inspectXlsxXml(source: string, budget: XlsxImportBudget) {
  let offset = 0;
  let depth = 0;
  const malformed = () => new Error("Не удалось прочитать структуру XLSX.");
  while (offset < source.length) {
    const start = source.indexOf("<", offset);
    if (start < 0) break;
    const skip = (prefix: string, suffix: string) => {
      if (!source.startsWith(prefix, start)) return false;
      const end = source.indexOf(suffix, start + prefix.length);
      if (end < 0) throw malformed();
      offset = end + suffix.length;
      return true;
    };
    if (skip("<!--", "-->") || skip("<![CDATA[", "]]>") || skip("<?", "?>")) continue;
    if (source.startsWith("<!", start)) throw new Error("XLSX содержит неподдерживаемые объявления XML. Пересохраните книгу в Excel.");
    const closing = source[start + 1] === "/";
    const nameStart = start + (closing ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < source.length && !/[\s/>]/.test(source[nameEnd])) nameEnd++;
    if (nameEnd === nameStart || nameEnd - nameStart > 1_024) throw malformed();
    let end = nameEnd;
    let quote = "";
    for (; end < source.length; end++) {
      const character = source[end];
      if (quote) { if (character === quote) quote = ""; }
      else if (character === '"' || character === "'") quote = character;
      else if (character === ">") break;
      else if (character === "<") throw malformed();
    }
    if (end === source.length) throw malformed();
    if (closing) depth--;
    else {
      const name = source.slice(nameStart, nameEnd);
      budget.element(name.slice(name.lastIndexOf(":") + 1), depth + 1);
      if (source[end - 1] !== "/") depth++;
    }
    if (depth < 0) throw malformed();
    offset = end + 1;
  }
  if (depth) throw malformed();
}
