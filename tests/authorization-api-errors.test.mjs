import assert from "node:assert/strict";
import test from "node:test";
import { emptyPermissionSet, rolePermissionTemplate } from "../app/permissionModel.ts";
import { compileModuleGraph } from "./fixtures/compile-module-graph.mjs";

const boundaryUrl = `data:text/javascript;base64,${Buffer.from(`
  export let actor, failure, reads = 0;
  export function configure(user, error) { actor = user; failure = error; reads = 0; }
  export async function getAuthUser() { if (failure) throw failure; return actor; }
  export function assertSameOrigin() {}
  export async function withAuditTrail(request, handler) { return handler(request); }
  export function getDatabase() { return { prepare() { reads++; throw Error('Unexpected business database access'); } }; }
`).toString("base64")}`;
const boundary = await import(boundaryUrl);
async function route(name) {
  return import(await compileModuleGraph(new URL(`../app/api/${name}/route.ts`, import.meta.url), {
    "../../../db/client": boundaryUrl, "../../auth": boundaryUrl, "../../auditLog": boundaryUrl,
  }));
}
const roles = await route("roles"), order = await route("table-order");
const actor = { id: 1, fullName: "QA", role: "superadmin", assignedSiteId: null,
  projectAccess: { mode: "all", siteIds: [] }, permissions: rolePermissionTemplate("superadmin") };
const request = (path, body) => new Request(`http://localhost/api/${path}`, body === undefined ? {} : {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const calls = [
  { operation: "roles.read", run: () => roles.GET(request("roles")) },
  { operation: "table-order.read", run: () => order.GET(request("table-order?scope=employees")) },
  { operation: "table-order.update", run: () => order.POST(request("table-order", { scope: "employees", movingIds: [1], placement: "end" })) },
];

test("roles and table-order safely handle authentication database failures before business reads", async t => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const failure = Object.assign(new Error("SELECT token_hash FROM private_sessions: synthetic-auth-secret"), {
    code: "XX000", detail: "synthetic-auth-secret", cause: new Error("synthetic-auth-secret"),
  });
  for (const { operation, run } of calls) {
    boundary.configure(actor, failure);
    const response = await run();
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.code, "INTERNAL_ERROR");
    assert.match(body.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(boundary.reads, 0);
    assert.deepEqual(logs.at(-1), ["Application operation failed", { requestId: body.requestId, operation, kind: "Error", code: "XX000" }]);
    assert.doesNotMatch(JSON.stringify(body), /synthetic-auth-secret|private_sessions|token_hash|SELECT/);
  }
  assert.equal(logs.length, calls.length);
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-auth-secret|private_sessions|token_hash|SELECT/);
});

test("authentication absence and denied rights remain 401/403 without business reads", async () => {
  for (const [user, status] of [[null, 401], [{ ...actor, permissions: emptyPermissionSet() }, 403]]) {
    for (const { run } of calls) {
      boundary.configure(user);
      assert.equal((await run()).status, status);
      assert.equal(boundary.reads, 0);
    }
  }
});

test("table-order and role authoring validation retain readable 400 responses", async () => {
  boundary.configure(actor);
  let response = await order.GET(request("table-order?scope=unknown-table"));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Неизвестная таблица.");
  response = await order.POST(request("table-order", { scope: "employees", movingIds: [], placement: "end" }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Выберите строки для переноса.");
  response = await roles.POST(request("roles", { permissions: {} }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "Укажите название роли.");
  assert.equal(boundary.reads, 0);
});
