import { getDatabase } from "../db/client";
import nodemailer from "nodemailer";
import { loadEffectivePermissions } from "./permissions";
import type { PermissionSet } from "./permissionModel";
import { isUserRole, type ProjectAccess, type UserRole } from "./roles";
import { ensureUserProjectAccessSchema, loadUserProjectAccess } from "./projectAccessServer";
import { ensureCustomRolesSchema, loadCustomRole } from "./customRolesServer";
import { PublicRequestError } from "./requestErrors.ts";
import { logServerError, requestErrorResponse } from "./apiErrors.ts";
import { readRequestText } from "./requestBody.ts";

export type AuthUser = {
  id: number;
  fullName: string;
  email: string;
  role: UserRole;
  customRoleId?: number | null;
  customRoleName?: string | null;
  roleTemplate?: PermissionSet;
  assignedSiteId: number | null;
  projectAccess?: ProjectAccess;
  canViewPendingReports?: boolean;
  permissions: PermissionSet;
  permissionsCustomized: boolean;
};

const SESSION_COOKIE = "personnel_session";
const PASSWORD_ITERATIONS = 600_000;
const SESSION_DAYS = 30;
const INVITATION_HOURS = 72;
const AUTH_BODY_BYTES = 8 * 1024;
const encoder = new TextEncoder();
type AuthWriter = Pick<ReturnType<typeof getDatabase>, "prepare">;

function database() {
  return getDatabase();
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string) {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function randomToken(bytes = 32) {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  return bytesToBase64(value).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToBase64(new Uint8Array(digest));
}

function safeEqual(left: string, right: string) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

async function initializeAuthSchema() {
  const db = database();
  await db.prepare(`CREATE TABLE IF NOT EXISTS app_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL,
    assigned_site_id INTEGER,
    active INTEGER NOT NULL DEFAULT 1
  )`).run();
  const columns = await db.prepare("PRAGMA table_info(app_users)").all<{ name: string }>();
  const names = new Set(columns.results.map((column) => column.name));
  if (!names.has("password_hash")) await db.prepare("ALTER TABLE app_users ADD COLUMN password_hash TEXT").run();
  if (!names.has("password_salt")) await db.prepare("ALTER TABLE app_users ADD COLUMN password_salt TEXT").run();
  if (!names.has("password_iterations")) await db.prepare("ALTER TABLE app_users ADD COLUMN password_iterations INTEGER").run();
  if (!names.has("invited_at")) await db.prepare("ALTER TABLE app_users ADD COLUMN invited_at TEXT").run();
  if (!names.has("activated_at")) await db.prepare("ALTER TABLE app_users ADD COLUMN activated_at TEXT").run();
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS user_invitations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_user_invitations_user ON user_invitations(user_id, used_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS user_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      revoked_at TEXT
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, revoked_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS login_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempt_key TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_login_attempts_key_time ON login_attempts(attempt_key, created_at)"),
  ]);
  await db.prepare("UPDATE app_users SET role = 'superadmin', assigned_site_id = NULL WHERE role = 'office'").run();
  await ensureCustomRolesSchema(db);
  await ensureUserProjectAccessSchema(db);
}

type AuthGlobals = typeof globalThis & {
  personnelAuthSchemaPromise?: Promise<void>;
};

export function ensureAuthSchema() {
  const globals = globalThis as AuthGlobals;
  if (!globals.personnelAuthSchemaPromise) {
    const schemaTask = process.env.NODE_ENV === "production" && process.env.DATABASE_RUNTIME_BOOTSTRAP !== "true"
      ? Promise.resolve()
      : initializeAuthSchema();
    globals.personnelAuthSchemaPromise = schemaTask.catch((error) => {
      delete globals.personnelAuthSchemaPromise;
      throw error;
    });
  }
  return globals.personnelAuthSchemaPromise;
}

export async function loginAttemptKey(_request: Request, email: string) {
  // Request headers cannot establish a trustworthy client IP. The account
  // budget must remain the same across proxies, addresses and application nodes.
  return sha256(`auth-account\u0000${email.trim().toLocaleLowerCase()}`);
}

export type AuthAttempt = { accountId: number };

/** Reserve before PBKDF2; all instances share the same PostgreSQL budget. */
export async function reserveAuthAttempt(request: Request, subject: string): Promise<AuthAttempt | null> {
  const accountKey = await loginAttemptKey(request, subject);
  const globalKey = await sha256("auth-verification-global");
  return database().transaction(async transaction => {
    await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").bind("auth-attempt-reservation").first();
    await transaction.prepare("DELETE FROM login_attempts WHERE created_at <= DATETIME('now', '-15 minutes')").run();
    const account = await transaction.prepare("SELECT COUNT(*) AS count FROM login_attempts WHERE attempt_key = ? AND created_at > DATETIME('now', '-15 minutes')")
      .bind(accountKey).first<{ count: number }>();
    const global = await transaction.prepare("SELECT COUNT(*) AS count FROM login_attempts WHERE attempt_key = ? AND created_at > DATETIME('now', '-1 minute')")
      .bind(globalKey).first<{ count: number }>();
    if (Number(account?.count ?? 0) >= 5 || Number(global?.count ?? 0) >= 120) return null;
    const ids: number[] = [];
    for (const key of [accountKey, globalKey]) {
      const result = await transaction.prepare("INSERT INTO login_attempts (attempt_key) VALUES (?)").bind(key).run();
      const id = result.meta.last_row_id;
      if (id === null) throw new Error("Missing authentication reservation identity.");
      ids.push(id);
    }
    return { accountId: ids[0] };
  });
}

/** Success releases its account slot, never concurrent failures or the CPU budget. */
export async function releaseAuthAttempt(attempt: AuthAttempt, writer: AuthWriter = database()) {
  await writer.prepare("DELETE FROM login_attempts WHERE id = ?").bind(attempt.accountId).run();
}

export function authLimitResponse() {
  return Response.json({ error: "Слишком много попыток. Повторите через 15 минут.", code: "AUTH_RATE_LIMIT" }, {
    status: 429, headers: { "Retry-After": "900", "Cache-Control": "no-store" },
  });
}

export function authErrorResponse(error: unknown, fallback: string, operation: string) {
  return requestErrorResponse(error, fallback, operation);
}

export async function readAuthBody(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") throw new PublicRequestError("Запрос должен содержать JSON.", 415, "INVALID_CONTENT_TYPE");
  const text = await readRequestText(request, AUTH_BODY_BYTES, () => new PublicRequestError("Слишком большой запрос авторизации.", 413, "AUTH_BODY_TOO_LARGE"));
  let body: unknown;
  try { body = JSON.parse(text); }
  catch { throw new PublicRequestError("Некорректный формат запроса."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new PublicRequestError("Некорректный формат запроса.");
  return body as Record<string, unknown>;
}

export function validatePassword(password: string) {
  if (typeof password !== "string" || password.length < 10) throw new PublicRequestError("Пароль должен содержать не менее 10 символов.");
  if (password.length > 128) throw new PublicRequestError("Пароль не должен быть длиннее 128 символов.");
}

export async function hashPassword(password: string) {
  validatePassword(password);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PASSWORD_ITERATIONS }, material, 256);
  return { hash: bytesToBase64(new Uint8Array(bits)), salt: bytesToBase64(salt), iterations: PASSWORD_ITERATIONS };
}

export async function verifyPassword(password: string, hash: string, salt: string, iterations: number) {
  if (typeof password !== "string" || !password || password.length > 128 || !hash || !salt || !Number.isInteger(iterations) || iterations < 1 || iterations > PASSWORD_ITERATIONS) return false;
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: base64ToBytes(salt), iterations }, material, 256);
  return safeEqual(bytesToBase64(new Uint8Array(bits)), hash);
}

/** Spend the same password-work budget for unknown or unactivated accounts. */
export async function verifyLoginPassword(password: string, credentials: {
  passwordHash: string | null; passwordSalt: string | null; passwordIterations: number | null;
} | null) {
  const available = Boolean(credentials?.passwordHash && credentials.passwordSalt && credentials.passwordIterations);
  // These constants are deliberately not usable credentials for any account.
  const valid = await verifyPassword(password,
    available ? credentials!.passwordHash! : "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    available ? credentials!.passwordSalt! : "AAAAAAAAAAAAAAAAAAAAAA==",
    available ? credentials!.passwordIterations! : PASSWORD_ITERATIONS);
  return available && valid;
}

function cookieValue(request: Request, name: string) {
  const cookies = request.headers.get("cookie") ?? "";
  for (const item of cookies.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0) continue;
    if (item.slice(0, separator).trim() === name) {
      try {
        const value = decodeURIComponent(item.slice(separator + 1).trim());
        return value.length <= 512 ? value : null;
      } catch { return null; }
    }
  }
  return null;
}

export async function getAuthUser(request: Request): Promise<AuthUser | null> {
  await ensureAuthSchema();
  await ensureCustomRolesSchema();
  await ensureUserProjectAccessSchema();
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256(token);
  const user = await database().prepare(`SELECT u.id, u.full_name AS fullName, u.email, CASE WHEN u.role = 'office' THEN 'superadmin' WHEN u.role = 'admin' THEN 'engineer' ELSE u.role END AS role, u.assigned_site_id AS assignedSiteId,
      u.custom_role_id AS customRoleId
    FROM user_sessions s JOIN app_users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > CURRENT_TIMESTAMP AND u.active = 1`)
    .bind(tokenHash).first<Omit<AuthUser, "permissions" | "permissionsCustomized">>();
  if (!user || !isUserRole(user.role)) return null;
  const customRole = user.customRoleId === undefined || user.customRoleId === null ? null : await loadCustomRole(user.customRoleId);
  if (user.customRoleId !== undefined && user.customRoleId !== null && (!customRole || customRole.baseRole !== user.role)) return null;
  const projectSettings = await loadUserProjectAccess(user);
  const access = await loadEffectivePermissions(user.id, user.role, projectSettings.projectAccess, undefined, customRole, projectSettings.canViewPendingReports);
  return { ...user, ...access, ...projectSettings, ...(customRole ? { customRoleName: customRole.name, roleTemplate: customRole.permissions } : { customRoleName: null }) };
}

function sessionCookie(token: string, request: Request) {
  // TLS terminates at the production proxy; never trust forwarded headers to
  // decide whether a production credential may travel over clear-text HTTP.
  const secure = process.env.NODE_ENV === "production" || new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`;
}

export async function createSession(userId: number, request: Request, writer: AuthWriter = database()) {
  const token = randomToken();
  const tokenHash = await sha256(token);
  await writer.prepare("INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES (?, ?, DATETIME('now', ?))")
    .bind(userId, tokenHash, `+${SESSION_DAYS} days`).run();
  return sessionCookie(token, request);
}

/** Activity extends only a still-valid session; an expired or revoked token must log in again. */
export async function refreshAuthSession(request: Request, userId: number) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return null;
  const result = await database().prepare(`UPDATE user_sessions
    SET expires_at = DATETIME('now', ?)
    WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP
      AND EXISTS (SELECT 1 FROM app_users WHERE id = user_sessions.user_id AND active = 1)`)
    .bind(`+${SESSION_DAYS} days`, await sha256(token), userId).run();
  return result.meta.changes ? sessionCookie(token, request) : null;
}

export async function revokeSession(request: Request) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (token) await database().prepare("UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE token_hash = ? AND revoked_at IS NULL").bind(await sha256(token)).run();
}

export function clearSessionCookie(request: Request) {
  const secure = process.env.NODE_ENV === "production" || new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export async function createInvitation(userId: number, request: Request) {
  await ensureAuthSchema();
  const token = randomToken();
  const tokenHash = await sha256(token);
  await database().transaction(async transaction => {
    const user = await transaction.prepare("SELECT id FROM app_users WHERE id = ? AND active = 1 FOR UPDATE").bind(userId).first();
    if (!user) throw new PublicRequestError("Пользователь не найден.", 404, "USER_NOT_FOUND");
    await transaction.prepare("UPDATE user_invitations SET used_at = CURRENT_TIMESTAMP WHERE user_id = ? AND used_at IS NULL").bind(userId).run();
    await transaction.prepare("INSERT INTO user_invitations (user_id, token_hash, expires_at) VALUES (?, ?, DATETIME('now', ?))").bind(userId, tokenHash, `+${INVITATION_HOURS} hours`).run();
    await transaction.prepare("UPDATE app_users SET invited_at = CURRENT_TIMESTAMP WHERE id = ?").bind(userId).run();
  });
  const configuredOrigin = process.env.PUBLIC_APP_ORIGIN?.trim();
  const applicationOrigin = configuredOrigin ? new URL(configuredOrigin).origin : new URL(request.url).origin;
  return `${applicationOrigin}/invite?token=${encodeURIComponent(token)}`;
}

export async function invitationUser(token: string) {
  await ensureAuthSchema();
  if (!token || token.length > 256) return null;
  return database().prepare(`SELECT u.id, u.full_name AS fullName, u.email
    FROM user_invitations i JOIN app_users u ON u.id = i.user_id
    WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > CURRENT_TIMESTAMP AND u.active = 1`)
    .bind(await sha256(token)).first<{ id: number; fullName: string; email: string }>();
}

export async function acceptInvitation(token: string, password: string, request: Request) {
  const invitedUser = await invitationUser(token);
  if (!invitedUser) throw new PublicRequestError("Ссылка приглашения недействительна или уже истекла.", 400, "INVALID_INVITATION");
  validatePassword(password);
  const attempt = await reserveAuthAttempt(request, `invitation:${token}`);
  if (!attempt) throw new PublicRequestError("Слишком много попыток. Повторите через 15 минут.", 429, "AUTH_RATE_LIMIT");
  const passwordData = await hashPassword(password);
  const tokenHash = await sha256(token);
  return database().transaction(async transaction => {
    const user = await transaction.prepare("SELECT id, full_name AS fullName, email FROM app_users WHERE id = ? AND active = 1 FOR UPDATE")
      .bind(invitedUser.id).first<typeof invitedUser>();
    if (!user) throw new PublicRequestError("Ссылка приглашения недействительна или уже истекла.", 400, "INVALID_INVITATION");
    const consumed = await transaction.prepare(`UPDATE user_invitations SET used_at = CURRENT_TIMESTAMP
      WHERE token_hash = ? AND user_id = ? AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP`)
      .bind(tokenHash, user.id).run();
    if (consumed.meta.changes !== 1) throw new PublicRequestError("Ссылка приглашения недействительна или уже истекла.", 400, "INVALID_INVITATION");
    await transaction.prepare("UPDATE user_invitations SET used_at = CURRENT_TIMESTAMP WHERE user_id = ? AND used_at IS NULL").bind(user.id).run();
    await transaction.prepare("UPDATE app_users SET password_hash = ?, password_salt = ?, password_iterations = ?, activated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(passwordData.hash, passwordData.salt, passwordData.iterations, user.id).run();
    await transaction.prepare("UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL").bind(user.id).run();
    const cookie = await createSession(user.id, request, transaction);
    await releaseAuthAttempt(attempt, transaction);
    return { user, cookie };
  });
}

export async function sendInvitationEmail(input: { to: string; fullName: string; invitationUrl: string; userId: number }) {
  const provider = process.env.MAIL_PROVIDER?.trim().toLocaleLowerCase() ?? "";
  const from = process.env.MAIL_FROM ?? "";
  if (!provider || !from) return { sent: false, reason: "email-not-configured" as const };
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const subject = "Приглашение в систему учёта персонала";
  const text = `Здравствуйте, ${input.fullName}!\n\nВас пригласили в систему учёта персонала.\nСоздайте пароль и войдите: ${input.invitationUrl}\n\nСсылка действует ${INVITATION_HOURS} часа.`;
  const html = `<p>Здравствуйте, ${escape(input.fullName)}!</p><p>Вас пригласили в систему учёта персонала.</p><p><a href="${escape(input.invitationUrl)}">Создать пароль и войти</a></p><p>Ссылка действует ${INVITATION_HOURS} часа.</p>`;
  try {
    let response: Response;
    if (provider === "yandex-postbox") {
      const apiKeyId = process.env.YANDEX_POSTBOX_API_KEY_ID ?? "";
      const apiKeySecret = process.env.YANDEX_POSTBOX_API_KEY_SECRET ?? "";
      if (apiKeyId && apiKeySecret) {
        const transport = nodemailer.createTransport({
          host: "postbox.cloud.yandex.net",
          port: 465,
          secure: true,
          auth: { user: apiKeyId, pass: apiKeySecret },
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 20_000,
          disableFileAccess: true,
          disableUrlAccess: true,
        });
        await transport.sendMail({ from, to: input.to, subject, text, html });
        return { sent: true as const };
      }
      const tokenResponse = await fetch("http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token", {
        headers: { "Metadata-Flavor": "Google" },
        signal: AbortSignal.timeout(3_000),
      });
      if (!tokenResponse.ok) throw new Error(`Cloud metadata returned ${tokenResponse.status}`);
      const tokenPayload = await tokenResponse.json() as { access_token?: string };
      if (!tokenPayload.access_token) throw new Error("Cloud metadata did not return an IAM token");
      response = await fetch("https://postbox.cloud.yandex.net/v2/email/outbound-emails", {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: { "Content-Type": "application/json", "X-YaCloud-SubjectToken": tokenPayload.access_token },
        body: JSON.stringify({
          FromEmailAddress: from,
          Destination: { ToAddresses: [input.to] },
          Content: {
            Simple: {
              Subject: { Data: subject, Charset: "UTF-8" },
              Body: {
                Text: { Data: text, Charset: "UTF-8" },
                Html: { Data: html, Charset: "UTF-8" },
              },
            },
          },
        }),
      });
    } else if (provider === "resend") {
      const apiKey = process.env.RESEND_API_KEY ?? "";
      if (!apiKey) return { sent: false, reason: "email-not-configured" as const };
      response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": `personnel-invite-${input.userId}` },
        body: JSON.stringify({ from, to: [input.to], subject, html, text }),
      });
    } else {
      return { sent: false, reason: "email-not-configured" as const };
    }
    if (!response.ok) console.error("Invitation email provider error", { provider, status: response.status });
    return response.ok ? { sent: true as const } : { sent: false as const, reason: "email-provider-error" as const };
  } catch (error) {
    logServerError("auth.invitation-email", error);
    return { sent: false as const, reason: "email-provider-error" as const };
  }
}

export function assertSameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  const foreignRequest = () => new PublicRequestError("Запрос с другого сайта отклонён.", 403, "INVALID_ORIGIN");
  // Non-browser clients may omit Origin. Browsers supply Fetch Metadata even
  // for requests with a stripped Origin; never admit a cross-site fallback.
  if (!origin) {
    const fetchSite = request.headers.get("sec-fetch-site");
    if (fetchSite === "cross-site" || fetchSite === "same-site") throw foreignRequest();
    return;
  }
  const allowedOrigins = new Set([new URL(request.url).origin]);
  for (const configuredOrigin of (process.env.APP_ORIGIN ?? "").split(/[,;\s]+/)) {
    const value = configuredOrigin.trim();
    if (value) allowedOrigins.add(new URL(value).origin);
  }
  let requestOrigin: string;
  try {
    requestOrigin = new URL(origin).origin;
  } catch {
    throw foreignRequest();
  }
  if (!allowedOrigins.has(requestOrigin)) throw foreignRequest();
}
