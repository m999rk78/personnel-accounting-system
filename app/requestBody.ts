import { PublicRequestError } from "./requestErrors.ts";

export const MAX_API_BODY_BYTES = 8 * 1024 * 1024;

/** Bound actual bytes while reading; Content-Length is only an early rejection. */
export async function readRequestText(
  request: Request,
  maxBytes = MAX_API_BODY_BYTES,
  tooLarge: () => Error = () => new PublicRequestError("Запрос слишком большой. Сохраните данные по частям.", 413, "REQUEST_TOO_LARGE"),
): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    void request.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw tooLarge();
      chunks.push(decoder.decode(part.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    // A Request clone tees the stream. Awaiting cancellation would wait forever
    // for the other branch, so request cancellation without blocking the response.
    void reader.cancel().catch(() => {});
    if (error instanceof TypeError) throw new PublicRequestError("Некорректная кодировка запроса.");
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readJsonBody(request: Request, maxBytes = MAX_API_BODY_BYTES): Promise<Record<string, unknown>> {
  const text = await readRequestText(request, maxBytes);
  let value: unknown;
  try { value = JSON.parse(text) as unknown; }
  catch { throw new PublicRequestError("Некорректный JSON в запросе."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PublicRequestError("Передайте объект с данными запроса.");
  return value as Record<string, unknown>;
}
