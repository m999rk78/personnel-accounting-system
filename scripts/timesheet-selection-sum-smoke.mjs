// Actual application and virtualized timesheets; only intercepted synthetic HTTP.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";
import react from "@vitejs/plugin-react";

const { chromium } = await import(process.argv[2] ? `${process.argv[2]}/index.mjs` : "playwright");
const port = Number(process.argv[3] ?? 3207);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Укажите корректный порт стенда.");
const config = { configFile: false, envDir: false, publicDir: false, logLevel: "warn",
  root: fileURLToPath(new URL("../tests/fixtures", import.meta.url)), plugins: [react()],
  build: { outDir: await mkdtemp(join(tmpdir(), "timesheet-selection-sum-")), emptyOutDir: false,
    rolldownOptions: { input: fileURLToPath(new URL("../tests/fixtures/timesheet-batch-save.html", import.meta.url)) } },
  preview: { host: "127.0.0.1", port, strictPort: true } };

const rowCount = 90;
const longDepartment = "Подразделение с очень длинным названием для проверки обрезки";
const longPosition = "Уборщик производственных и служебных помещений на строительной площадке";
const longOrganization = "Организация с очень длинным названием для проверки обрезки";
const sites = [{ id: 1, name: "Учебный проект", code: "TEST", timezone: "Europe/Moscow" }];
const employees = Array.from({ length: rowCount }, (_, index) => ({ id: index + 1,
  fullName: `Сотрудник ${String(index + 1).padStart(3, "0")} С длинной фамилией для проверки обрезки`, employmentType: "ИТР", department: longDepartment,
  position: longPosition, source: "manual", siteId: 1, siteName: sites[0].name,
  availabilityStatus: "active", bitrix24Stage: "", syncError: null }));
const units = employees.map(({ id }) => ({ id, name: `Кран ${id} с очень длинным названием для проверки обрезки`, equipmentType: "Кран", brand: "Тест",
  model: `Модель ${String(id).padStart(3, "0")} с очень длинным названием для проверки обрезки`, registrationNumber: `ТЕСТ${id}`, inventoryNumber: `TEST-${id}`,
  organization: longOrganization, siteId: 1, siteName: sites[0].name, availabilityStatus: "active", unavailableFrom: null, note: "" }));
const options = { shifts: [{ id: 1, name: "день" }], zones: [], mainWorkTypes: [], subworkTypes: [], masters: [] };
const personnelMarks = employees.flatMap(employee => [
  { employeeId: employee.id, workDate: "2026-11-01", hours: 8, code: null, note: "" },
  { employeeId: employee.id, workDate: "2026-11-02", hours: 4.5, code: null, note: "" },
  { employeeId: employee.id, workDate: "2026-11-03", hours: null, code: "О", note: "" },
  { employeeId: employee.id, workDate: "2026-11-04", hours: 0, code: null, note: "" },
]);
const equipmentMarks = units.flatMap(unit => [
  { equipmentId: unit.id, workDate: "2026-11-01", productiveHours: 8, downtimeHours: 2, note: "" },
  { equipmentId: unit.id, workDate: "2026-11-02", productiveHours: 0, downtimeHours: 4, note: "" },
  { equipmentId: unit.id, workDate: "2026-11-03", productiveHours: 0, downtimeHours: 0, note: "" },
]);

let server, browser, page, currentCase = "initialisation";
const errors = [], writes = [], checks = [], clippedSummaries = [];
try {
  await build(config); server = await preview(config);
  browser = await chromium.launch({ channel: "chrome", headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  page.setDefaultTimeout(12_000);
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.clear();
    const pins = new URLSearchParams(location.search).get("pins");
    if (pins) for (const kind of ["workers", "equipment"]) {
      localStorage.setItem(`resource-report.timesheet-column-pins.${kind}.v1`, pins);
    }
  });
  await page.route("**/api/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() !== "GET") {
      writes.push(`${request.method()} ${url.pathname}`);
      return route.fulfill({ status: 405, json: { error: "Selection must not write application data." } });
    }
    const month = url.searchParams.get("month");
    let body;
    if (url.pathname === "/api/maintenance/status") body = { maintenance: false, phase: "ready" };
    else if (url.pathname === "/api/table-order") body = { ids: [], canWrite: false, hasSavedOrder: false };
    else if (url.pathname.endsWith("-report")) body = { reports: [], entries: [], canReview: true, availabilityMarks: [] };
    else if (url.pathname === "/api/timesheet") body = { siteId: 1, siteName: sites[0].name, month,
      canEdit: true, canCreate: true, canUpdate: true, canDelete: true, employees, entries: [], marks: month === "2026-11" ? personnelMarks : [] };
    else if (url.pathname === "/api/equipment") body = { siteId: 1, siteName: sites[0].name, workDate: "2026-11-05", month,
      canEditDaily: true, canCreateDaily: true, canUpdateDaily: true, canDeleteDaily: true,
      canEditTimesheet: true, canCreateTimesheet: true, canUpdateTimesheet: true, canDeleteTimesheet: true,
      canManageRegistry: true, canCreateRegistry: true, canUpdateRegistry: true, canDeleteRegistry: true,
      canManageAssignments: true, canCreateAssignments: true, canUpdateAssignments: true, canDeleteAssignments: true,
      currentUserRole: "superadmin", currentUserName: "Проверка суммы", reportSubmitted: false, foremanProgress: [],
      units, availableUnits: units, sites, entries: [], marks: month === "2026-11" ? equipmentMarks : [],
      dailyTimesheetMarks: [], filledDates: [], ...options };
    else if (url.pathname === "/api/roles") body = { roles: [], canManage: true };
    else {
      assert.equal(url.pathname, "/api/data", `Unexpected API ${url.pathname}`);
      body = { sites, employees, projectEmployees: employees, placementEmployees: employees, reportEmployees: employees,
        positionCatalog: [], employmentTypes: [{ id: 1, name: "ИТР" }], departments: [{ id: 1, name: "123" }],
        positions: [{ id: 1, name: "Инженер" }], users: [], ...options,
        entries: [], filledDates: [], employeeUsage: [], foremanProgress: [], timesheetMarks: [], reportSubmitted: false,
        projectStats: [], bitrix24Cooldowns: { inspect: { nextAllowedAt: null }, sync: { nextAllowedAt: null } } };
    }
    return route.fulfill({ json: body });
  });

  const cell = (row, column) => page.locator(`table.timesheet-resizable tbody tr[data-virtual-row="${row}"] [data-timesheet-column-id="${column}"]`);
  const summary = () => page.locator('[aria-label="Сумма выделенных часов"]');
  const sumValue = value => String(value).replace(".", ",");
  async function checkSum(value) {
    await page.waitForFunction(expected => {
      const output = document.querySelector('[aria-label="Сумма выделенных часов"]');
      return output && output.textContent.replace(/[\u00a0\u202f\s]/g, "").includes(`Сумма:${expected}ч`);
    }, sumValue(value));
  }
  async function noSum() { await summary().waitFor({ state: "hidden" }); }
  async function openFixture(kind, pins) {
    const query = new URLSearchParams({ route: `/timesheets/${kind}?month=2026-11` });
    if (pins) query.set("pins", JSON.stringify(pins));
    await page.goto(`http://127.0.0.1:${port}/timesheet-batch-save.html?${query}`);
    await cell(0, "day-1").waitFor(); await noSum();
  }
  async function checkUnclippedSum() {
    const geometry = await summary().evaluate(output => {
      const owner = output.closest("tfoot th");
      const first = owner?.parentElement?.querySelector("th");
      const root = output.closest(".timesheet-grid-shell");
      const rect = output.getBoundingClientRect();
      const visible = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { ownerIsFirst: owner === first, contentWidth: output.scrollWidth, availableWidth: output.clientWidth,
        left: rect.left, right: rect.right, rootLeft: root?.getBoundingClientRect().left,
        ownerLeft: owner?.getBoundingClientRect().left, hit: visible === output || output.contains(visible) };
    });
    assert.equal(geometry.ownerIsFirst, true, "The selected-hours label belongs to the first metadata group, not a later larger group");
    if (geometry.contentWidth > geometry.availableWidth + 1) clippedSummaries.push({ currentCase,
      textWidth: geometry.contentWidth, availableWidth: geometry.availableWidth });
    assert.ok(geometry.left >= geometry.ownerLeft && geometry.left <= geometry.ownerLeft + 17,
      "The sum starts at the left edge of the first footer label");
    assert.ok(geometry.left >= geometry.rootLeft && geometry.hit, "The selected-hours label must remain visible and unobscured");
  }
  async function checkMetadataClipping(column) {
    const target = cell(0, column);
    await target.scrollIntoViewIfNeeded(); await target.click(); await noSum();
    const style = await target.evaluate(element => {
      const css = getComputedStyle(element), range = document.createRange(); range.selectNodeContents(element);
      return { overflow: css.overflowX, ellipsis: css.textOverflow, wrapping: css.whiteSpace,
        textWidth: range.getBoundingClientRect().width, width: element.clientWidth,
        selected: element.classList.contains("timesheet-cell-selected") };
    });
    assert.equal(style.selected, true, `${column} really is selected`);
    assert.ok(style.textWidth > style.width, `${column} fixture must contain overflowing text`);
    assert.ok(["hidden", "clip"].includes(style.overflow), `Selected ${column} must clip text rather than paint over its neighbour`);
    assert.equal(style.ellipsis, "ellipsis"); assert.equal(style.wrapping, "nowrap");
  }
  async function checkDropdownAndMismatch(kind) {
    await cell(0, "day-1").click(); await checkSum(kind === "workers" ? 8 : 10);
    const dropdown = cell(0, "day-1").locator(".timesheet-cell-dropdown");
    await dropdown.waitFor({ state: "visible" });
    const dropdownStyle = await dropdown.evaluate(button => {
      const parent = button.closest("td"), rect = button.getBoundingClientRect(), parentRect = parent.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { overflow: getComputedStyle(parent).overflowX, external: rect.right > parentRect.right,
        hit: hit === button || button.contains(hit) };
    });
    assert.equal(dropdownStyle.overflow, "visible", "Only the actual dropdown cell may overflow");
    assert.equal(dropdownStyle.external, true, "The dropdown remains outside the active hours cell");
    assert.equal(dropdownStyle.hit, true, "The external dropdown is not clipped or covered by its neighbour");
    await page.keyboard.press("Escape"); await noSum();
    await page.mouse.move(0, 0);
    const mismatchStyle = await cell(0, "day-1").evaluate(element => {
      element.classList.add("mismatch"); element.tabIndex = 0; element.focus({ preventScroll: true });
      const style = getComputedStyle(element);
      const result = { shadow: style.boxShadow, outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor,
        background: style.backgroundColor, color: style.color };
      element.blur(); element.classList.remove("mismatch"); element.removeAttribute("tabindex");
      return result;
    });
    assert.equal(mismatchStyle.shadow, "none", "Mismatch cells keep their warning colour but no red inset frame");
    assert.ok(mismatchStyle.outlineStyle === "none" || mismatchStyle.outlineWidth === "0px" || mismatchStyle.outlineColor !== "rgb(180, 35, 24)",
      "A focused mismatch cell must not gain the obsolete red outline");
    assert.equal(mismatchStyle.color, "rgb(180, 35, 24)");
  }
  async function footerGeometry() {
    return page.locator(".timesheet-grid-shell").evaluate(root => {
      const frame = root.closest(".table-page-scroll-frame");
      const footer = root.querySelector("table.timesheet-resizable tfoot");
      return { viewportHeight: root.getBoundingClientRect().height, frameHeight: frame?.getBoundingClientRect().height,
        footerHeight: footer?.getBoundingClientRect().height, footerRows: footer?.rows.length,
        separateFooters: frame?.querySelectorAll(":scope > .table-page-scroll-footer").length ?? 0 };
    });
  }
  async function checkCompactFooter(before) {
    const after = await footerGeometry();
    assert.equal(after.separateFooters, 0, "The summary must not add another bar below the original table");
    assert.equal(after.footerRows, 1, "The existing daily-total footer remains a single row");
    assert.ok(typeof after.frameHeight === "number" && Math.abs(after.frameHeight - after.viewportHeight) <= 1,
      "No separate footer may consume the table's usable height");
    assert.ok(typeof before.footerHeight === "number" && Math.abs(after.footerHeight - before.footerHeight) <= 1,
      "The selection sum must not make the existing daily-total row taller");
    assert.ok(Math.abs(after.viewportHeight - before.viewportHeight) <= 1,
      "The selection sum must preserve the main table viewport height");
    assert.equal(await summary().evaluate(output => Boolean(output.closest("tfoot .timesheet-summary-label"))), true,
      "Selected hours belong inside the existing daily-total label cell");
  }
  async function range(rowStart, firstColumn, rowEnd, lastColumn) {
    const first = cell(rowStart, firstColumn), last = cell(rowEnd, lastColumn);
    await first.scrollIntoViewIfNeeded();
    await first.click(); await last.click({ modifiers: ["Shift"] });
  }
  async function drag(rowStart, firstColumn, rowEnd, lastColumn) {
    const first = cell(rowStart, firstColumn), last = cell(rowEnd, lastColumn);
    await first.scrollIntoViewIfNeeded();
    const a = await first.boundingBox(), b = await last.boundingBox();
    assert.ok(a && b);
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 });
    await page.mouse.up();
  }

  for (const kind of ["workers", "equipment"]) {
    currentCase = `${kind}: numeric hours, text and zero selection`;
    await openFixture(kind);
    const emptyFooter = await footerGeometry();
    await cell(0, "number").click(); await noSum();
    await cell(0, kind === "workers" ? "department" : "organization").click(); await noSum();
    await cell(0, "day-1").click(); await checkSum(kind === "workers" ? 8 : 10);
    await checkCompactFooter(emptyFooter);
    await cell(0, kind === "workers" ? "day-3" : "day-4").click(); await noSum();
    await cell(0, kind === "workers" ? "day-4" : "day-3").click(); await checkSum(0);
    assert.match(await summary().getAttribute("title"), /Ячеек: 1/);
    checks.push(currentCase);

    currentCase = `${kind}: drag, Shift selection and additive overlap`;
    const firstTwo = kind === "workers" ? 12.5 : 14;
    await drag(0, "day-1", 0, "day-2"); await checkSum(firstTwo);
    await range(0, "day-1", 1, "day-2"); await checkSum(firstTwo * 2);
    await cell(1, "day-1").click({ modifiers: ["Meta"] });
    await checkSum(firstTwo * 2 - (kind === "workers" ? 8 : 10));
    await cell(1, "day-1").click({ modifiers: ["Meta"] }); await checkSum(firstTwo * 2);
    await page.keyboard.press("Escape"); await noSum();
    checks.push(currentCase);

    currentCase = `${kind}: selected sum follows refreshed values without a selection change`;
    await cell(0, "day-1").click(); await checkSum(kind === "workers" ? 8 : 10);
    if (kind === "workers") personnelMarks[0].hours = 9;
    else equipmentMarks[0].productiveHours = 9;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await checkSum(kind === "workers" ? 9 : 11);
    if (kind === "workers") personnelMarks[0].hours = 8;
    else equipmentMarks[0].productiveHours = 8;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await checkSum(kind === "workers" ? 8 : 10);
    checks.push(currentCase);

    currentCase = `${kind}: entire numeric column includes unmounted rows`;
    await page.keyboard.press("Control+Space");
    await checkSum(rowCount * (kind === "workers" ? 8 : 10));
    await page.keyboard.press("Escape"); await noSum();
    checks.push(currentCase);

    currentCase = `${kind}: whole virtualized model and bottom status layout`;
    const rendered = await page.locator("table.timesheet-resizable tbody tr[data-virtual-row]").count();
    assert.ok(rendered < rowCount, "The fixture actually virtualizes rows");
    await cell(0, "day-1").click(); await page.keyboard.press("Control+a");
    await checkSum(kind === "workers" ? rowCount * 25 : rowCount * 42);
    await checkCompactFooter(emptyFooter);
    const desktop = await summary().boundingBox();
    assert.ok(desktop && desktop.y >= 0 && desktop.y + desktop.height <= 950, "Selection sum remains visible at table bottom");
    await page.screenshot({ path: `/private/tmp/compact-timesheet-sum-${kind}.png` });
    await page.setViewportSize({ width: 375, height: 760 });
    if (!await page.locator(".app-shell").evaluate(shell => shell.classList.contains("sidebar-collapsed"))) {
      await page.locator(".sidebar .sidebar-panel-toggle").click();
    }
    await cell(0, "day-1").waitFor();
    await page.keyboard.press("Escape"); await noSum();
    const narrowFooter = await footerGeometry();
    await cell(0, "day-1").click(); await page.keyboard.press("Control+a");
    await checkSum(kind === "workers" ? rowCount * 25 : rowCount * 42);
    await checkCompactFooter(narrowFooter);
    const narrow = await summary().boundingBox();
    assert.ok(narrow && narrow.x >= 0 && narrow.x + narrow.width <= 376 && narrow.y + narrow.height <= 760, "Status fits a narrow viewport");
    await page.waitForFunction(() => {
      const output = document.querySelector('[aria-label="Сумма выделенных часов"]');
      if (!output) return false;
      const rect = output.getBoundingClientRect();
      const visible = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return visible === output || output.contains(visible);
    });
    await page.screenshot({ path: `/private/tmp/compact-timesheet-sum-${kind}-narrow.png` });
    await page.setViewportSize({ width: 1440, height: 950 });
    checks.push(currentCase);

    currentCase = `${kind}: scope changes discard the previous selection sum`;
    await page.getByRole("button", { name: "Следующий месяц", exact: true }).click();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("month") === "2026-12");
    await noSum();
    checks.push(currentCase);

    const metadata = kind === "workers" ? ["number", "employmentType", "department", "fullName", "position"]
      : ["number", "equipment", "organization"];
    const profiles = [
      ["default", {}],
      ["first-two", Object.fromEntries(metadata.map((id, index) => [id, index < 2 ? "left" : null]))],
      ["number-only", Object.fromEntries(metadata.map((id, index) => [id, index === 0 ? "left" : null]))],
      ["none", Object.fromEntries(metadata.map(id => [id, null]))],
      ["first-day-left", { "day-1": "left" }],
    ];
    for (const [profile, pins] of profiles) {
      currentCase = `${kind}: production CSS clipping, first footer label and dropdown under ${profile} pins`;
      await openFixture(kind, pins);
      const before = await footerGeometry();
      for (const column of kind === "workers" ? ["position", "department", "fullName"] : ["organization", "equipment"]) {
        await checkMetadataClipping(column);
      }
      await page.screenshot({ path: join(tmpdir(), `timesheet-text-clip-${kind}-${profile}.png`) });
      await checkDropdownAndMismatch(kind);
      await cell(0, "day-1").click(); await checkSum(kind === "workers" ? 8 : 10);
      await checkCompactFooter(before); await checkUnclippedSum();
      await page.screenshot({ path: join(tmpdir(), `timesheet-left-footer-${kind}-${profile}.png`) });
      await page.keyboard.press("Control+a"); await checkSum(kind === "workers" ? rowCount * 25 : rowCount * 42);
      await checkUnclippedSum();
      await page.screenshot({ path: join(tmpdir(), `timesheet-left-footer-${kind}-${profile}-all.png`) });
      checks.push(currentCase);
    }
  }
  assert.deepEqual(errors, [], "No browser errors");
  assert.deepEqual(writes, [], "Selection must never mutate data");
  assert.deepEqual(clippedSummaries, [], "Selected sums must remain fully readable under every pin profile");
  console.log(JSON.stringify({ checks, runtimeErrors: errors.length, writes: writes.length }));
} catch (error) {
  console.error(`FAILED CASE ${currentCase}: ${String(error.message).slice(0, 1800)}`);
  if (page) {
    const screenshot = join(tmpdir(), "timesheet-selection-sum-failure.png");
    await page.screenshot({ path: screenshot }).catch(() => {});
    console.error(`FAILURE SCREENSHOT ${screenshot}`);
  }
  throw error;
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.httpServer.close(resolve));
}
