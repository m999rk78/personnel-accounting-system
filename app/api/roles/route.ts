import { readJsonBody } from "../../requestBody.ts";
import { requestErrorResponse } from "../../apiErrors.ts";
import { getDatabase } from "../../../db/client";
import { assertSameOrigin, getAuthUser } from "../../auth";
import { withAuditTrail } from "../../auditLog";
import { CustomRoleError } from "../../customRoles";
import { createCustomRole, deleteCustomRole, ensureCustomRolesSchema, listCustomRoles, updateCustomRole } from "../../customRolesServer";
import { hasPermission } from "../../permissionModel";

function canManageRoles(user: NonNullable<Awaited<ReturnType<typeof getAuthUser>>>) {
  return hasPermission(user.permissions, "access_rights", "view") && hasPermission(user.permissions, "access_rights", "update");
}

export async function GET(request: Request) {
  try {
    const user = await getAuthUser(request);
    if (!user) return Response.json({ error: "Войдите в систему." }, { status: 401 });
    if (!(["access_rights", "system_users"] as const)
      .some(resource => hasPermission(user.permissions, resource, "view") || resource === "system_users"
        && (hasPermission(user.permissions, resource, "create") || hasPermission(user.permissions, resource, "update")))) {
      return Response.json({ error: "Нет права просмотра ролей." }, { status: 403 });
    }
    await ensureCustomRolesSchema();
    return Response.json({ roles: await listCustomRoles(getDatabase()), canManage: canManageRoles(user) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return requestErrorResponse(error, "Не удалось загрузить роли.", "roles.read");
  }
}

async function createRole(request: Request) {
  try {
    assertSameOrigin(request);
    const user = await getAuthUser(request);
    if (!user) return Response.json({ error: "Войдите в систему." }, { status: 401 });
    if (!canManageRoles(user)) return Response.json({ error: "Нет права добавлять роли." }, { status: 403 });
    const payload = await readJsonBody(request) as { name?: unknown; permissions?: unknown };
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return Response.json({ error: "Передайте название и права роли." }, { status: 400 });
    const role = await createCustomRole({ name: payload.name, permissions: payload.permissions }, user.id);
    return Response.json({ role, id: role.id }, { status: 201 });
  } catch (error) {
    if (error instanceof CustomRoleError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof SyntaxError) return Response.json({ error: "Передайте название и права роли." }, { status: 400 });
    return requestErrorResponse(error, "Не удалось сохранить роль. Повторите попытку.", "roles.create");
  }
}

export async function POST(request: Request) { return withAuditTrail(request, createRole); }

async function changeRole(request: Request) {
  try {
    assertSameOrigin(request);
    const user = await getAuthUser(request);
    if (!user) return Response.json({ error: "Войдите в систему." }, { status: 401 });
    if (!canManageRoles(user)) return Response.json({ error: "Нет права изменять роли." }, { status: 403 });
    const payload = await readJsonBody(request) as { roleId?: unknown; revision?: unknown; name?: unknown; permissions?: unknown };
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new CustomRoleError("Выберите роль.");
    if (request.method === "DELETE") {
      const deleted = await deleteCustomRole(payload.roleId, payload.revision);
      return Response.json({ ok: true, id: deleted.id, name: deleted.name });
    }
    const role = await updateCustomRole({ id: payload.roleId, revision: payload.revision, name: payload.name, permissions: payload.permissions });
    return Response.json({ role, id: role.id });
  } catch (error) {
    if (error instanceof CustomRoleError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof SyntaxError) return Response.json({ error: "Передайте данные роли." }, { status: 400 });
    return requestErrorResponse(error, "Не удалось изменить роль. Повторите попытку.", "roles.change");
  }
}
export async function PATCH(request: Request) { return withAuditTrail(request, changeRole); }
export async function DELETE(request: Request) { return withAuditTrail(request, changeRole); }
