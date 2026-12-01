import { getDatabase } from "../../../../db/client";
import { withAuditTrail } from "../../../auditLog";
import { assertSameOrigin, authErrorResponse, authLimitResponse, createSession, ensureAuthSchema, getAuthUser, hashPassword, readAuthBody, releaseAuthAttempt, reserveAuthAttempt, validatePassword, verifyPassword } from "../../../auth";
import { PublicRequestError } from "../../../requestErrors";

const env = { get DB() { return getDatabase(); } };

async function handlePOST(request: Request) {
  try {
    assertSameOrigin(request);
    await ensureAuthSchema();
    const authUser = await getAuthUser(request);
    if (!authUser) return Response.json({ error: "Требуется вход в систему." }, { status: 401 });

    const body = await readAuthBody(request);
    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    validatePassword(newPassword);
    if (!currentPassword || currentPassword.length > 128) return Response.json({ error: "Текущий пароль указан неверно." }, { status: 400 });
    if (currentPassword === newPassword) return Response.json({ error: "Новый пароль должен отличаться от текущего." }, { status: 400 });
    const attempt = await reserveAuthAttempt(request, `password-change:${authUser.id}`);
    if (!attempt) return authLimitResponse();

    const credentials = await env.DB.prepare("SELECT password_hash AS passwordHash, password_salt AS passwordSalt, password_iterations AS passwordIterations FROM app_users WHERE id = ? AND active = 1")
      .bind(authUser.id).first<{ passwordHash: string | null; passwordSalt: string | null; passwordIterations: number | null }>();
    const currentPasswordValid = credentials?.passwordHash && credentials.passwordSalt && credentials.passwordIterations
      ? await verifyPassword(currentPassword, credentials.passwordHash, credentials.passwordSalt, credentials.passwordIterations)
      : false;
    if (!currentPasswordValid) {
      return Response.json({ error: "Текущий пароль указан неверно." }, { status: 400 });
    }

    const password = await hashPassword(newPassword);
    const cookie = await env.DB.transaction(async transaction => {
      const current = await transaction.prepare("SELECT password_hash AS passwordHash FROM app_users WHERE id = ? AND active = 1 FOR UPDATE")
        .bind(authUser.id).first<{ passwordHash: string | null }>();
      if (!current || current.passwordHash !== credentials!.passwordHash) throw new PublicRequestError("Пароль уже изменён. Войдите снова.", 409, "CREDENTIALS_CHANGED");
      await transaction.prepare("UPDATE app_users SET password_hash = ?, password_salt = ?, password_iterations = ?, activated_at = COALESCE(activated_at, CURRENT_TIMESTAMP) WHERE id = ?")
        .bind(password.hash, password.salt, password.iterations, authUser.id).run();
      await transaction.prepare("UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL").bind(authUser.id).run();
      await transaction.prepare("UPDATE user_invitations SET used_at = CURRENT_TIMESTAMP WHERE user_id = ? AND used_at IS NULL").bind(authUser.id).run();
      const cookie = await createSession(authUser.id, request, transaction);
      await releaseAuthAttempt(attempt, transaction);
      return cookie;
    });
    return Response.json({ ok: true }, { headers: { "Set-Cookie": cookie, "Cache-Control": "no-store" } });
  } catch (error) {
    return authErrorResponse(error, "Не удалось изменить пароль.", "auth.password-change");
  }
}

export async function POST(request: Request) {
  return withAuditTrail(request, handlePOST);
}
