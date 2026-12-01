// Run only in the disposable PostgreSQL QA database. Each check uses real
// transactions/connections and the actual auth handlers; no password or cookie is logged.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { compileModuleGraph } from "./lib/compile-module-graph.mjs";

assert.ok(process.env.DATABASE_URL, "Run through the disposable PostgreSQL QA runner.");
const address = new URL(process.env.DATABASE_URL);
assert.ok(["localhost", "127.0.0.1", "::1", "[::1]"].includes(address.hostname));
assert.match(address.pathname, /^\/personnel_qa_[a-f0-9]{32}$/);
process.env.NODE_ENV = "production";
delete process.env.DATABASE_RUNTIME_BOOTSTRAP;
const schema = `auth_security_${randomUUID().replaceAll("-", "")}`;
assert.match(schema, /^auth_security_[a-f0-9]{32}$/);
const control = new pg.Pool({ connectionString: address.href, ssl: false, max: 1, connectionTimeoutMillis: 5000 });
const pool = new pg.Pool({ connectionString: address.href, ssl: false, max: 10, connectionTimeoutMillis: 5000,
  options: `-c search_path=${schema} -c statement_timeout=20000 -c lock_timeout=15000` });
const graphs = [];
let created = false;
const dataUrl = value => `data:text/javascript;base64,${Buffer.from(value).toString("base64")}`;
const boundaryUrl = dataUrl("export let db; export function configure(value){db=value;} export function getDatabase(){return db;}");
const boundary = await import(boundaryUrl);
const origin = "https://auth-qa.example.invalid";
process.env.APP_ORIGIN = origin;
const request = (body, path = "/api/auth/login", headers = {}) => new Request(origin + path, {
  method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: JSON.stringify(body),
});
async function compile(path, replacements = {}, options) {
  const graph = await compileModuleGraph(new URL(path, import.meta.url), replacements, options);
  graphs.push(graph); return import(graph.url);
}
const count = async table => {
  assert.ok(["app_users", "user_sessions", "user_invitations", "login_attempts"].includes(table));
  return (await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n;
};
const clear = () => pool.query("TRUNCATE user_sessions, user_invitations, login_attempts, app_users RESTART IDENTITY");
try {
  assert.equal((await control.query("SELECT current_database() AS name")).rows[0].name, address.pathname.slice(1));
  await control.query(`CREATE SCHEMA ${schema}`); created = true;
  // Use the migrated columns, identities, indexes and check constraints while
  // keeping all auth fixture rows separate from the other integration suites.
  for (const table of ["app_users", "user_sessions", "user_invitations", "login_attempts", "custom_roles", "user_permissions", "user_project_access", "user_project_access_sites", "sites"]) {
    await control.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  const { PostgresDatabase } = await compile("../db/client.ts");
  boundary.configure(new PostgresDatabase(pool));
  const authEntry = new URL("../app/auth.ts", import.meta.url);
  const replacements = {
    "../db/client": boundaryUrl,
    nodemailer: dataUrl("export default {};"),
    "./auditLog": dataUrl("export async function withAuditTrail(request,handler){return handler(request);}"),
  };
  const auth = await compile("../app/auth.ts", replacements);
  const [login, bootstrap, invitation, password] = await Promise.all(["login", "bootstrap", "invitation", "password"].map(name =>
    compile(`../app/api/auth/${name}/route.ts`, replacements, { replacementBase: authEntry })));

  const boot = await Promise.all([1, 2].map(id => bootstrap.POST(request({ fullName: `Synthetic Admin ${id}`, email: `admin-${id}@example.invalid`, password: "synthetic-bootstrap-password" }, "/api/auth/bootstrap"))));
  assert.deepEqual(boot.map(r => r.status).sort(), [201, 409]);
  assert.equal(await count("app_users"), 1); assert.equal(await count("user_sessions"), 1);
  assert.match(boot.find(r => r.status === 201).headers.get("set-cookie"), /; Secure$/);
  console.log("PASS PostgreSQL auth: concurrent initial setup creates one administrator and one Secure session.");

  await clear();
  await pool.query("ALTER TABLE user_sessions ADD CONSTRAINT synthetic_session_failure CHECK (false) NOT VALID");
  const failedBoot = await bootstrap.POST(request({ fullName: "Synthetic Admin", email: "admin@example.invalid", password: "synthetic-bootstrap-password" }, "/api/auth/bootstrap"));
  assert.equal(failedBoot.status, 500); assert.doesNotMatch(await failedBoot.text(), /synthetic_session_failure|constraint/);
  assert.equal(await count("app_users"), 0); assert.equal(await count("user_sessions"), 0);
  await pool.query("ALTER TABLE user_sessions DROP CONSTRAINT synthetic_session_failure");
  console.log("PASS PostgreSQL auth: failed session creation rolls back initial administrator and redacts the database error.");

  const plainPassword = "synthetic-original-password", email = "auth-worker@example.invalid";
  const initialPassword = await auth.hashPassword(plainPassword);
  const userId = (await pool.query("INSERT INTO app_users(full_name,email,role,password_hash,password_salt,password_iterations) VALUES('Synthetic Auth User',$1,'engineer',$2,$3,$4) RETURNING id",
    [email, initialPassword.hash, initialPassword.salt, initialPassword.iterations])).rows[0].id;
  await pool.query("TRUNCATE login_attempts");
  const logins = await Promise.all(Array.from({ length: 20 }, () => login.POST(request({ email, password: "incorrect-password" }))));
  assert.equal(logins.filter(r => r.status === 401).length, 5); assert.equal(logins.filter(r => r.status === 429).length, 15);
  assert.equal(await count("user_sessions"), 0);
  const spoofed = await login.POST(request({ email, password: plainPassword }, undefined, { "cf-connecting-ip": "203.0.113.11", "x-forwarded-for": "198.51.100.8" }));
  assert.equal(spoofed.status, 429);
  await pool.query("UPDATE login_attempts SET created_at=CURRENT_TIMESTAMP-INTERVAL '16 minutes'");
  const unlocked = await login.POST(request({ email, password: plainPassword }));
  assert.equal(unlocked.status, 200); assert.equal(await count("login_attempts"), 1, "successful verification retains its global CPU reservation");
  console.log("PASS PostgreSQL auth: twenty simultaneous attempts admit five; spoofed IPs do not reset quota; expiry and success release work.");

  const inviteUrl = await auth.createInvitation(userId, request({}));
  const token = new URL(inviteUrl).searchParams.get("token");
  const accepts = await Promise.all([1, 2].map(id => invitation.POST(request({ token, password: `synthetic-replacement-${id}` }, "/api/auth/invitation"))));
  assert.deepEqual(accepts.map(r => r.status).sort(), [200, 400]);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM user_sessions WHERE revoked_at IS NULL")).rows[0].n, 1);
  const acceptedCredentials = (await pool.query("SELECT password_hash,password_salt,password_iterations FROM app_users WHERE id=$1", [userId])).rows[0];
  const winner = accepts.findIndex(r => r.status === 200) + 1;
  assert.equal(await auth.verifyPassword(`synthetic-replacement-${winner}`, acceptedCredentials.password_hash, acceptedCredentials.password_salt, acceptedCredentials.password_iterations), true);
  assert.equal((await invitation.POST(request({ token, password: "synthetic-replay-password" }, "/api/auth/invitation"))).status, 400);
  console.log("PASS PostgreSQL auth: one invitation has one winner; replay cannot alter credentials; old sessions are revoked.");

  const nextInvitation = await auth.createInvitation(userId, request({}));
  const nextToken = new URL(nextInvitation).searchParams.get("token");
  const sessionsBefore = (await pool.query("SELECT id,revoked_at FROM user_sessions ORDER BY id")).rows;
  await pool.query("ALTER TABLE user_sessions ADD CONSTRAINT synthetic_session_failure CHECK (false) NOT VALID");
  const failedInvitation = await invitation.POST(request({ token: nextToken, password: "synthetic-failed-replacement" }, "/api/auth/invitation"));
  assert.equal(failedInvitation.status, 500);
  assert.equal((await pool.query("SELECT password_hash FROM app_users WHERE id=$1", [userId])).rows[0].password_hash, acceptedCredentials.password_hash);
  assert.deepEqual((await pool.query("SELECT id,revoked_at FROM user_sessions ORDER BY id")).rows, sessionsBefore);
  assert.equal((await auth.invitationUser(nextToken)).id, userId);
  await pool.query("ALTER TABLE user_sessions DROP CONSTRAINT synthetic_session_failure");
  console.log("PASS PostgreSQL auth: failed invitation session creation rolls back password, token consumption and revocations.");

  const cookie = accepts.find(r => r.status === 200).headers.get("set-cookie").split(";")[0];
  const changes = await Promise.all([1, 2].map(id => password.POST(request({ currentPassword: `synthetic-replacement-${winner}`, newPassword: `synthetic-changed-password-${id}` }, "/api/auth/password", { cookie }))));
  assert.equal(changes.filter(r => r.status === 200).length, 1);
  assert.ok(changes.every(r => [200, 401, 409].includes(r.status)));
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM user_sessions WHERE revoked_at IS NULL")).rows[0].n, 1);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM user_invitations WHERE used_at IS NULL")).rows[0].n, 0);
  assert.equal(await auth.getAuthUser(new Request(origin, { headers: { cookie } })), null);
  console.log("PASS PostgreSQL auth: competing password changes have one winner, revoke old login and invalidate outstanding invitations.");

  await pool.query("TRUNCATE login_attempts");
  const reservations = await Promise.all(Array.from({ length: 121 }, (_, i) => auth.reserveAuthAttempt(request({}), `synthetic-budget-${i}@example.invalid`)));
  assert.equal(reservations.filter(Boolean).length, 120);
  await auth.releaseAuthAttempt(reservations.find(Boolean));
  assert.equal(await auth.reserveAuthAttempt(request({}), "synthetic-budget-over@example.invalid"), null);
  await pool.query("UPDATE login_attempts SET created_at=CURRENT_TIMESTAMP-INTERVAL '61 seconds'");
  assert.ok(await auth.reserveAuthAttempt(request({}), "synthetic-budget-new@example.invalid"));
  console.log("PASS PostgreSQL auth: global verification budget is atomic, counts successful verifications and expires after one minute.");
} finally {
  await pool.end();
  if (created) await control.query(`DROP SCHEMA ${schema} CASCADE`);
  await control.end();
  await Promise.all(graphs.map(graph => graph.dispose()));
}
