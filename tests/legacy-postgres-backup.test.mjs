import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readBackupSnapshot, writeBackupFile } from "../scripts/backup-postgres.mjs";

// The DB boundary models an interleaved writer, rather than returning canned
// independent table rows. Without one read-only repeatable snapshot, the move
// between tables would appear twice (or vanish) in the resulting JSON.
function fixture({ failOnTable, database = "personnel", username = "personnel", moveDirection = "forward" } = {}) {
  const state = {
    tables: [
      { schema: "public", name: "a_entries", rows: moveDirection === "forward" ? [{ id: 7, hours: 8 }] : [] },
      { schema: "public", name: "b_entries", rows: moveDirection === "forward" ? [] : [{ id: 7, hours: 8 }] },
      { schema: "drizzle", name: "__drizzle_migrations", rows: [{ id: 1, hash: "qa-migration-hash", created_at: "1234567890" }] },
      { schema: "public", name: 'quoted"name', rows: [] },
    ],
    sequences: [{ schema: "public", name: "a_entries_id_seq", value: "8" }, { schema: "drizzle", name: "__drizzle_migrations_id_seq", value: "1" }],
  };
  const queries = [];
  let snapshot, active = false, moved = false;
  const quoted = value => `"${value.replaceAll('"', '""')}"`;
  const client = { async query(sql, values) {
    queries.push({ sql, values });
    if (sql.startsWith("BEGIN")) {
      assert.equal(active, false);
      assert.match(sql, /ISOLATION LEVEL REPEATABLE READ READ ONLY/);
      active = true;
      snapshot = structuredClone(state);
      return { rows: [] };
    }
    assert.equal(active, true, "Every snapshot query must use the same transaction client");
    if (sql === "COMMIT" || sql === "ROLLBACK") { active = false; return { rows: [] }; }
    if (sql.includes("current_database()")) return { rows: [{ database, username, server_address: "127.0.0.1" }] };
    if (sql.includes("information_schema.tables")) return { rows: snapshot.tables.map(table => ({ table_schema: table.schema, table_name: table.name })) };
    if (sql.includes("information_schema.columns")) {
      assert.equal(values.length, 2);
      assert.ok(snapshot.tables.some(table => table.schema === values[0] && table.name === values[1]));
      return { rows: [{ column_name: "id", data_type: "bigint", is_nullable: "NO" }] };
    }
    if (sql.startsWith("SELECT *")) {
      const table = snapshot.tables.find(table => sql === `SELECT * FROM ${quoted(table.schema)}.${quoted(table.name)} ORDER BY 1`);
      assert.ok(table, "Table selection must qualify and escape both schema and name");
      if (table.name === failOnTable) throw Error("Injected read failure");
      const rows = structuredClone(table.rows);
      if (table.name === "a_entries") {
        const [from, to] = moveDirection === "forward" ? [state.tables[0], state.tables[1]] : [state.tables[1], state.tables[0]];
        to.rows.push(...from.rows.splice(0));
        state.tables[2].rows.push({ id: 2, hash: "concurrent-migration", created_at: "1234567891" });
        state.sequences[0].value = "20";
        moved = true;
      }
      return { rows };
    }
    if (sql.includes("FROM pg_sequences")) return { rows: structuredClone(state.sequences) };
    assert.fail(`Unexpected query: ${sql}`);
  } };
  return { client, queries, state, get moved() { return moved; } };
}

for (const direction of ["forward", "reverse"]) test(`legacy JSON backup retains one coherent snapshot during a ${direction} move`, async () => {
  const h = fixture({ moveDirection: direction }), result = await readBackupSnapshot(h.client);
  assert.equal(h.moved, true);
  assert.equal(result.format, "personnel-postgres-json-v1");
  assert.deepEqual(result.tables.map(table => table.name), ["a_entries", "b_entries", 'quoted"name']);
  assert.equal(result.tables.flatMap(table => table.rows).reduce((sum, row) => sum + row.hours, 0), 8);
  assert.equal(result.tables[direction === "forward" ? 0 : 1].rows[0].id, 7);
  assert.equal(result.tables[direction === "forward" ? 1 : 0].rows.length, 0);
  assert.deepEqual(result.migrationSchema, { name: "drizzle", tables: [{ name: "__drizzle_migrations",
    columns: [{ column_name: "id", data_type: "bigint", is_nullable: "NO" }],
    rows: [{ id: 1, hash: "qa-migration-hash", created_at: "1234567890" }],
  }], sequences: [{ name: "__drizzle_migrations_id_seq", value: "1" }] });
  assert.equal(h.state.tables[2].rows.length, 2, "Writer really changed migration metadata while backup was in progress");
  assert.deepEqual(result.sequences, [{ name: "a_entries_id_seq", value: "20" }]);
  assert.equal(result.restoration.dataOnly, true);
  assert.equal(result.restoration.requiresMatchingSchema, true);
  assert.equal(result.restoration.fullBackupTool, "pg_dump");
  assert.deepEqual(result.snapshot, { isolation: "repeatable-read", readOnly: true });
  assert.equal(h.queries.at(-1).sql, "COMMIT");
  assert.equal(h.queries.filter(query => query.sql === "COMMIT").length, 1);
});

test("snapshot failure rolls back and database/user guards stay enforced", async () => {
  for (const options of [{ failOnTable: "b_entries" }, { database: "wrong_database" }, { username: "wrong_owner" }]) {
    const h = fixture(options);
    await assert.rejects(readBackupSnapshot(h.client));
    assert.equal(h.queries.at(-1).sql, "ROLLBACK");
    assert.equal(h.queries.some(query => query.sql === "COMMIT"), false);
    if (!options.failOnTable) assert.equal(h.queries.some(query => query.sql.includes("information_schema.tables")), false);
  }
  const local = fixture({ username: "local_developer" });
  assert.equal((await readBackupSnapshot(local.client, { expectedUser: null })).database, "personnel");
});

test("backup publication is private, complete and does not destroy an existing file on failure", async t => {
  const directory = await mkdtemp(join(tmpdir(), "personnel-json-backup-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "backup.json"), backup = await readBackupSnapshot(fixture().client);
  await writeFile(output, "previous valid backup", { mode: 0o644 });
  const circular = {}; circular.self = circular;
  await assert.rejects(writeBackupFile(output, circular));
  assert.equal(await readFile(output, "utf8"), "previous valid backup");
  assert.deepEqual(await readdir(directory), ["backup.json"]);
  await writeBackupFile(output, backup);
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), backup);
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(directory), ["backup.json"]);
});

test("legacy CLIs reject remote connections and missing verify-full certificates before connecting", () => {
  for (const [script, env, expected] of [
    ["backup-postgres.mjs", { DATABASE_URL: "postgresql://personnel:synthetic-cli-secret@example.invalid/personnel" }, /--allow-remote/],
    ["backup-local-database.mjs", { DATABASE_URL: "postgresql://personnel:synthetic-cli-secret@example.invalid/personnel" }, /только при подключении к локальной базе/],
    ["backup-postgres.mjs", { DATABASE_URL: "postgresql://personnel@127.0.0.1/personnel", DATABASE_SSL: "verify-full" }, /требуется корневой сертификат/],
  ]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(`../scripts/${script}`, import.meta.url))], {
      env, encoding: "utf8", timeout: 5000,
    });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /synthetic-cli-secret|ECONNREFUSED|ENOTFOUND/);
    assert.equal(result.stdout, "");
  }
});
