import assert from "node:assert/strict";
import test from "node:test";
import { fetchBitrixEmployeeSnapshot } from "../app/bitrix24Sync.ts";
import { requestErrorResponse } from "../app/apiErrors.ts";

function configured(t) {
  const values = { NODE_ENV: "production", BITRIX24_EMPLOYEE_ENTITY_TYPE_ID: "182",
    BITRIX24_WEBHOOK_URL: "https://example.invalid/rest/1/synthetic-webhook-secret/",
    BITRIX24_EMPLOYEE_TYPE_FIELD: "UF_TYPE", BITRIX24_EMPLOYEE_DEPARTMENT_FIELD: "UF_DEPARTMENT",
    BITRIX24_EMPLOYEE_POSITION_FIELD: "UF_POSITION", BITRIX24_EMPLOYEE_PROJECT_FIELD: "UF_PROJECT" };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
}
async function responseToFailure() {
  try { await fetchBitrixEmployeeSnapshot(); }
  catch (error) { return requestErrorResponse(error, "Не удалось загрузить данные Битрикс24.", "bitrix.inspect"); }
  assert.fail("Expected integration failure");
}

test("Bitrix provider errors cannot expose webhook credentials or arbitrary remote descriptions", async t => {
  configured(t);
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "REMOTE_FAILURE",
    error_description: "synthetic-provider-secret https://example.invalid/rest/1/synthetic-webhook-secret/ SELECT private_data" }, { status: 500 }));
  const response = await responseToFailure(), body = await response.json();
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(body.error, "Не удалось загрузить данные Битрикс24.");
  assert.equal(body.code, "INTERNAL_ERROR");
  assert.match(body.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1].requestId, body.requestId);
  assert.doesNotMatch(JSON.stringify({ body, logs }), /synthetic-provider-secret|synthetic-webhook-secret|REMOTE_FAILURE|SELECT|private_data/);
});

test("Bitrix network failures remain readable while their raw causes stay private", async t => {
  configured(t);
  let failure;
  t.mock.method(globalThis, "fetch", async () => { throw failure; });
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  for (const [code, message] of [["ENOTFOUND", /найти сервер/], ["UND_ERR_CONNECT_TIMEOUT", /не ответил вовремя/], ["ECONNRESET", /подключиться/]]) {
    failure = new Error("synthetic-network-secret", { cause: { code, url: "synthetic-webhook-secret" } });
    const response = await responseToFailure(), body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.code, "INVALID_REQUEST");
    assert.match(body.error, message);
    assert.doesNotMatch(JSON.stringify(body), /synthetic-network-secret|synthetic-webhook-secret/);
  }
  assert.deepEqual(logs, []);
});

test("missing Bitrix webhook and field configuration retain authored actionable messages", async t => {
  configured(t);
  let fetches = 0;
  t.mock.method(globalThis, "fetch", async () => { fetches++; throw Error("Unexpected fetch"); });
  delete process.env.BITRIX24_WEBHOOK_URL;
  let response = await responseToFailure();
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Интеграция с Битрикс24 не настроена/);
  delete process.env.BITRIX24_EMPLOYEE_TYPE_FIELD;
  response = await responseToFailure();
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Не настроены поля Битрикс24: employmentType.");
  assert.equal(fetches, 0);
});
