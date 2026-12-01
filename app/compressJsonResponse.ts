/** Keep authenticated catalogs private; vinext compresses their stream at the HTTP boundary. */
export function compressJsonResponse(_request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  const vary = headers.get("Vary")?.split(",").map(value => value.trim()).filter(Boolean) ?? [];
  if (!vary.some(value => value.toLowerCase() === "accept-encoding")) vary.push("Accept-Encoding");
  headers.set("Vary", vary.join(", "));
  // Node App Routes strip Content-Encoding before vinext writes the response.
  // Compressing here would leave encoded bytes with no encoding header and the
  // HTTP writer would compress them again. Pass the original stream through so
  // vinext negotiates and applies exactly one encoding without buffering it.
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
