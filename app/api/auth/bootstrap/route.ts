import { getDatabase } from "../../../../db/client";
import { assertSameOrigin, authErrorResponse, authLimitResponse, createSession, ensureAuthSchema, hashPassword, readAuthBody, releaseAuthAttempt, reserveAuthAttempt, validatePassword } from "../../../auth";
import { PublicRequestError } from "../../../requestErrors";

const env = { get DB() { return getDatabase(); } };

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await ensureAuthSchema();
    const configured = await env.DB.prepare("SELECT id FROM app_users WHERE active = 1 AND password_hash IS NOT NULL LIMIT 1").first();
    if (configured) return Response.json({ error: "Первый администратор уже создан." }, { status: 409 });
    const body = await readAuthBody(request);
    const fullName = typeof body.fullName === "string" ? body.fullName.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim().toLocaleLowerCase() : "";
    const plainPassword = typeof body.password === "string" ? body.password : "";
    if (!fullName || fullName.length > 200 || email.length > 254 || !/^\S+@\S+\.\S+$/.test(email)) throw new PublicRequestError("Укажите ФИО и корректный email.");
    validatePassword(plainPassword);
    const attempt = await reserveAuthAttempt(request, "bootstrap");
    if (!attempt) return authLimitResponse();
    const password = await hashPassword(plainPassword);
    const cookie = await env.DB.transaction(async transaction => {
      await transaction.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").bind("auth-first-administrator").first();
      const configured = await transaction.prepare("SELECT id FROM app_users WHERE active = 1 AND password_hash IS NOT NULL LIMIT 1").first();
      if (configured) throw new PublicRequestError("Первый администратор уже создан.", 409, "ALREADY_CONFIGURED");
      const existing = await transaction.prepare("SELECT id FROM app_users WHERE email = ? LIMIT 1 FOR UPDATE").bind(email).first<{ id: number }>();
      let userId: number;
      if (existing) {
        userId = existing.id;
        await transaction.prepare("UPDATE app_users SET full_name = ?, role = 'superadmin', assigned_site_id = NULL, custom_role_id = NULL, active = 1, password_hash = ?, password_salt = ?, password_iterations = ?, activated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .bind(fullName, password.hash, password.salt, password.iterations, userId).run();
      } else {
        const result = await transaction.prepare("INSERT INTO app_users (full_name, email, role, password_hash, password_salt, password_iterations, activated_at) VALUES (?, ?, 'superadmin', ?, ?, ?, CURRENT_TIMESTAMP)")
          .bind(fullName, email, password.hash, password.salt, password.iterations).run();
        userId = Number(result.meta.last_row_id);
      }
      await transaction.prepare("UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL").bind(userId).run();
      await transaction.prepare("UPDATE user_invitations SET used_at = CURRENT_TIMESTAMP WHERE user_id = ? AND used_at IS NULL").bind(userId).run();
      const cookie = await createSession(userId, request, transaction);
      await releaseAuthAttempt(attempt, transaction);
      return cookie;
    });
    return Response.json({ ok: true }, { status: 201, headers: { "Set-Cookie": cookie, "Cache-Control": "no-store" } });
  } catch (error) {
    return authErrorResponse(error, "Не удалось создать администратора.", "auth.bootstrap");
  }
}
