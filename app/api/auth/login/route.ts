import { getDatabase } from "../../../../db/client";
import { assertSameOrigin, authErrorResponse, authLimitResponse, createSession, ensureAuthSchema, readAuthBody, releaseAuthAttempt, reserveAuthAttempt, verifyLoginPassword } from "../../../auth";

const env = { get DB() { return getDatabase(); } };

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await ensureAuthSchema();
    const body = await readAuthBody(request);
    const email = typeof body.email === "string" ? body.email.trim().toLocaleLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!email || email.length > 254 || !password || password.length > 128) {
      return Response.json({ error: "Неверный email или пароль." }, { status: 401 });
    }
    const attempt = await reserveAuthAttempt(request, `login:${email}`);
    if (!attempt) return authLimitResponse();
    const user = await env.DB.prepare(`SELECT id, password_hash AS passwordHash, password_salt AS passwordSalt, password_iterations AS passwordIterations
      FROM app_users WHERE email = ? AND active = 1`).bind(email).first<{ id: number; passwordHash: string | null; passwordSalt: string | null; passwordIterations: number | null }>();
    const valid = await verifyLoginPassword(password, user);
    if (!user || !valid) {
      return Response.json({ error: "Неверный email или пароль." }, { status: 401 });
    }
    const cookie = await env.DB.transaction(async transaction => {
      // A password reset or disabled account must invalidate a login that was
      // already deriving its password hash when the credentials changed.
      const current = await transaction.prepare("SELECT password_hash AS passwordHash FROM app_users WHERE id = ? AND active = 1 FOR UPDATE")
        .bind(user.id).first<{ passwordHash: string | null }>();
      if (!current || current.passwordHash !== user.passwordHash) return null;
      const cookie = await createSession(user.id, request, transaction);
      await releaseAuthAttempt(attempt, transaction);
      return cookie;
    });
    if (!cookie) return Response.json({ error: "Неверный email или пароль." }, { status: 401 });
    return Response.json({ ok: true }, { headers: { "Set-Cookie": cookie, "Cache-Control": "no-store" } });
  } catch (error) {
    return authErrorResponse(error, "Не удалось выполнить вход.", "auth.login");
  }
}
