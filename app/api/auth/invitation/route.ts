import { acceptInvitation, assertSameOrigin, authErrorResponse, invitationUser, readAuthBody } from "../../../auth";

export async function GET(request: Request) {
  try {
    const token = new URL(request.url).searchParams.get("token") ?? "";
    const user = await invitationUser(token);
    return user ? Response.json({ valid: true, user }, { headers: { "Cache-Control": "no-store" } }) : Response.json({ valid: false, error: "Ссылка приглашения недействительна или уже истекла." }, { status: 404, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return authErrorResponse(error, "Не удалось проверить приглашение.", "auth.invitation-read"); }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = await readAuthBody(request);
    const result = await acceptInvitation(typeof body.token === "string" ? body.token : "", typeof body.password === "string" ? body.password : "", request);
    return Response.json({ ok: true }, { headers: { "Set-Cookie": result.cookie, "Cache-Control": "no-store" } });
  } catch (error) {
    return authErrorResponse(error, "Не удалось принять приглашение.", "auth.invitation-accept");
  }
}
