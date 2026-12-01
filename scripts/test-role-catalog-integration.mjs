// Loopback PostgreSQL only. Every fixture/schema/template/user change is rolled back.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import ts from "typescript";
import { resolveSecurityTestImports } from "./lib/resolve-security-test-imports.mjs";
const hostname = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : process.env.PGHOST;
assert.ok(["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname), "Only a loopback PostgreSQL fixture is permitted.");
process.env.NODE_ENV = "production"; process.env.DATABASE_RUNTIME_BOOTSTRAP = "false";
const dataUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const transpile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
let clientSource = transpile(await readFile(new URL("../db/client.ts", import.meta.url), "utf8")).replaceAll('"pg"', JSON.stringify(import.meta.resolve("pg")));
clientSource = resolveSecurityTestImports(clientSource, new URL("../db/client.ts", import.meta.url));
const { PostgresDatabase, PostgresStatement } = await import(dataUrl(clientSource));
const pool = new pg.Pool({ ...(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {}), ssl: false, max: 1, connectionTimeoutMillis: 5000 });
const connection = await pool.connect(), database = new PostgresDatabase(pool);
const executor = { prepare: sql => new PostgresStatement(database, sql, [], connection) };
const scoped = { ...executor, async transaction(callback) {
  await connection.query("SAVEPOINT role_catalog_operation");
  try { const result = await callback(executor); await connection.query("RELEASE SAVEPOINT role_catalog_operation"); return result; }
  catch (error) { await connection.query("ROLLBACK TO SAVEPOINT role_catalog_operation"); await connection.query("RELEASE SAVEPOINT role_catalog_operation"); throw error; }
} };
let roleSource = transpile(await readFile(new URL("../app/customRolesServer.ts", import.meta.url), "utf8"));
roleSource = roleSource.replaceAll('"../db/client"', JSON.stringify(dataUrl("export function getDatabase(){throw new Error('A fixture executor is required')};")))
  .replaceAll('"./customRoles.ts"', JSON.stringify(new URL("../app/customRoles.ts", import.meta.url).href))
  .replaceAll('"./permissionModel.ts"', JSON.stringify(new URL("../app/permissionModel.ts", import.meta.url).href));
roleSource = resolveSecurityTestImports(roleSource, new URL("../app/customRolesServer.ts", import.meta.url));
const roles = await import(dataUrl(roleSource));
try {
  await connection.query("BEGIN");
  const schema = `role_catalog_test_${randomUUID().replaceAll("-", "")}`;
  await connection.query(`CREATE SCHEMA ${schema}`); await connection.query(`SET LOCAL search_path TO ${schema}`);
  await connection.query(`CREATE TABLE app_users(id integer PRIMARY KEY, role text NOT NULL, custom_role_id integer, active integer NOT NULL DEFAULT 1, assigned_site_id integer);
    CREATE TABLE custom_roles(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, name_key text NOT NULL UNIQUE, base_role text NOT NULL CHECK(base_role IN ('foreman','engineer','viewer')), permissions jsonb NOT NULL, revision integer NOT NULL DEFAULT 1, active integer NOT NULL DEFAULT 1, legacy_role_key text UNIQUE, created_by_user_id integer REFERENCES app_users(id), updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP);
    ALTER TABLE app_users ADD FOREIGN KEY(custom_role_id) REFERENCES custom_roles(id);
    INSERT INTO app_users(id,role) VALUES(1,'superadmin'),(2,'engineer');`);
  const role = await roles.createCustomRole({ name: "Производственный контроль", permissions: { workers_report: { update: true } } }, 1, scoped);
  await connection.query("UPDATE app_users SET custom_role_id=$1 WHERE id=2", [role.id]);
  const edited = await roles.updateCustomRole({ id: role.id, revision: 1, name: "Контроль без редактирования", permissions: { workers_report: { view: true } } }, scoped);
  assert.equal(edited.revision, 2); assert.equal(edited.baseRole, "viewer");
  assert.deepEqual((await connection.query("SELECT role,custom_role_id FROM app_users WHERE id=2")).rows[0], { role: "viewer", custom_role_id: role.id });
  await assert.rejects(roles.updateCustomRole({ id: role.id, revision: 1, name: "Устаревшая версия", permissions: {} }, scoped), error => error.code === "ROLE_REVISION_CONFLICT");
  await assert.rejects(roles.deleteCustomRole(role.id, 2, scoped), error => error.code === "ROLE_IN_USE");
  assert.equal((await roles.loadCustomRole(role.id, scoped)).name, edited.name);
  await connection.query("ALTER TABLE app_users ADD CONSTRAINT reject_working_role CHECK(id<>2 OR role='viewer')");
  await assert.rejects(roles.updateCustomRole({ id: role.id, revision: 2, name: "Не сохранять", permissions: { workers_report: { update: true } } }, scoped), /check constraint/i);
  assert.deepEqual(await roles.loadCustomRole(role.id, scoped), edited, "role edit and assigned identities roll back as one operation");
  await connection.query("UPDATE app_users SET custom_role_id=NULL WHERE id=2");
  await roles.deleteCustomRole(role.id, 2, scoped);
  assert.equal(await roles.loadCustomRole(role.id, scoped), null);
  assert.deepEqual(await roles.listCustomRoles(scoped), []);
  const reused = await roles.createCustomRole({ name: edited.name, permissions: {} }, 1, scoped);
  assert.notEqual(reused.id, edited.id);
  await connection.query(`CREATE TABLE sites(id integer PRIMARY KEY,active integer NOT NULL DEFAULT 1);
    CREATE TABLE user_project_access(user_id integer PRIMARY KEY,all_projects integer NOT NULL DEFAULT 0,can_view_pending_reports integer NOT NULL DEFAULT 0);
    CREATE TABLE user_project_access_sites(user_id integer,site_id integer,PRIMARY KEY(user_id,site_id));
    CREATE TABLE user_permissions(user_id integer,resource text,can_view integer);
    INSERT INTO sites VALUES(7,1),(8,1);
    INSERT INTO app_users(id,role,assigned_site_id) VALUES(3,'foreman',7),(4,'viewer',7),(5,'engineer',NULL),(6,'foreman',7),(7,'engineer',NULL),(8,'viewer',NULL);
    INSERT INTO user_project_access VALUES(6,0,1),(7,0,1),(8,1,1);
    INSERT INTO user_project_access_sites VALUES(7,8);
    INSERT INTO user_permissions VALUES(3,'employees',1);`);
  const migration = (await readFile(new URL("../drizzle-postgres/0027_managed_default_roles.sql", import.meta.url), "utf8")).split("--> statement-breakpoint");
  for (const statement of migration) if (statement.trim()) await connection.query(statement);
  const migrated = (await connection.query("SELECT id,role,custom_role_id FROM app_users ORDER BY id")).rows;
  assert.equal(migrated.find(user => user.id === 1).custom_role_id, null, "Super-admin alone stays a protected system identity");
  assert.ok(migrated.filter(user => user.id > 1).every(user => user.custom_role_id > 0));
  const projectState = (await connection.query("SELECT * FROM user_project_access ORDER BY user_id")).rows;
  assert.equal(projectState.find(row => row.user_id === 5).all_projects, 1, "legacy engineers retain all-project access");
  assert.deepEqual((await connection.query("SELECT * FROM user_project_access_sites ORDER BY user_id")).rows, [{ user_id: 3, site_id: 7 }, { user_id: 7, site_id: 8 }], "explicit empty scopes stay empty, viewers do not inherit legacy assigned sites");
  assert.equal(projectState.find(row => row.user_id === 8).can_view_pending_reports, 1);
  assert.equal((await connection.query("SELECT * FROM user_permissions")).rows.length, 1, "individual overrides remain unchanged");
  const defaults = (await roles.listCustomRoles(scoped)).filter(role => role.legacyRoleKey);
  assert.equal(defaults.length, 3);
  const foreman = defaults.find(role => role.legacyRoleKey === "foreman"), engineer = defaults.find(role => role.legacyRoleKey === "engineer");
  const renamed = await roles.updateCustomRole({ id: foreman.id, revision: 1, name: "Начальник смены", permissions: {} }, scoped);
  assert.equal(renamed.baseRole, "foreman", "editing a crew role preserves ownership/history semantics");
  assert.equal((await connection.query("SELECT role FROM app_users WHERE id=3")).rows[0].role, "foreman");
  await connection.query("UPDATE app_users SET role='engineer',custom_role_id=$1 WHERE id IN(3,6)", [engineer.id]);
  await roles.deleteCustomRole(renamed.id, renamed.revision, scoped);
  for (const statement of migration) if (statement.trim()) await connection.query(statement);
  assert.equal(await roles.loadCustomRole(foreman.id, scoped), null, "deleted default roles must not be recreated by bootstrap/migration");
  assert.deepEqual((await connection.query("SELECT * FROM user_project_access ORDER BY user_id")).rows, projectState);
  console.log("PASS PostgreSQL: role CRUD, assigned base identities, revision conflicts, in-use deletion protection and atomic rollback; all fixture data rolled back");
  console.log("PASS PostgreSQL: managed default role migration preserves project scopes, individual overrides, pending visibility and foreman identity; only Super-admin remains protected");
} finally { await connection.query("ROLLBACK"); connection.release(); await pool.end(); }
