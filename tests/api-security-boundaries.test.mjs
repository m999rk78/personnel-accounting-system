import assert from "node:assert/strict";
import test from "node:test";
import { requestErrorResponse, unexpectedErrorResponse, logServerError } from "../app/apiErrors.ts";
import { PublicRequestError } from "../app/requestErrors.ts";
import { readRequestText, readJsonBody } from "../app/requestBody.ts";

const secret = "synthetic-private-value-not-for-clients-or-logs";
const genericMessage = "Не удалось выполнить запрос.";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
function captureErrors(t) {
  const calls = [];
  t.mock.method(console, "error", (...args) => { calls.push(args); });
  return calls;
}
function streamedRequest(chunks, headers = {}, onCancel = () => {}) {
  let index = 0;
  return new Request("http://localhost/api/synthetic", {
    method: "POST", headers, duplex: "half",
    body: new ReadableStream({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(chunks[index++]);
        else controller.close();
      },
      cancel: onCancel,
    }, { highWaterMark: 0 }),
  });
}
function tooLarge(error) {
  assert.ok(error instanceof PublicRequestError);
  assert.equal(error.status, 413);
  assert.equal(error.code, "REQUEST_TOO_LARGE");
  return true;
}

test("unexpected database/provider failures expose only a generic response and a correlating safe log", async (t) => {
  const calls = captureErrors(t);
  const error = Object.assign(new Error(`SELECT secret FROM users: ${secret}`, { cause: { accessToken: secret } }), {
    code: "42P01", detail: secret, hint: secret, query: secret, password: secret, stack: secret,
  });
  const response = requestErrorResponse(error, genericMessage, "load-reports");
  const body = await response.json();
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(body, { error: genericMessage, code: "INTERNAL_ERROR", requestId: body.requestId });
  assert.match(body.requestId, uuid);
  assert.deepEqual(calls, [["Application operation failed", { requestId: body.requestId, operation: "load-reports", kind: "Error", code: "42P01" }]]);
  assert.ok(!JSON.stringify({ body, calls }).includes(secret));
  assert.ok(!JSON.stringify({ body, calls }).includes("SELECT"));
});

test("unknown error names/codes and nested enumerable fields never reach logs", async (t) => {
  const calls = captureErrors(t);
  const response = unexpectedErrorResponse({ name: secret, code: secret, message: secret, stack: secret, cause: { headers: { authorization: secret } } }, genericMessage, "save-report");
  const body = await response.json();
  assert.deepEqual(calls[0][1], { requestId: body.requestId, operation: "save-report", kind: "Error" });
  assert.ok(!JSON.stringify([body, calls]).includes(secret));
});

for (const failure of [secret, null, undefined, 42]) {
  test(`non-Error failure (${typeof failure}) is safely converted to 500`, async (t) => {
    const calls = captureErrors(t);
    const response = requestErrorResponse(failure, genericMessage, "unexpected-failure");
    const body = await response.json();
    assert.equal(response.status, 500);
    assert.equal(body.error, genericMessage);
    assert.match(body.requestId, uuid);
    assert.ok(!JSON.stringify([body, calls]).includes(secret));
  });
}

test("deliberately public validation/access errors preserve only message, status and code", async (t) => {
  const calls = captureErrors(t);
  for (const status of [400, 403, 409, 413]) {
    const error = Object.assign(new PublicRequestError("Понятное сообщение пользователю.", status, "SAFE_VALIDATION"), { stack: secret, cause: secret, password: secret });
    const response = requestErrorResponse(error, genericMessage, "validate-report");
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { error: "Понятное сообщение пользователю.", code: "SAFE_VALIDATION" });
  }
  assert.equal(calls.length, 0);
});

test("only recognized system codes are retained and independent errors have distinct IDs", (t) => {
  const calls = captureErrors(t);
  const first = logServerError("database-connect", Object.assign(new TypeError(secret), { code: "ECONNRESET" }));
  const second = logServerError("database-connect", new Error(secret));
  assert.match(first, uuid); assert.match(second, uuid); assert.notEqual(first, second);
  assert.deepEqual(calls[0][1], { requestId: first, operation: "database-connect", kind: "TypeError", code: "ECONNRESET" });
  assert.ok(!JSON.stringify(calls).includes(secret));
});

test("JSON reader decodes multi-byte UTF-8 split between arbitrary network chunks", async () => {
  const expected = { text: "Имя 😀", hours: 8 };
  const bytes = encoder.encode(JSON.stringify(expected));
  const chunks = [...bytes].map(byte => Uint8Array.of(byte));
  assert.deepEqual(await readJsonBody(streamedRequest(chunks), bytes.length), expected);
  await assert.rejects(readJsonBody(streamedRequest(chunks), bytes.length - 1), tooLarge);
});

for (const headers of [{}, { "content-length": "1" }, { "content-length": "invalid" }, { "content-length": "-1" }]) {
  test(`actual body bytes are limited with ${JSON.stringify(headers)} Content-Length`, async () => {
    let canceled = false;
    const request = streamedRequest([encoder.encode('{"v":"'), encoder.encode("0123456789"), encoder.encode('"}')], headers, () => { canceled = true; });
    await assert.rejects(readJsonBody(request, 8), tooLarge);
    assert.equal(canceled, true);
  });
}

test("an excessive declared length is rejected before pulling the request body", async () => {
  let pulls = 0;
  let canceled = false;
  const request = new Request("http://localhost/api/synthetic", { method: "POST", headers: { "content-length": "1000000000" }, duplex: "half", body: new ReadableStream({ pull() { pulls++; }, cancel() { canceled = true; } }, { highWaterMark: 0 }) });
  await assert.rejects(readRequestText(request, 8), tooLarge);
  assert.equal(pulls, 0);
  assert.equal(canceled, true);
  await request.body.cancel();
});

test("JSON input requires an object, so primitive/array bodies cannot escape route validation", async () => {
  for (const value of [null, false, true, 1, "text", [], [{ action: "save" }]]) {
    await assert.rejects(readJsonBody(streamedRequest([encoder.encode(JSON.stringify(value))])), (error) => {
      assert.ok(error instanceof PublicRequestError);
      assert.equal(error.status, 400);
      assert.match(error.message, /объект/);
      return true;
    });
  }
  assert.deepEqual(await readJsonBody(streamedRequest([encoder.encode("{}")]), 2), {});
});

test("malformed JSON and invalid UTF-8 return authored validation errors without body content", async () => {
  for (const bytes of [encoder.encode(`{${secret}`), Uint8Array.of(0xc3, 0x28), Uint8Array.of(0xf0, 0x9f)]) {
    await assert.rejects(readJsonBody(streamedRequest([bytes])), (error) => {
      assert.ok(error instanceof PublicRequestError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "INVALID_REQUEST");
      assert.ok(!error.message.includes(secret));
      return true;
    });
  }
});

test("empty body has defined text behavior and invalid JSON behavior", async () => {
  assert.equal(await readRequestText(new Request("http://localhost/api/synthetic", { method: "POST" })), "");
  await assert.rejects(readJsonBody(new Request("http://localhost/api/synthetic", { method: "POST" })), PublicRequestError);
});

test("body stream transport failures are redacted by the API error boundary", async (t) => {
  const calls = captureErrors(t);
  const request = new Request("http://localhost/api/synthetic", { method: "POST", duplex: "half", body: new ReadableStream({ pull(controller) { controller.error(new Error(secret)); } }) });
  let failure;
  try { await readJsonBody(request); } catch (error) { failure = error; }
  const response = requestErrorResponse(failure, genericMessage, "read-request");
  const body = await response.json();
  assert.equal(response.status, 500);
  assert.ok(!JSON.stringify([body, calls]).includes(secret));
});

test("an over-budget Request.clone branch rejects promptly without waiting for the unread tee", async () => {
  let canceled = false;
  const source = streamedRequest([new Uint8Array(32), new Uint8Array(32)], {}, () => { canceled = true; });
  const clone = source.clone();
  let timer;
  try {
    await Promise.race([
      assert.rejects(readRequestText(clone, 8), tooLarge),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("body-limit response waited for unused clone")), 1_000); }),
    ]);
  } finally {
    clearTimeout(timer);
    await source.body.cancel();
  }
  assert.equal(canceled, true);
});
