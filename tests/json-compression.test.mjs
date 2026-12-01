import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import test from "node:test";
import { sendWebResponse } from "vinext/server/prod-server";
import { compressJsonResponse } from "../app/compressJsonResponse.ts";

// Exercise the installed framework's real App Route finalizer and HTTP writer.
// Checking only the helper's gzip output missed the framing-header removal
// between these layers, which caused a second compression in production.
const { finalizeRouteHandlerResponse } = await import(new URL("./app-route-handler-response.js", import.meta.resolve("vinext/server/prod-server")));

async function frameworkResponse(input, acceptEncoding, method = "GET") {
  const chunks = [];
  const headers = new Headers();
  const destination = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  let status;
  destination.writeHead = (code, statusTextOrHeaders, otherHeaders) => {
    status = code;
    for (const [key, value] of Object.entries(otherHeaders ?? statusTextOrHeaders)) headers.set(key, value);
  };
  const request = new Request("http://localhost/api/data", { method, headers: { "Accept-Encoding": acceptEncoding } });
  const response = finalizeRouteHandlerResponse(compressJsonResponse(request, input), { pendingCookies: [], isHead: method === "HEAD" });
  await sendWebResponse(response, { method, headers: { "accept-encoding": acceptEncoding } }, destination, true);
  return { status, headers, bytes: Buffer.concat(chunks) };
}

test("large JSON crosses the actual framework pipeline with exactly one gzip layer", async () => {
  const data = { employees: Array.from({ length: 10000 }, (_, id) => ({ id, fullName: `Сотрудник ${id}`, employmentType: "ОПР" })) };
  const output = await frameworkResponse(Response.json(data, { headers: { Vary: "Origin" } }), "gzip");
  assert.equal(output.status, 200);
  assert.equal(output.headers.get("Content-Encoding"), "gzip");
  assert.equal(output.headers.get("Cache-Control"), "private, no-store");
  assert.equal(output.headers.get("Vary"), "Origin, Accept-Encoding");
  assert.equal(output.headers.has("Content-Length"), false);
  const raw = gunzipSync(output.bytes);
  assert.deepEqual(JSON.parse(raw), data);
  assert.ok(output.bytes.length < raw.length / 5);
});

test("the framework negotiates gzip, brotli, deflate and an explicit encoding refusal", async () => {
  const data = { note: "Проверка кодировки и часов сотрудника. ".repeat(100) };
  for (const [accepted, encoding, decode] of [
    ["gzip", "gzip", gunzipSync],
    ["br", "br", brotliDecompressSync],
    ["deflate", "deflate", inflateSync],
    ["gzip;q=0, *;q=0", null, value => value],
    ["identity", null, value => value],
    ["", null, value => value],
  ]) {
    const output = await frameworkResponse(Response.json(data), accepted);
    assert.equal(output.headers.get("Content-Encoding"), encoding, accepted);
    assert.deepEqual(JSON.parse(decode(output.bytes)), data, accepted);
  }
});

test("the application leaves JSON unencoded and preserves the original stream", async () => {
  const input = Response.json({ ok: true }, { headers: { Vary: "Origin, accept-encoding", "X-Test": "preserved" } });
  const output = compressJsonResponse(new Request("http://localhost", { headers: { "Accept-Encoding": "gzip" } }), input);
  assert.equal(output.body, input.body);
  assert.equal(input.bodyUsed, false);
  assert.equal(output.headers.has("Content-Encoding"), false);
  assert.equal(output.headers.get("Vary"), "Origin, accept-encoding");
  assert.equal(output.headers.get("X-Test"), "preserved");
  assert.equal(output.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await output.json(), { ok: true });
});

test("errors, non-JSON and bodyless responses preserve their status and payload", async () => {
  const denied = await frameworkResponse(Response.json({ error: "Нет доступа" }, { status: 403 }), "gzip");
  assert.equal(denied.status, 403);
  assert.deepEqual(JSON.parse(gunzipSync(denied.bytes)), { error: "Нет доступа" });
  const file = await frameworkResponse(new Response("xlsx", { headers: { "Content-Type": "application/octet-stream" } }), "gzip");
  assert.equal(file.headers.has("Content-Encoding"), false);
  assert.equal(file.bytes.toString(), "xlsx");
  for (const [response, method] of [[new Response(null, { status: 204 }), "GET"], [Response.json({ ok: true }), "HEAD"]]) {
    const result = await frameworkResponse(response, "gzip", method);
    assert.equal(result.status, response.status);
    assert.equal(result.headers.has("Content-Encoding"), false);
    assert.equal(result.bytes.length, 0);
  }
});
