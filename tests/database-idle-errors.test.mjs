import assert from "node:assert/strict";
import test from "node:test";
import { compileModuleGraph } from "./fixtures/compile-module-graph.mjs";

const poolUrl = `data:text/javascript;base64,${Buffer.from(`
  import { EventEmitter } from 'node:events';
  export class Pool extends EventEmitter { query() { throw Error('No database connection is permitted in this test'); } }
  export const types = { setTypeParser() {} };
`).toString("base64")}`;
const { getDatabase } = await import(await compileModuleGraph(new URL("../db/client.ts", import.meta.url), { pg: poolUrl }));

test("idle PostgreSQL failures retain correlation metadata without raw provider details", t => {
  const logs = [], previous = { database: globalThis.personnelDatabase, pool: globalThis.personnelPool,
    url: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL };
  t.mock.method(console, "error", (...args) => logs.push(args));
  t.mock.method(console, "warn", (...args) => logs.push(args));
  t.after(() => {
    for (const [key, value] of [["personnelDatabase", previous.database], ["personnelPool", previous.pool]]) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
    for (const [key, value] of [["DATABASE_URL", previous.url], ["DATABASE_SSL", previous.ssl]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  delete globalThis.personnelDatabase;
  delete globalThis.personnelPool;
  process.env.DATABASE_URL = "postgresql://localhost/no_connection_created";
  process.env.DATABASE_SSL = "disable";
  getDatabase();
  assert.equal(globalThis.personnelPool.listenerCount("error"), 1);
  globalThis.personnelPool.emit("error", Object.assign(new Error("password=synthetic-pg-secret SELECT private_column"), {
    code: "57P01", detail: "synthetic-pg-secret", cause: new Error("synthetic-pg-secret"),
  }));
  assert.equal(logs.length, 1);
  const [message, metadata] = logs[0];
  assert.equal(message, "Application operation failed");
  assert.match(metadata.requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(metadata, { requestId: metadata.requestId, operation: "database.idle-client", kind: "Error", code: "57P01" });
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-pg-secret|password|SELECT|private_column/);
});
