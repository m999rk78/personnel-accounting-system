import assert from "node:assert/strict";
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { compileModuleGraph } from "./fixtures/compile-module-graph.mjs";

const dataUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const boundaryUrl = dataUrl(`
  export let db;
  export function configure(value){db=value;}
  export function getDatabase(){return db;}
  export async function ensureUserProjectAccessSchema(){}
  export async function loadUserProjectAccess(){return {projectAccess:{mode:'selected',siteIds:[]}};}
  export async function ensureCustomRolesSchema(){}
  export async function loadCustomRole(){return null;}
  export async function loadEffectivePermissions(){return {permissions:{},permissionsCustomized:false};}
  export function isUserRole(){return true;}
  export async function withAuditTrail(request,handler){return handler(request);}
`);
const boundary = await import(boundaryUrl);
const root = new URL("../app/auth.ts", import.meta.url);
const replacements = {
  "../db/client": boundaryUrl,
  "./permissions": boundaryUrl,
  "./roles": boundaryUrl,
  "./projectAccessServer": boundaryUrl,
  "./customRolesServer": boundaryUrl,
  "./auditLog": boundaryUrl,
  nodemailer: dataUrl("export default {};"),
};
const auth = await import(await compileModuleGraph(root, replacements));
const route = name => compileModuleGraph(new URL(`../app/api/auth/${name}/route.ts`, import.meta.url), replacements, { replacementBase: root }).then(url => import(url));
const [login, bootstrap, invitation, password] = await Promise.all([route("login"), route("bootstrap"), route("invitation"), route("password")]);
globalThis.personnelAuthSchemaPromise = Promise.resolve();
const origin = "https://auth.example.invalid";
const request = (body, path = "/api/auth/login", headers = {}) => new Request(origin + path, {
  method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: JSON.stringify(body),
});
const hashToken = token => createHash("sha256").update(token).digest("base64");

function harness() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`
    CREATE TABLE app_users(id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT, email TEXT, role TEXT, assigned_site_id INTEGER, custom_role_id INTEGER,
      active INTEGER DEFAULT 1, password_hash TEXT, password_salt TEXT, password_iterations INTEGER, activated_at TEXT, invited_at TEXT);
    CREATE TABLE login_attempts(id INTEGER PRIMARY KEY AUTOINCREMENT, attempt_key TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE user_sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, token_hash TEXT UNIQUE, expires_at TEXT, revoked_at TEXT);
    CREATE TABLE user_invitations(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, token_hash TEXT UNIQUE, expires_at TEXT, used_at TEXT);
  `);
  let queued = Promise.resolve();
  const fixture = { sql, failSession: false, afterCredentialRead: null, credentialReads: 0 };
  const db = { prepare(source) {
    return { bind(...values) { return make(values); }, ...make([]) };
    function make(values) {
      const translated = source.replace(/\s+FOR UPDATE/g, "");
      return {
        async first() {
          if (source.includes("pg_advisory_xact_lock")) return null;
          const row = sql.prepare(translated).get(...values) ?? null;
          if (source.includes("FROM app_users WHERE email = ? AND active = 1")) {
            fixture.credentialReads++;
            const next = fixture.afterCredentialRead; fixture.afterCredentialRead = null; next?.();
          }
          return row;
        },
        async all() { return { results: sql.prepare(translated).all(...values) }; },
        async run() {
          if (fixture.failSession && source.startsWith("INSERT INTO user_sessions")) throw new Error("Synthetic database secret must remain private");
          const result = sql.prepare(translated).run(...values);
          return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
        },
      };
    }
  }, async transaction(run) {
    const previous = queued;
    let release;
    queued = new Promise(resolve => { release = resolve; });
    await previous;
    sql.exec("BEGIN");
    try { const value = await run(db); sql.exec("COMMIT"); return value; }
    catch (error) { sql.exec("ROLLBACK"); throw error; }
    finally { release(); }
  } };
  boundary.configure(db);
  const count = table => sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const addUser = (plain = "synthetic-password", email = "user@example.invalid") => {
    const salt = randomBytes(16), iterations = 600_000;
    const hash = pbkdf2Sync(plain, salt, iterations, 32, "sha256").toString("base64");
    const id = Number(sql.prepare("INSERT INTO app_users(full_name,email,role,password_hash,password_salt,password_iterations) VALUES('Synthetic User',?,'engineer',?,?,?)")
      .run(email, hash, salt.toString("base64"), iterations).lastInsertRowid);
    return { id, email, password: plain, hash };
  };
  const addSession = id => {
    const token = "synthetic-session-" + id;
    sql.prepare("INSERT INTO user_sessions(user_id,token_hash,expires_at) VALUES(?,?,DATETIME('now','+1 day'))").run(id, hashToken(token));
    return `personnel_session=${token}`;
  };
  return { ...fixture, get credentialReads() { return fixture.credentialReads; }, set afterCredentialRead(value) { fixture.afterCredentialRead = value; }, set failSession(value) { fixture.failSession = value; }, db, count, addUser, addSession, close() { sql.close(); } };
}

test("account attempt identity ignores untrusted forwarding headers and normalizes email", async () => {
  const first = await auth.loginAttemptKey(request({}, undefined, { "cf-connecting-ip": "192.0.2.1" }), " User@Example.invalid ");
  const second = await auth.loginAttemptKey(request({}, undefined, { "cf-connecting-ip": "198.51.100.2", "x-forwarded-for": "203.0.113.3" }), "user@example.invalid");
  assert.equal(first, second);
  assert.notEqual(first, await auth.loginAttemptKey(request({}), "another@example.invalid"));
});

test("atomic reservations admit five concurrent account attempts and successful release preserves other attempts", async () => {
  const f = harness();
  try {
    const slots = await Promise.all(Array.from({ length: 20 }, () => auth.reserveAuthAttempt(request({}), "same@example.invalid")));
    assert.equal(slots.filter(Boolean).length, 5);
    assert.equal(f.count("login_attempts"), 10);
    await auth.releaseAuthAttempt(slots.find(Boolean));
    assert.equal(f.count("login_attempts"), 9, "the global CPU reservation survives a successful login");
    assert.ok(await auth.reserveAuthAttempt(request({}), "same@example.invalid"));
    assert.equal(await auth.reserveAuthAttempt(request({}), "same@example.invalid"), null);
    f.sql.exec("UPDATE login_attempts SET created_at=DATETIME('now','-16 minutes')");
    assert.ok(await auth.reserveAuthAttempt(request({}), "same@example.invalid"));
    assert.equal(f.count("login_attempts"), 2);
  } finally { f.close(); }
});

test("global verification budget bounds requests across different accounts", async () => {
  const f = harness();
  try {
    const slots = await Promise.all(Array.from({ length: 121 }, (_, i) => auth.reserveAuthAttempt(request({}), `user-${i}@example.invalid`)));
    assert.equal(slots.filter(Boolean).length, 120);
    assert.equal(f.count("login_attempts"), 240);
    await auth.releaseAuthAttempt(slots.find(Boolean));
    assert.equal(await auth.reserveAuthAttempt(request({}), "after-success@example.invalid"), null, "successful verification still consumed global CPU capacity");
    f.sql.exec("UPDATE login_attempts SET created_at=DATETIME('now','-61 seconds')");
    assert.ok(await auth.reserveAuthAttempt(request({}), "next-minute@example.invalid"));
  } finally { f.close(); }
});

test("actual login blocks concurrent failures before credential verification and spoofed IP cannot reset the limit", async () => {
  const f = harness();
  try {
    const user = f.addUser();
    const responses = await Promise.all(Array.from({ length: 20 }, () => login.POST(request({ email: user.email, password: "wrong-password" }))));
    assert.equal(responses.filter(r => r.status === 401).length, 5);
    assert.equal(responses.filter(r => r.status === 429).length, 15);
    assert.equal(f.credentialReads, 5);
    const spoofed = await login.POST(request({ email: user.email, password: user.password }, undefined, { "cf-connecting-ip": "203.0.113.9" }));
    assert.equal(spoofed.status, 429);
    assert.equal(spoofed.headers.get("retry-after"), "900");
    assert.equal(f.count("user_sessions"), 0);
  } finally { f.close(); }
});

test("login cannot issue a session from credentials changed during password verification", async () => {
  const f = harness();
  try {
    const user = f.addUser();
    f.afterCredentialRead = () => f.sql.prepare("UPDATE app_users SET password_hash='changed-by-other-request' WHERE id=?").run(user.id);
    const result = await login.POST(request({ email: user.email, password: user.password }));
    assert.equal(result.status, 401);
    assert.equal(f.count("user_sessions"), 0);
  } finally { f.close(); }
});

test("login account names cannot share the initial-setup reservation namespace", async () => {
  const f = harness();
  try {
    for (let i = 0; i < 5; i++) assert.ok(await auth.reserveAuthAttempt(request({}), "bootstrap"));
    const result = await login.POST(request({ email: "bootstrap", password: "synthetic-password" }));
    assert.equal(result.status, 401, "the login namespace is independent of the exhausted setup budget");
  } finally { f.close(); }
});

test("unknown and unactivated accounts perform password work but cannot authenticate", async context => {
  const derive = context.mock.method(crypto.subtle, "deriveBits", async () => new Uint8Array(32).buffer);
  assert.equal(await auth.verifyLoginPassword("synthetic-password", null), false);
  assert.equal(await auth.verifyLoginPassword("synthetic-password", { passwordHash: null, passwordSalt: null, passwordIterations: null }), false);
  assert.equal(derive.mock.callCount(), 2);
  assert.ok(derive.mock.calls.every(call => call.arguments[0].iterations === 600_000));
});

test("parallel initial setup creates exactly one administrator and one session", async () => {
  const f = harness();
  try {
    const results = await Promise.all([1, 2].map(id => bootstrap.POST(request({ fullName: `Synthetic ${id}`, email: `admin${id}@example.invalid`, password: "synthetic-password" }, "/api/auth/bootstrap"))));
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    assert.equal(f.count("app_users"), 1);
    assert.equal(f.count("user_sessions"), 1);
  } finally { f.close(); }
});

test("initial setup rolls back the administrator if session creation fails", async () => {
  const f = harness();
  try {
    f.failSession = true;
    const result = await bootstrap.POST(request({ fullName: "Synthetic", email: "admin@example.invalid", password: "synthetic-password" }, "/api/auth/bootstrap"));
    assert.equal(result.status, 500);
    assert.doesNotMatch(await result.text(), /Synthetic database secret/);
    assert.equal(f.count("app_users"), 0);
    assert.equal(f.count("user_sessions"), 0);
  } finally { f.close(); }
});

test("initial setup of an existing invited user clears its incompatible role and stale credentials", async () => {
  const f = harness();
  try {
    const id = Number(f.sql.prepare("INSERT INTO app_users(full_name,email,role,custom_role_id) VALUES('Invited User','existing@example.invalid','engineer',42)").run().lastInsertRowid);
    f.addSession(id);
    await auth.createInvitation(id, request({}));
    const result = await bootstrap.POST(request({ fullName: "Initial Admin", email: "existing@example.invalid", password: "synthetic-password" }, "/api/auth/bootstrap"));
    assert.equal(result.status, 201);
    assert.equal(f.count("app_users"), 1);
    const user = f.sql.prepare("SELECT role,custom_role_id FROM app_users WHERE id=?").get(id);
    assert.equal(user.role, "superadmin"); assert.equal(user.custom_role_id, null);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM user_sessions WHERE revoked_at IS NULL").get().n, 1);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM user_invitations WHERE used_at IS NULL").get().n, 0);
  } finally { f.close(); }
});

test("parallel use of one invitation changes credentials only once and revokes earlier sessions", async () => {
  const f = harness();
  try {
    const user = f.addUser(); f.addSession(user.id);
    const url = await auth.createInvitation(user.id, request({}));
    const token = new URL(url).searchParams.get("token");
    const responses = await Promise.all([1, 2].map(id => invitation.POST(request({ token, password: `replacement-password-${id}` }, "/api/auth/invitation"))));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
    assert.equal(f.count("user_sessions"), 2);
    assert.equal(f.sql.prepare("SELECT count(*) AS n FROM user_sessions WHERE revoked_at IS NULL").get().n, 1);
    assert.ok(f.sql.prepare("SELECT used_at FROM user_invitations").get().used_at);
    const acceptedHash = f.sql.prepare("SELECT password_hash FROM app_users WHERE id=?").get(user.id).password_hash;
    const replay = await invitation.POST(request({ token, password: "another-password" }, "/api/auth/invitation"));
    assert.equal(replay.status, 400);
    assert.equal(f.sql.prepare("SELECT password_hash FROM app_users WHERE id=?").get(user.id).password_hash, acceptedHash);
  } finally { f.close(); }
});

test("failed invitation session creation rolls back token, password and session revocation", async () => {
  const f = harness();
  try {
    const user = f.addUser(); f.addSession(user.id);
    const url = await auth.createInvitation(user.id, request({}));
    f.failSession = true;
    const result = await invitation.POST(request({ token: new URL(url).searchParams.get("token"), password: "replacement-password" }, "/api/auth/invitation"));
    assert.equal(result.status, 500);
    assert.equal(f.sql.prepare("SELECT used_at FROM user_invitations").get().used_at, null);
    assert.equal(f.sql.prepare("SELECT password_hash FROM app_users WHERE id=?").get(user.id).password_hash, user.hash);
    assert.equal(f.sql.prepare("SELECT revoked_at FROM user_sessions").get().revoked_at, null);
  } finally { f.close(); }
});

test("concurrent password changes allow one winner and invalidate outstanding invitations", async () => {
  const f = harness();
  try {
    const user = f.addUser(), cookie = f.addSession(user.id);
    await auth.createInvitation(user.id, request({}));
    const results = await Promise.all([1, 2].map(id => password.POST(request({ currentPassword: user.password, newPassword: `replacement-password-${id}` }, "/api/auth/password", { cookie }))));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal(f.sql.prepare("SELECT count(*) AS n FROM user_sessions WHERE revoked_at IS NULL").get().n, 1);
    assert.equal(f.sql.prepare("SELECT count(*) AS n FROM user_invitations WHERE used_at IS NULL").get().n, 0);
  } finally { f.close(); }
});

test("authentication bodies are bounded by actual bytes and require JSON objects", async () => {
  for (const [body, headers, status] of [["x".repeat(8193), { "content-type": "application/json" }, 413], ["[]", { "content-type": "application/json" }, 400], ["{", { "content-type": "application/json" }, 400], ["{}", { "content-type": "text/plain" }, 415]]) {
    const req = new Request(origin + "/api/auth/login", { method: "POST", headers, body });
    await assert.rejects(auth.readAuthBody(req), error => error.status === status);
  }
  assert.deepEqual(await auth.readAuthBody(request({ email: "safe@example.invalid" })), { email: "safe@example.invalid" });
});

test("production cookies stay Secure behind HTTP termination; development localhost and malformed cookies are handled", async () => {
  const f = harness(), old = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const local = new Request("http://127.0.0.1/api/auth/status");
    assert.match(await auth.createSession(1, local), /; Secure$/);
    assert.match(auth.clearSessionCookie(local), /; Secure$/);
    process.env.NODE_ENV = "development";
    assert.doesNotMatch(await auth.createSession(1, local), /; Secure/);
    assert.doesNotMatch(auth.clearSessionCookie(local), /; Secure/);
    assert.equal(await auth.refreshAuthSession(new Request(origin, { headers: { cookie: "personnel_session=%malformed" } }), 1), null);
  } finally { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; f.close(); }
});

test("origin guard rejects foreign browser requests including missing-Origin Fetch Metadata fallback", () => {
  const old = process.env.APP_ORIGIN;
  try {
    process.env.APP_ORIGIN = origin;
    assert.doesNotThrow(() => auth.assertSameOrigin(request({})));
    assert.doesNotThrow(() => auth.assertSameOrigin(new Request(origin, { method: "POST" })));
    for (const headers of [{ origin: "https://foreign.example.invalid" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
      assert.throws(() => auth.assertSameOrigin(new Request(origin, { method: "POST", headers })), error => error.status === 403);
    }
  } finally { if (old === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = old; }
});
