import { assertSameOrigin, authErrorResponse, clearSessionCookie, revokeSession } from "../../../auth";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await revokeSession(request);
    return Response.json({ ok: true }, { headers: { "Set-Cookie": clearSessionCookie(request), "Cache-Control": "no-store" } });
  } catch (error) {
    return authErrorResponse(error, "Не удалось завершить сеанс.", "auth.logout");
  }
}
