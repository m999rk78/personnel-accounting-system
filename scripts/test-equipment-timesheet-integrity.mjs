// Only the disposable database created by test-prepush-postgres.mjs is accepted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { rolePermissionTemplate } from "../app/permissionModel.ts";
import { compileModuleGraph } from "./lib/compile-module-graph.mjs";

assert.ok(process.env.DATABASE_URL, "Run through the disposable PostgreSQL QA runner.");
const address = new URL(process.env.DATABASE_URL);
assert.ok(["localhost", "127.0.0.1", "::1", "[::1]"].includes(address.hostname));
assert.match(address.pathname, /^\/personnel_qa_[a-f0-9]{32}$/);
process.env.NODE_ENV = "production";
delete process.env.DATABASE_RUNTIME_BOOTSTRAP;
const pool = new pg.Pool({ connectionString: address.href, ssl: false, max: 8, connectionTimeoutMillis: 5000,
  options: "-c statement_timeout=20000 -c lock_timeout=15000" });
const graphs = [];
const compile = async (path, replacements) => {
  const graph = await compileModuleGraph(new URL(path, import.meta.url), replacements);
  graphs.push(graph);
  return import(graph.url);
};
const row = async (sql, values = []) => (await pool.query(sql, values)).rows[0];
try {
  assert.equal((await row("SELECT current_database() AS name")).name, address.pathname.slice(1));
  const { PostgresDatabase } = await compile("../db/client.ts");
  const { changeEquipmentReportEntryDate } = await compile("../app/equipmentReportStore.ts");
  const { buildEquipmentTimesheetRange } = await compile("../app/timesheetExportRange.ts");
  const db = new PostgresDatabase(pool);
  const marker = `equipment-integrity-${randomUUID()}`;
  const siteId = (await row("INSERT INTO sites(name,code) VALUES($1,$1) RETURNING id", [marker])).id;
  const otherSiteId = (await row("INSERT INTO sites(name,code) VALUES($1,$1) RETURNING id", [`${marker}-other`])).id;
  const userId = (await row("INSERT INTO app_users(full_name,email,role) VALUES($1,$2,'engineer') RETURNING id", [marker, `${marker}@invalid.test`])).id;
  const actor = { id: userId, fullName: marker, role: "engineer", assignedSiteId: null,
    projectAccess: { mode: "selected", siteIds: [siteId] }, permissions: rolePermissionTemplate("engineer") };
  const refs = {};
  for (const [field, table] of Object.entries({ shiftId: "shifts", zoneId: "zones", mainWorkTypeId: "main_work_types", subworkTypeId: "subwork_types" })) {
    refs[field] = (await row(`INSERT INTO ${table}(site_id,name) VALUES($1,'QA work') RETURNING id`, [siteId])).id;
  }
  await pool.query("UPDATE subwork_types SET main_work_type_id=$1 WHERE id=$2", [refs.mainWorkTypeId, refs.subworkTypeId]);
  const unit = async (suffix, assigned = true) => {
    const id = (await row(`INSERT INTO equipment_units(site_id,identity_key,organization,equipment_type,brand,model,registration_number)
      VALUES($1,$2,'QA','Crane','QA',$3,$3) RETURNING id`, [siteId, `${marker}-${suffix}`, suffix])).id;
    if (assigned) await pool.query("INSERT INTO equipment_project_assignments(equipment_id,site_id) VALUES($1,$2)", [id, siteId]);
    return id;
  };
  const equipmentId = await unit("report");
  const markedId = await unit("manual");
  const unusedId = await unit("unused", false);
  let entry = await row(`INSERT INTO equipment_entries(site_id,work_date,equipment_id,shift_id,zone_id,main_work_type_id,subwork_type_id,hours,note,created_by,responsible_user_id)
    VALUES($1,'2032-10-31',$2,$3,$4,$5,$6,8,'QA','QA',$7) RETURNING id,revision`,
  [siteId, equipmentId, refs.shiftId, refs.zoneId, refs.mainWorkTypeId, refs.subworkTypeId, userId]);
  const boundaryUrl = `data:text/javascript;base64,${Buffer.from(`export let database,user;
    export function configure(d,u){database=d;user=u;} export function getDatabase(){return database;}
    export async function getAuthUser(){return user;} export function assertSameOrigin(){}
    export async function withAuditTrail(r,h){return h(r);}
    export async function compressJsonResponse(r,s){return s;}
    export async function importEquipmentEntries(){throw Error('Unexpected import');}`).toString("base64")}`;
  const boundary = await import(boundaryUrl);
  const route = await compile("../app/api/equipment/route.ts", {
    "../../../db/client": boundaryUrl, "../../auth": boundaryUrl, "../../auditLog": boundaryUrl,
    "../../compressJsonResponse": boundaryUrl, "../../equipmentImportServer": boundaryUrl,
  });
  const get = async (params, database = db, user = actor) => {
    boundary.configure(database, user);
    return route.GET(new Request(`http://localhost/api/equipment?${new URLSearchParams({ siteId: String(siteId), scope: "project", view: "timesheet", section: "month", ...params })}`));
  };
  const post = async (payload, user = actor, database = db) => {
    boundary.configure(database, user);
    return route.POST(new Request("http://localhost/api/equipment", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ siteId, action: "save-timesheet-mark", equipmentId: markedId, workDate: "2032-10-31", productiveHours: 6, downtimeHours: 2, ...payload }) }));
  };
  const read = async (params, database = db) => {
    const response = await get(params, database);
    assert.equal(response.status, 200);
    return response.json();
  };
  const move = async workDate => { entry = await changeEquipmentReportEntryDate(db, actor, { siteId, entryId: entry.id, revision: entry.revision, workDate }); };
  const rangeParams = { startMonth: "2032-10", endMonth: "2032-11" };
  const concurrentRead = async (nextDate, expectedCells) => {
    let moved = false;
    const interleaved = {
      prepare: sql => db.prepare(sql),
      transaction: callback => db.transaction(transaction => callback({
        prepare: sql => transaction.prepare(sql),
        async readBatch(statements) {
          const results = await transaction.readBatch(statements);
          if (!moved) { moved = true; await move(nextDate); }
          return results;
        },
      })),
    };
    const body = await read(rangeParams, interleaved);
    assert.equal(moved, true, "the actual report move must commit between monthly reads");
    assert.deepEqual(body.months.map(month => month.month), ["2032-10", "2032-11"]);
    const exported = buildEquipmentTimesheetRange(body.months, "2032-10-31", "2032-11-01");
    assert.equal(exported.totalHours, 8, "a cross-month move must neither double nor lose report hours");
    assert.deepEqual(exported.rows.find(item => item.equipmentName.includes("report")).dailyValues, expectedCells);
    assert.equal(Number((await row("SELECT sum(hours) AS hours FROM equipment_entries WHERE id=$1", [entry.id])).hours), 8);
  };
  await concurrentRead("2032-11-01", [8, ""]);
  await concurrentRead("2032-10-31", ["", 8]);
  const fresh = buildEquipmentTimesheetRange((await read(rangeParams)).months, "2032-10-31", "2032-11-01");
  assert.equal(fresh.totalHours, 8);
  console.log("PASS: equipment range GET and Excel use one PostgreSQL snapshot during forward/reverse cross-month report moves (8 hours remain 8).");

  for (const params of [
    { startMonth: "2032-10" }, { startMonth: "2032-11", endMonth: "2032-10" },
    { startMonth: "2032-10", endMonth: "2032-13" }, { startMonth: "2032-10", endMonth: "2033-11" },
    { ...rangeParams, month: "2032-10", date: "2032-10-31" }, { ...rangeParams, view: "daily", section: "daily" },
    { ...rangeParams, scope: "global", view: "registry", section: "registry" },
    { ...rangeParams, rangeStart: "2032-10-31" },
  ]) assert.equal((await get(params)).status, 400, JSON.stringify(params));
  assert.equal((await get({ startMonth: "2032-01", endMonth: "2033-01" })).status, 200, "13 calendar months allowed");
  assert.equal((await get({ ...rangeParams, siteId: String(otherSiteId) })).status, 403);
  const noTimesheet = { ...actor, permissions: { ...actor.permissions, equipment_timesheet: { view: false, create: false, update: false, delete: false } } };
  assert.equal((await get(rangeParams, db, noTimesheet)).status, 403);
  assert.equal((await get(rangeParams, db, null)).status, 401);
  console.log("PASS: equipment range validation, maximum months, project scoping and timesheet permissions.");

  let response = await post({ expectedRevision: null });
  assert.equal(response.status, 200);
  let revision = (await response.json()).mark.revision;
  assert.equal((await post({ action: "delete-unit", id: markedId })).status, 200);
  assert.equal((await row("SELECT active FROM equipment_units WHERE id=$1", [markedId])).active, 0);
  assert.equal((await read({ month: "2032-10", date: "2032-10-31" })).units.some(item => item.id === markedId), true);
  response = await post({ productiveHours: 5, downtimeHours: 1, expectedRevision: revision });
  assert.equal(response.status, 200, "archived historical mark remains editable");
  revision = (await response.json()).mark.revision;
  assert.equal((await post({ workDate: "2032-11-01" })).status, 404, "unrelated day is not a new active assignment");
  assert.equal((await post({ equipmentId: unusedId })).status, 404, "never assigned unit must stay forbidden");
  const noUpdate = { ...actor, permissions: { ...actor.permissions, equipment_timesheet: { view: true, create: true, update: false, delete: false } } };
  assert.equal((await post({ expectedRevision: revision }, noUpdate)).status, 403);
  assert.equal((await post({ clear: true, expectedRevision: revision }, noUpdate)).status, 403);
  assert.equal((await post({ clear: true, expectedRevision: revision, siteId: otherSiteId })).status, 403);
  assert.equal((await post({ clear: true, expectedRevision: "stale" })).status, 409);
  assert.equal((await post({ clear: true, expectedRevision: revision })).status, 200);
  assert.equal((await row("SELECT count(*)::int AS count FROM equipment_timesheet_marks WHERE equipment_id=$1", [markedId])).count, 0);
  assert.equal((await post({ expectedRevision: null })).status, 404, "cleared mark cannot create a new historical assignment without a report");
  assert.equal((await post({ action: "delete-unit", id: equipmentId })).status, 200);
  assert.equal((await post({ equipmentId, expectedRevision: null })).status, 200, "archived equipment with a real report may receive a correction for that day");
  assert.equal((await post({ equipmentId, workDate: "2032-11-01" })).status, 404);
  console.log("PASS: archived equipment marks can be corrected/cleared; foreign projects, unrelated days, stale revisions and missing write rights remain denied.");

  // Simulate another writer clearing the only historical mark while this writer waits.
  assert.equal((await post({ action: "assign-unit-project", equipmentId: markedId })).status, 404, "archived units do not reactivate through mark edits");
  await pool.query("INSERT INTO equipment_timesheet_marks(site_id,equipment_id,work_date,productive_hours,downtime_hours,created_by) VALUES($1,$2,'2032-10-31',4,0,'QA')", [siteId, markedId]);
  let deleted = false;
  const afterWait = {
    prepare: sql => db.prepare(sql),
    transaction: callback => db.transaction(transaction => callback({
      prepare(sql) {
        const statement = transaction.prepare(sql);
        if (sql.includes("pg_advisory_xact_lock")) {
          let values = [];
          return {
            bind(...args) { values = args; return this; },
            async first() {
              const result = await transaction.prepare(sql).bind(...values).first();
              await pool.query("DELETE FROM equipment_timesheet_marks WHERE site_id=$1 AND equipment_id=$2", [siteId, markedId]);
              deleted = true;
              return result;
            },
          };
        }
        return statement;
      },
    })),
  };
  assert.equal((await post({}, actor, afterWait)).status, 404, "eligibility must be checked after the day lock");
  assert.equal(deleted, true);
  console.log("PASS: historical eligibility is rechecked after acquiring the equipment day lock.");
} finally {
  for (const graph of graphs) await graph.dispose();
  await pool.end();
}
