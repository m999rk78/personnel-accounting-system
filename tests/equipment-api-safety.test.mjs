import assert from "node:assert/strict";
import test from "node:test";
import { rolePermissionTemplate } from "../app/permissionModel.ts";
import { compileModuleGraph } from "./fixtures/compile-module-graph.mjs";

const boundaryUrl = `data:text/javascript;base64,${Buffer.from(`export let database,actor;
  export function configure(db,user){database=db;actor=user;}
  export function getDatabase(){return database;} export async function getAuthUser(){return actor;}
  export function assertSameOrigin(){} export async function withAuditTrail(request,handler){return handler(request);}
  export async function compressJsonResponse(request,response){return response;}
  export async function importEquipmentEntries(){throw Error('Unexpected import');}`).toString("base64")}`;
const boundary = await import(boundaryUrl);
const { GET, POST } = await import(await compileModuleGraph(new URL("../app/api/equipment/route.ts", import.meta.url), {
  "../../../db/client": boundaryUrl, "../../auth": boundaryUrl, "../../auditLog": boundaryUrl,
  "../../compressJsonResponse": boundaryUrl, "../../equipmentImportServer": boundaryUrl,
}));
process.env.NODE_ENV = "production";
delete process.env.DATABASE_RUNTIME_BOOTSTRAP;
const user = { id: 1, fullName: "QA", role: "engineer", assignedSiteId: null,
  projectAccess: { mode: "all", siteIds: [] }, permissions: rolePermissionTemplate("engineer") };
const monthUrl = "http://localhost/api/equipment?siteId=7&date=2032-10-31&month=2032-10&scope=project&section=month&view=timesheet";
const mark = { siteId: 7, action: "save-timesheet-mark", equipmentId: 1, workDate: "2032-10-31", productiveHours: 8, downtimeHours: 0 };
const post = body => POST(new Request("http://localhost/api/equipment", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
function fixture(error = new Error("Unexpected database operation")) {
  const queries = [];
  boundary.configure({
    prepare(sql) {
      queries.push(sql);
      return { bind() { return this; }, async first() {
        if (sql.includes("FROM sites WHERE id = ?")) return { id: 7, name: "QA" };
        throw error;
      } };
    },
    async transaction() { throw error; },
  }, user);
  return queries;
}

test("equipment GET and POST redact unexpected database messages and provide a request ID", async t => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const secret = "synthetic-password-never-return";
  const failure = Object.assign(new Error(`duplicate SELECT password FROM private_table: ${secret}`), { code: "XX000", detail: secret });
  for (const request of [() => GET(new Request(monthUrl)), () => post(mark)]) {
    fixture(failure);
    const response = await request();
    assert.equal(response.status, 500, "arbitrary duplicate text must not be mistaken for a known uniqueness error");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.code, "INTERNAL_ERROR");
    assert.match(body.requestId, /^[a-f0-9-]{36}$/);
    assert.doesNotMatch(JSON.stringify(body), /synthetic-password|private_table|SELECT/);
  }
  assert.equal(logs.length, 2);
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-password|private_table|SELECT/);
});

test("equipment keeps deliberate validation errors readable and classifies real duplicate codes", async () => {
  fixture();
  let response = await post({ siteId: 7, action: "save-unit", equipmentType: "Кран" });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Заполните организацию, тип и модель/);
  fixture(Object.assign(new Error("private constraint detail"), { code: "23505" }));
  response = await post(mark);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "Единица техники с такими данными уже существует.");
});

test("equipment malformed JSON, null and array requests fail before database access", async () => {
  for (const body of ["{", "null", "[]"]) {
    const queries = fixture();
    const response = await POST(new Request("http://localhost/api/equipment", { method: "POST", body }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "INVALID_REQUEST");
    assert.deepEqual(queries, []);
  }
});

test("equipment rejects both declared and streaming oversized bodies before database access", async () => {
  let queries = fixture();
  let response = await POST(new Request("http://localhost/api/equipment", {
    method: "POST", headers: { "Content-Length": String(9 * 1024 * 1024) }, body: "{}",
  }));
  assert.equal(response.status, 413);
  assert.equal((await response.json()).code, "REQUEST_TOO_LARGE");
  assert.deepEqual(queries, []);
  queries = fixture();
  let remaining = 9;
  const body = new ReadableStream({ pull(controller) {
    if (remaining-- > 0) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
    else controller.close();
  } });
  response = await POST(new Request("http://localhost/api/equipment", { method: "POST", body, duplex: "half" }));
  assert.equal(response.status, 413);
  assert.equal((await response.json()).code, "REQUEST_TOO_LARGE");
  assert.deepEqual(queries, []);
});
