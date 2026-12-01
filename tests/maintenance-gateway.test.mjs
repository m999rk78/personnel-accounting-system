import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMaintenanceGateway, MAX_UNCERTAINTY_DIAGNOSTICS, maintenanceReconciliationPaths, writeMaintenanceReconciliationReceipt, writeMaintenanceState } from "../scripts/maintenance-gateway.mjs";
import { controlMaintenance } from "../scripts/maintenance-control.mjs";
import { startProduction } from "../scripts/start-production.mjs";

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
async function close(server) { server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); }
async function until(check, timeout = 3000) {
  const start = Date.now();
  while (!await check()) { if (Date.now() - start > timeout) throw new Error("Condition timed out"); await sleep(10); }
}

async function fixture(t, handler = (_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"status":"ok"}'); }, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "personnel-maintenance-test-"));
  const upstream = createServer((req, res) => { void handler(req, res); });
  const backendPort = await listen(upstream);
  const stateFile = join(directory, "maintenance.json");
  const gateway = createMaintenanceGateway({ upstream: `http://127.0.0.1:${backendPort}`, stateFile, html: "<!doctype html><html lang=ru><h1>Технические работы</h1></html>", initialPhase: "ready", ...options });
  const { address, controlAddress } = await gateway.listen({ host: "127.0.0.1", port: 0, controlPort: 0 });
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => { await gateway.close(); await close(upstream); await rm(directory, { recursive: true, force: true }); });
  return { gateway, upstream, url, stateFile, directory, controlOptions: { stateFile, publicPort: address.port, controlPort: controlAddress.port, timeoutMs: 1000 } };
}

test("starting gateway serves standalone HTML and JSON503 without hitting application", async t => {
  let hits = 0;
  const f = await fixture(t, (_req, res) => { hits++; res.end("unexpected"); }, { initialPhase: "starting" });
  const page = await fetch(`${f.url}/reports/workers`);
  assert.equal(page.status, 503); assert.match(await page.text(), /Технические работы/);
  assert.equal(page.headers.get("x-personnel-maintenance"), "1"); assert.equal(page.headers.get("retry-after"), "5");
  const api = await fetch(`${f.url}/api/personnel-report`, { method: "POST", body: "{}" });
  assert.equal(api.status, 503);
  const blocked = await api.json(); assert.equal(blocked.code, "MAINTENANCE"); assert.equal(blocked.phase, "starting");
  const status = await fetch(`${f.url}/api/maintenance/status`);
  assert.equal(status.status, 200); assert.match(status.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await status.json(), { maintenance: true, phase: "starting", retryAfterSeconds: 5 });
  assert.equal((await fetch(`${f.url}/api/health`)).status, 503);
  assert.equal(hits, 0);
});

test("maintenance blocks all API methods and pages, keeps readiness healthy, and private control is not publicly reachable", async t => {
  const paths = [];
  const f = await fixture(t, (req, res) => { paths.push(req.url); res.end('{"status":"ok"}'); });
  writeMaintenanceState(f.stateFile, true);
  for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"]) assert.equal((await fetch(`${f.url}/api/data`, { method })).status, 503);
  assert.equal((await (await fetch(`${f.url}/api/data`)).json()).phase, "maintenance");
  const head = await fetch(`${f.url}/settings/general`, { method: "HEAD" }); assert.equal(head.status, 503); assert.equal(await head.text(), "");
  assert.equal((await fetch(`${f.url}/__maintenance/control/status`)).status, 404);
  assert.equal((await fetch(`${f.url}/api/health`)).status, 200);
  assert.deepEqual(paths, ["/api/health"]);
  assert.deepEqual(await (await fetch(`${f.url}/api/maintenance/status`)).json(), { maintenance: true, phase: "maintenance", retryAfterSeconds: 5 });
});

test("on waits for admitted GET and POST requests, rejects later traffic, and off checks health before reopening", async t => {
  const release = deferred(); let admitted = 0;
  const f = await fixture(t, async (req, res) => { if (req.url !== "/api/health") { admitted++; await release.promise; } res.end('{"status":"ok"}'); });
  const read = fetch(`${f.url}/api/data`); const write = fetch(`${f.url}/api/personnel-report`, { method: "POST", body: "{}" });
  await until(() => admitted === 2);
  let drained = false;
  const on = controlMaintenance("on", f.controlOptions).then(result => { drained = true; return result; });
  await until(() => f.gateway.snapshot().maintenance);
  assert.equal((await fetch(`${f.url}/api/data`)).status, 503);
  assert.equal((await fetch(`${f.url}/api/personnel-report`, { method: "POST" })).status, 503);
  assert.equal(admitted, 2); assert.equal(drained, false); assert.equal(f.gateway.snapshot().inFlightRequests, 2);
  release.resolve(); assert.equal((await read).status, 200); assert.equal((await write).status, 200);
  const result = await on; assert.equal(result.inFlightRequests, 0); assert.equal(result.inFlightWrites, 0);
  await controlMaintenance("off", f.controlOptions);
  assert.equal(f.gateway.snapshot().maintenance, false); assert.equal((await fetch(`${f.url}/api/data`)).status, 200);
});

test("browser disconnect does not falsely mark a still-running upstream save drained", async t => {
  const admitted = deferred(); const release = deferred();
  const f = await fixture(t, async (req, res) => { req.resume(); await new Promise(resolve => req.on("end", resolve)); admitted.resolve(); await release.promise; res.end("saved"); });
  const browser = request(`${f.url}/api/data`, { method: "POST" }); browser.on("error", () => {}); browser.end("payload");
  await admitted.promise; browser.destroy(); await sleep(20);
  const waiting = controlMaintenance("on", f.controlOptions);
  await until(() => f.gateway.snapshot().maintenance);
  assert.equal(f.gateway.snapshot().inFlightWrites, 1);
  release.resolve(); const result = await waiting;
  assert.equal(result.inFlightRequests, 0); assert.equal(result.uncertainRequests, 0);
});

for (const method of ["GET", "POST"]) {
  test(`${method} disconnect before upstream headers drains the large response without losing track of pending work`, async t => {
    const admitted = deferred(); const release = deferred(); const browserClosed = deferred();
    let requests = 0;
    const f = await fixture(t, async (req, res) => {
      requests++;
      req.resume(); await new Promise(resolve => req.on("end", resolve));
      admitted.resolve();
      await release.promise;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ saved: method === "POST", payload: "x".repeat(1024 * 1024) }));
    });
    f.gateway.server.once("request", (_req, res) => res.once("close", () => browserClosed.resolve()));
    const browser = request(`${f.url}/api/data`, { method }); browser.on("error", () => {});
    browser.end(method === "POST" ? "complete write payload" : undefined);
    try {
      await admitted.promise;
      browser.destroy(); await browserClosed.promise;
      // Closing the client must not pretend the backend operation has completed.
      assert.equal(f.gateway.snapshot().inFlightRequests, 1);
      assert.equal(f.gateway.snapshot().inFlightWrites, method === "POST" ? 1 : 0);
      const draining = f.gateway.waitForDrain({ timeoutMs: 2000 });
      release.resolve();
      await draining;
      const status = f.gateway.snapshot();
      assert.equal(requests, 1);
      assert.equal(status.inFlightRequests, 0); assert.equal(status.inFlightWrites, 0);
      assert.equal(status.uncertainRequests, 0); assert.equal(status.uncertainWrites, 0);
      assert.equal(status.backendReady, true);
    } finally {
      release.resolve(); browser.destroy(); f.upstream.closeAllConnections();
    }
  });
}

test("aborted partial uploads never reach backend and do not permanently block deployment", async t => {
  let upstreamRequests = 0; const writes = [];
  const f = await fixture(t, (req, res) => {
    upstreamRequests++; const chunks = []; req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => { if (req.method === "POST") writes.push(Buffer.concat(chunks).toString()); res.end('{"status":"ok"}'); });
  });
  const browser = request(`${f.url}/api/data`, { method: "POST", headers: { "Content-Length": "100" } });
  browser.on("error", () => {}); browser.write("partial");
  await until(() => f.gateway.snapshot().bufferedBytes === 7);
  assert.equal(upstreamRequests, 0); browser.destroy();
  await until(() => f.gateway.snapshot().inFlightRequests === 0);
  const status = f.gateway.snapshot();
  assert.equal(status.phase, "ready"); assert.equal(status.maintenance, false);
  assert.equal(status.inFlightWrites, 0); assert.equal(status.uncertainWrites, 0); assert.equal(status.uncertainRequests, 0); assert.equal(status.bufferedBytes, 0);
  assert.equal(status.reservedBodyBytes, 0);
  await f.gateway.waitForDrain();
  await controlMaintenance("on", f.controlOptions);
  await controlMaintenance("off", f.controlOptions);
  assert.equal((await fetch(`${f.url}/api/data`, { method: "POST", body: '{"hours":8}' })).status, 200);
  assert.deepEqual(writes, ['{"hours":8}'], "fresh complete save reaches backend exactly once; abandoned partial body never does");
});

for (const method of ["POST", "PUT", "PATCH", "DELETE"]) test(`${method} buffering preserves exact binary bytes, content type, and inclusive body limit`, async t => {
  const received = [];
  const f = await fixture(t, (req, res) => {
    const chunks = []; req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => { received.push({ bytes: Buffer.concat(chunks), type: req.headers["content-type"] }); res.end("saved"); });
  }, { maxBodyBytes: 8 });
  const bytes = Buffer.from([0, 1, 128, 255, 13, 10, 65, 0]);
  const response = await fetch(`${f.url}/api/data`, { method, headers: { "Content-Type": "application/octet-stream" }, body: bytes });
  assert.equal(response.status, 200); await response.text();
  assert.deepEqual(received, [{ bytes, type: "application/octet-stream" }]);
  assert.equal(f.gateway.snapshot().bufferedBytes, 0);
});

test("declared and actual chunked oversize bodies are rejected without upstream admission", async t => {
  let hits = 0;
  const f = await fixture(t, (_req, res) => { hits++; res.end("unexpected"); }, { maxBodyBytes: 8 });
  assert.equal((await fetch(`${f.url}/api/data`, { method: "POST", body: "123456789" })).status, 413);
  const response = await new Promise((resolveResponse, reject) => {
    const browser = request(`${f.url}/api/data`, { method: "POST" }, res => { res.resume(); res.on("end", () => resolveResponse({ status: res.statusCode, connection: res.headers.connection })); });
    browser.on("error", reject); browser.write("12345"); browser.end("6789");
  });
  assert.deepEqual(response, { status: 413, connection: "close" });
  assert.equal(hits, 0); assert.equal(f.gateway.snapshot().uncertainRequests, 0); assert.equal(f.gateway.snapshot().bufferedBytes, 0);
});

test("one-byte chunks cross buffer segment boundaries without changing bytes or exceeding the shared allocation budget", async t => {
  const release = deferred(), admitted = deferred();
  const bytes = Buffer.from(Array.from({ length: 64 * 1024 + 1 }, (_value, index) => index % 251));
  const f = await fixture(t, (req, res) => {
    const hash = createHash("sha256"); let length = 0;
    req.on("data", chunk => { hash.update(chunk); length += chunk.length; });
    req.on("end", async () => { admitted.resolve(); await release.promise; res.end(JSON.stringify({ length, digest: hash.digest("hex") })); });
  }, { maxBodyBytes: bytes.length, maxBufferedBytes: bytes.length });
  const response = new Promise((resolveResponse, reject) => {
    const browser = request(`${f.url}/api/data`, { method: "POST", headers: { "Content-Type": "application/octet-stream" } }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => body += chunk); res.on("end", () => resolveResponse(JSON.parse(body)));
    });
    browser.on("error", reject);
    for (let index = 0; index < bytes.length; index++) browser.write(bytes.subarray(index, index + 1));
    browser.end();
  });
  try {
    await admitted.promise;
    assert.equal(f.gateway.snapshot().reservedBodyBytes, bytes.length);
    assert.equal(f.gateway.snapshot().bufferedBytes, bytes.length);
  } finally { release.resolve(); }
  assert.deepEqual(await response, { length: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") });
  assert.equal(f.gateway.snapshot().reservedBodyBytes, 0);
});

test("incomplete upload timeout closes the rejected socket and releases capacity without uncertainty", async t => {
  let hits = 0;
  const f = await fixture(t, (_req, res) => { hits++; res.end("unexpected"); }, { bodyTimeoutMs: 30 });
  const response = await new Promise((resolveResponse, reject) => {
    const browser = request(`${f.url}/api/data`, { method: "POST", headers: { "Content-Length": "100" } }, res => { res.resume(); res.on("end", () => resolveResponse({ status: res.statusCode, connection: res.headers.connection })); });
    browser.on("error", reject); browser.write("partial");
  });
  assert.deepEqual(response, { status: 408, connection: "close" });
  assert.equal(hits, 0); assert.equal(f.gateway.snapshot().inFlightRequests, 0); assert.equal(f.gateway.snapshot().bufferedBytes, 0); assert.equal(f.gateway.snapshot().uncertainRequests, 0);
  assert.equal(f.gateway.snapshot().reservedBodyBytes, 0);
});

for (const method of ["GET", "HEAD", "OPTIONS"]) for (const framing of ["length", "chunked"]) test(`${method} ${framing} body is rejected before upstream work even if the upload never finishes`, async t => {
  let hits = 0;
  const f = await fixture(t, (_req, res) => { hits++; res.end("unexpected"); });
  const response = await new Promise((resolveResponse, reject) => {
    const browser = request(`${f.url}/api/auth/status`, { method, headers: framing === "length" ? { "Content-Length": "100" } : { "Transfer-Encoding": "chunked" } }, res => { res.resume(); res.on("end", () => resolveResponse({ status: res.statusCode, connection: res.headers.connection })); });
    browser.on("error", reject); browser.write("unfinished");
  });
  assert.deepEqual(response, { status: 400, connection: "close" });
  assert.equal(hits, 0); assert.equal(f.gateway.snapshot().inFlightRequests, 0); assert.equal(f.gateway.snapshot().uncertainRequests, 0);
});

for (const constraint of ["bytes", "requests"]) test(`aggregate ${constraint} capacity includes completed uploads while upstream work remains pending`, async t => {
  const release = deferred(); let hits = 0;
  const f = await fixture(t, async (req, res) => { hits++; req.resume(); await new Promise(resolveEnd => req.on("end", resolveEnd)); await release.promise; res.end("saved"); }, constraint === "bytes" ? { maxBufferedBytes: 6 } : { maxConcurrentWrites: 1 });
  const first = fetch(`${f.url}/api/data`, { method: "POST", body: "1234" });
  try {
    await until(() => hits === 1);
    assert.equal(f.gateway.snapshot().bufferedBytes, 4);
    const second = await fetch(`${f.url}/api/data`, { method: "POST", body: "5678" });
    assert.equal(second.status, 429); assert.equal(second.headers.get("connection"), "close"); await second.text();
    assert.equal(hits, 1); assert.equal(f.gateway.snapshot().bufferedBytes, 4);
  } finally { release.resolve(); await (await first).text(); }
  assert.equal(f.gateway.snapshot().bufferedBytes, 0); assert.equal(f.gateway.snapshot().uncertainWrites, 0);
  assert.equal((await fetch(`${f.url}/api/data`, { method: "POST", body: "next" })).status, 200);
});

async function recoveryFixture(t) {
  const f = await fixture(t, (req, res) => { if (req.url.startsWith("/api/health")) res.end("ok"); else req.socket.destroy(); });
  await (await fetch(`${f.url}/api/data`, { method: "POST", body: "{}" })).text();
  f.gateway.setPhase("ready");
  await assert.rejects(controlMaintenance("on", f.controlOptions), /неизвестным результатом/);
  return f;
}

test("private uncertainty diagnostics are bounded and omit credentials, query strings, and token paths", async t => {
  const f = await fixture(t, req => req.socket.destroy());
  for (let index = 0; index < MAX_UNCERTAINTY_DIAGNOSTICS + 3; index++) {
    f.gateway.setPhase("ready");
    await (await fetch(`${f.url}/api/auth/invitation/secret-token-${index}?key=secret-query`, { method: "POST", headers: { Authorization: "Bearer secret-header" }, body: "secret-body" })).text();
  }
  const status = await controlMaintenance("status", f.controlOptions);
  assert.equal(status.uncertainRequests, MAX_UNCERTAINTY_DIAGNOSTICS + 3); assert.equal(status.uncertainWrites, status.uncertainRequests);
  assert.equal(status.uncertaintyDiagnostics.length, MAX_UNCERTAINTY_DIAGNOSTICS); assert.equal(status.uncertaintyDiagnosticsOverflow, 3);
  assert.equal(new Set(status.uncertaintyDiagnostics.map(item => item.id)).size, MAX_UNCERTAINTY_DIAGNOSTICS);
  for (const diagnostic of status.uncertaintyDiagnostics) {
    assert.equal(diagnostic.pathname, "/api/[redacted]"); assert.equal(diagnostic.method, "POST");
    assert.equal(diagnostic.reason, "upstream-request-error"); assert.ok(Number.isFinite(Date.parse(diagnostic.startedAt))); assert.ok(Number.isFinite(Date.parse(diagnostic.observedAt)));
  }
  assert.doesNotMatch(JSON.stringify(status), /secret-/);
  const publicStatus = await (await fetch(`${f.url}/api/maintenance/status`)).json();
  assert.deepEqual(Object.keys(publicStatus).sort(), ["maintenance", "phase", "retryAfterSeconds"]);
  assert.equal((await fetch(`http://127.0.0.1:${f.controlOptions.controlPort}/status`, { method: "POST", body: "{}" })).status, 404);
});

test("explicit reconciliation durably audits expected operations and keeps maintenance enabled", async t => {
  const f = await recoveryFixture(t);
  const before = await controlMaintenance("status", f.controlOptions);
  const after = await controlMaintenance("reconcile", { ...f.controlOptions, expected: before, reason: "Проверены сохранения и журнал; активных операций нет." });
  assert.equal(after.maintenance, true); assert.equal(after.revision, before.revision); assert.equal(after.instanceId, before.instanceId);
  assert.equal(after.uncertainRequests, 0); assert.equal(after.uncertainWrites, 0); assert.equal(after.uncertaintyDiagnostics.length, 0);
  assert.equal(after.uncertaintySequence, before.uncertaintySequence); assert.equal(after.lastReconciliation.status, "accepted");
  const paths = maintenanceReconciliationPaths(f.stateFile);
  await assert.rejects(stat(paths.receipt), { code: "ENOENT" });
  const [file] = await readdir(paths.auditDirectory);
  const audit = JSON.parse(await readFile(join(paths.auditDirectory, file), "utf8"));
  assert.equal(audit.result, "ACKNOWLEDGED"); assert.equal(audit.before.uncertainWrites, 1); assert.match(audit.reason, /Проверены/);
  assert.equal((await stat(join(paths.auditDirectory, file))).mode & 0o777, 0o600);
  assert.equal((await stat(paths.auditDirectory)).mode & 0o777, 0o700);
  assert.equal((await fetch(`${f.url}/api/data`)).status, 503);
  await controlMaintenance("on", f.controlOptions); await controlMaintenance("off", f.controlOptions);
  assert.equal(f.gateway.snapshot().maintenance, false);
});

test("completed health probes do not invalidate operator expectations and HTTP alone cannot reconcile", async t => {
  const f = await recoveryFixture(t);
  const before = await controlMaintenance("status", f.controlOptions);
  await (await fetch(`${f.url}/api/health`)).text();
  const unchanged = await controlMaintenance("status", f.controlOptions);
  assert.equal(unchanged.requestSequence, before.requestSequence); assert.equal(unchanged.uncertainRequests, 1);
  await controlMaintenance("reconcile", { ...f.controlOptions, expected: before, reason: "Проверено оператором." });
});

for (const key of ["instanceId", "revision", "uncertainRequests", "uncertainWrites", "uncertaintySequence", "requestSequence"]) test(`reconciliation refuses a stale ${key}`, async t => {
  const f = await recoveryFixture(t);
  const expected = await controlMaintenance("status", f.controlOptions);
  if (["instanceId", "revision"].includes(key)) expected[key] = "00000000-0000-0000-0000-000000000000";
  else expected[key] = key === "uncertainWrites" || key === "uncertainRequests" ? 0 : expected[key] + 1;
  if (key === "uncertainRequests") expected.uncertainWrites = 0;
  const receipt = writeMaintenanceReconciliationReceipt(f.stateFile, expected, "Снимок был проверен.");
  const status = await controlMaintenance("status", f.controlOptions);
  assert.equal(status.uncertainRequests, 1); assert.equal(status.uncertainWrites, 1); assert.equal(status.maintenance, true);
  assert.deepEqual([status.lastReconciliation.id, status.lastReconciliation.status, status.lastReconciliation.code], [receipt.id, "rejected", "STATE_CHANGED"]);
});

test("missing reason, unsafe receipt permissions, symlink, expiry and audit failures never clear ambiguity", async t => {
  const f = await recoveryFixture(t);
  const expected = await controlMaintenance("status", f.controlOptions);
  const paths = maintenanceReconciliationPaths(f.stateFile);
  await assert.rejects(controlMaintenance("reconcile", { ...f.controlOptions, expected }), /причину/);
  const receipt = writeMaintenanceReconciliationReceipt(f.stateFile, expected, "Проверено.");
  await chmod(paths.receipt, 0o644);
  assert.equal((await controlMaintenance("status", f.controlOptions)).reconciliationReceiptError, "INVALID_RECEIPT_FILE");
  await rm(paths.receipt);
  await symlink(f.stateFile, paths.receipt);
  assert.equal((await controlMaintenance("status", f.controlOptions)).reconciliationReceiptError, "INVALID_RECEIPT_FILE");
  await rm(paths.receipt);
  await writeFile(paths.receipt, JSON.stringify({ ...receipt, createdAt: "2000-01-01T00:00:00.000Z", expiresAt: "2000-01-01T00:01:00.000Z" }), { mode: 0o600 });
  assert.equal((await controlMaintenance("status", f.controlOptions)).reconciliationReceiptError, "RECEIPT_NOT_APPLIED");
  await rm(paths.receipt);
  await writeFile(paths.auditDirectory, "not a directory", { mode: 0o600 });
  await assert.rejects(controlMaintenance("reconcile", { ...f.controlOptions, expected, reason: "Проверено." }), /не применено/);
  const after = await controlMaintenance("status", f.controlOptions);
  assert.equal(after.uncertainRequests, 1); assert.equal(after.uncertainWrites, 1); assert.equal(after.maintenance, true);
});

test("replaying a previously accepted receipt cannot acknowledge later ambiguous work", async t => {
  const f = await recoveryFixture(t);
  const expected = await controlMaintenance("status", f.controlOptions);
  const receipt = writeMaintenanceReconciliationReceipt(f.stateFile, expected, "Проверена первая операция.");
  assert.throws(() => writeMaintenanceReconciliationReceipt(f.stateFile, expected, "Конкурирующий оператор."), { code: "EEXIST" });
  assert.equal((await controlMaintenance("status", f.controlOptions)).uncertainRequests, 0);
  await controlMaintenance("off", f.controlOptions);
  await (await fetch(`${f.url}/api/data`, { method: "POST", body: "new operation" })).text(); f.gateway.setPhase("ready");
  await assert.rejects(controlMaintenance("on", f.controlOptions), /неизвестным результатом/);
  await writeFile(maintenanceReconciliationPaths(f.stateFile).receipt, JSON.stringify(receipt), { mode: 0o600 });
  const after = await controlMaintenance("status", f.controlOptions);
  assert.equal(after.uncertainRequests, 1); assert.equal(after.uncertainWrites, 1); assert.equal(after.uncertaintySequence, expected.uncertaintySequence + 1);
  assert.equal((await readdir(maintenanceReconciliationPaths(f.stateFile).auditDirectory)).length, 1);
});

for (const stateChange of ["active", "unhealthy", "open"]) test(`reconciliation refuses ${stateChange} application state without clearing historical ambiguity`, async t => {
  const release = deferred(), admitted = deferred();
  const f = await fixture(t, async (req, res) => {
    if (req.url === "/api/fail") { req.socket.destroy(); return; }
    if (req.url === "/api/pending") { admitted.resolve(); await release.promise; }
    res.end("ok");
  });
  await (await fetch(`${f.url}/api/fail`, { method: "POST", body: "{}" })).text(); f.gateway.setPhase("ready");
  let pending;
  try {
    if (stateChange === "active") { pending = fetch(`${f.url}/api/pending`); await admitted.promise; }
    writeMaintenanceState(f.stateFile, stateChange !== "open");
    if (stateChange === "unhealthy") f.gateway.setPhase("unavailable");
    const expected = await controlMaintenance("status", f.controlOptions);
    writeMaintenanceReconciliationReceipt(f.stateFile, expected, "Оператор запросил проверку состояния.");
    const after = await controlMaintenance("status", f.controlOptions);
    assert.equal(after.uncertainRequests, 1); assert.equal(after.uncertainWrites, 1);
    assert.equal(after.lastReconciliation.status, "rejected");
    assert.equal(after.lastReconciliation.code, { active: "REQUESTS_ACTIVE", unhealthy: "BACKEND_NOT_READY", open: "MAINTENANCE_REQUIRED" }[stateChange]);
  } finally { release.resolve(); if (pending) await (await pending).text(); }
});

test("drain timeout fails the deployment command while leaving maintenance enabled", async t => {
  const admitted = deferred(); const release = deferred();
  const f = await fixture(t, async (_req, res) => { admitted.resolve(); await release.promise; res.end("complete"); });
  const saving = fetch(`${f.url}/api/data`, { method: "POST" }); await admitted.promise;
  await assert.rejects(controlMaintenance("on", { ...f.controlOptions, timeoutMs: 40 }), /Не продолжайте деплой/);
  assert.equal(JSON.parse(await readFile(f.stateFile, "utf8")).maintenance, true);
  release.resolve(); await saving;
});

test("ambiguous upstream failures are never retried or called safely drained", async t => {
  let writes = 0;
  const f = await fixture(t, (req) => { writes++; req.socket.destroy(); });
  const response = await fetch(`${f.url}/api/data`, { method: "POST" }); assert.equal(response.status, 503);
  assert.equal((await response.json()).phase, "unavailable");
  assert.equal(writes, 1); assert.equal(f.gateway.snapshot().uncertainRequests, 1);
  assert.equal(f.gateway.snapshot().phase, "unavailable");
  await assert.rejects(controlMaintenance("on", f.controlOptions), /неизвестным результатом/);
  await assert.rejects(f.gateway.waitForDrain(), /Нельзя подтвердить/);
});

test("unhealthy off and forced maintenance fail without reopening the site", async t => {
  let healthy = false;
  const f = await fixture(t, (_req, res) => { res.writeHead(healthy ? 200 : 503); res.end("health"); });
  writeMaintenanceState(f.stateFile, true);
  await assert.rejects(controlMaintenance("off", f.controlOptions), /ещё не готово/);
  assert.equal(f.gateway.snapshot().maintenance, true);
  healthy = true; await controlMaintenance("off", f.controlOptions); assert.equal(f.gateway.snapshot().maintenance, false);
  const forced = await fixture(t, undefined, { forcedMaintenance: true }); writeMaintenanceState(forced.stateFile, true);
  await assert.rejects(controlMaintenance("off", forced.controlOptions), /MAINTENANCE_MODE/);
  assert.equal(JSON.parse(await readFile(forced.stateFile, "utf8")).maintenance, true);
});

test("unreadable maintenance state fails closed instead of admitting mutations", async t => {
  const f = await fixture(t);
  await writeFile(f.stateFile, "{not json");
  assert.equal((await fetch(`${f.url}/api/data`, { method: "POST" })).status, 503);
  assert.equal(f.gateway.snapshot().stateError, true);
});

test("off with a healthy backend but unavailable control never briefly reopens writes", async t => {
  const f = await fixture(t);
  writeMaintenanceState(f.stateFile, true);
  const observations = [];
  const timer = setInterval(() => observations.push(f.gateway.snapshot().maintenance), 5);
  try {
    await assert.rejects(controlMaintenance("off", { ...f.controlOptions, controlPort: await reservePort(), timeoutMs: 150 }));
    assert.equal(f.gateway.snapshot().maintenance, true);
    assert.ok(observations.every(Boolean));
  } finally { clearInterval(timer); }
});

test("archived lazy chunks remain available200 while pages and writes are in maintenance", async t => {
  const directory = await mkdtemp(join(tmpdir(), "personnel-gateway-static-"));
  const archiveRoot = join(directory, "static");
  await mkdir(join(archiveRoot, "chunks"), { recursive: true });
  await writeFile(join(archiveRoot, "chunks", "old-Ab12cd34.js"), "export const old=true;");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, undefined, { archiveRoot });
  writeMaintenanceState(f.stateFile, true);
  const asset = await fetch(`${f.url}/_next/static/chunks/old-Ab12cd34.js`);
  assert.equal(asset.status, 200); assert.equal(await asset.text(), "export const old=true;");
  assert.equal((await fetch(`${f.url}/reports/workers`)).status, 503);
  assert.equal((await fetch(`${f.url}/api/data`, { method: "POST" })).status, 503);
});

test("malformed absolute request targets return400 without crashing the gateway", async t => {
  const f = await fixture(t);
  const result = await new Promise((resolveResult, reject) => {
    const req = request({ hostname: "127.0.0.1", port: new URL(f.url).port, path: "http://[" }, res => { res.resume(); res.once("end", () => resolveResult(res.statusCode)); });
    req.on("error", reject); req.end();
  });
  assert.equal(result, 400);
  assert.equal((await fetch(`${f.url}/api/maintenance/status`)).status, 200);
});

async function reservePort() { const server = createServer(); const port = await listen(server); await close(server); return port; }
test("production listener starts before migration, backend remains private, and SIGTERM waits for admitted saves", async t => {
  const directory = await mkdtemp(join(tmpdir(), "personnel-production-test-"));
  await mkdir(join(directory, "dist/standalone/dist/client/_next/static/chunks"), { recursive: true });
  await writeFile(join(directory, "dist/standalone/dist/client/_next/static/chunks/test-Ab12cd34.js"), "export const ready=true;");
  await mkdir(join(directory, "public")); await writeFile(join(directory, "public/maintenance.html"), "<h1>Технические работы</h1>");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ports = new Set(); while (ports.size < 3) ports.add(await reservePort());
  const [port, backendPort, controlPort] = [...ports];
  const signals = new EventEmitter(); const migration = new EventEmitter(); let backend; let backendServer; let kills = 0; const save = deferred(); let admitted = false;
  const logs = [];
  const running = startProduction({ cwd: directory, env: { PORT: String(port), HOST: "127.0.0.1", MAINTENANCE_BACKEND_PORT: String(backendPort), MAINTENANCE_CONTROL_PORT: String(controlPort) }, signals, log: { log() {}, error: message => logs.push(message) }, spawnProcess(_node, args, options) {
    if (args[0].endsWith("apply-postgres-migrations.mjs")) return migration;
    assert.equal(args[0], join(directory, "dist/standalone/server.js"));
    assert.equal(options.env.HOST, "127.0.0.1"); assert.equal(options.env.PORT, String(backendPort));
    backend = new EventEmitter();
    backendServer = createServer(async (req, res) => { if (req.url !== "/api/health") { admitted = true; await save.promise; } res.end('{"status":"ok"}'); });
    backendServer.listen(backendPort, "127.0.0.1");
    backend.kill = () => { kills++; backendServer.closeIdleConnections(); backendServer.close(() => backend.emit("exit", 0)); return true; };
    return backend;
  } });
  const url = `http://127.0.0.1:${port}`;
  await until(async () => { try { return (await fetch(`${url}/api/maintenance/status`)).ok; } catch { return false; } });
  assert.equal((await fetch(`${url}/reports/workers`)).status, 503); assert.equal(backend, undefined);
  migration.emit("exit", 0);
  await until(async () => (await (await fetch(`${url}/api/maintenance/status`)).json()).phase === "ready");
  const response = fetch(`${url}/api/data`, { method: "POST" }); await until(() => admitted);
  signals.emit("SIGTERM");
  assert.equal((await fetch(`${url}/api/data`, { method: "POST" })).status, 503); assert.equal(kills, 0);
  save.resolve(); assert.equal((await response).status, 200); assert.equal(await running, 0);
  assert.equal(kills, 1); assert.deepEqual(logs, []);
});

test("production health monitor recovers a transient proxy failure without clearing the manual maintenance switch or uncertain requests", async t => {
  const directory = await mkdtemp(join(tmpdir(), "personnel-production-recovery-"));
  await mkdir(join(directory, "dist/client/_next/static/chunks"), { recursive: true });
  await writeFile(join(directory, "dist/client/_next/static/chunks/test-Ab12cd34.js"), "export const ready=true;");
  await mkdir(join(directory, "public")); await writeFile(join(directory, "public/maintenance.html"), "<h1>Технические работы</h1>");
  await writeFile(join(directory, "server.js"), "// Standalone image layout");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ports = new Set(); while (ports.size < 3) ports.add(await reservePort());
  const [port, backendPort, controlPort] = [...ports];
  const stateFile = join(directory, "maintenance.json");
  let backend; let backendServer;
  const running = startProduction({ cwd: directory, env: { PORT: String(port), HOST: "127.0.0.1", MAINTENANCE_BACKEND_PORT: String(backendPort), MAINTENANCE_CONTROL_PORT: String(controlPort), MAINTENANCE_STATE_FILE: stateFile }, signals: new EventEmitter(), log: { log() {}, error() {} }, spawnProcess(_node, args) {
    const child = new EventEmitter();
    if (args[0].endsWith("apply-postgres-migrations.mjs")) { queueMicrotask(() => child.emit("exit", 0)); return child; }
    assert.equal(args[0], join(directory, "server.js"));
    backend = child;
    backendServer = createServer((req, res) => { if (req.url === "/api/transient") req.socket.destroy(); else res.end('{"status":"ok"}'); });
    backendServer.listen(backendPort, "127.0.0.1");
    child.kill = () => { backendServer.closeIdleConnections(); backendServer.close(() => child.emit("exit", 1)); return true; };
    return child;
  } });
  const url = `http://127.0.0.1:${port}`;
  await until(async () => { try { return (await (await fetch(`${url}/api/maintenance/status`)).json()).phase === "ready"; } catch { return false; } });
  assert.equal((await fetch(`${url}/api/transient`, { method: "POST" })).status, 503);
  assert.equal((await (await fetch(`${url}/api/maintenance/status`)).json()).phase, "unavailable");
  writeMaintenanceState(stateFile, true);
  await until(async () => (await (await fetch(`${url}/api/maintenance/status`)).json()).phase === "maintenance", 5000);
  assert.equal((await fetch(`${url}/api/health`)).status, 200);
  const control = await (await fetch(`http://127.0.0.1:${controlPort}/status`)).json();
  assert.equal(control.backendReady, true); assert.equal(control.maintenance, true); assert.equal(control.uncertainRequests, 1);
  backend.kill(); assert.equal(await running, 1);
});

test("production monitor tolerates isolated failures, closes after consecutive failures, and logs only transitions", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const directory = await mkdtemp(join(tmpdir(), "personnel-production-monitor-"));
  await mkdir(join(directory, "dist/client/_next/static/chunks"), { recursive: true });
  await writeFile(join(directory, "dist/client/_next/static/chunks/test-Ab12cd34.js"), "export const ready=true;");
  await mkdir(join(directory, "public")); await writeFile(join(directory, "public/maintenance.html"), "<h1>Технические работы</h1>");
  await writeFile(join(directory, "server.js"), "// Standalone image layout");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ports = new Set(); while (ports.size < 3) ports.add(await reservePort());
  const [port, backendPort, controlPort] = [...ports];
  const stateFile = join(directory, "maintenance.json");
  const originalFetch = globalThis.fetch;
  let healthResult = 503; let healthChecks = 0;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    if (input !== `http://127.0.0.1:${backendPort}/api/health`) return originalFetch(input, options);
    healthChecks++;
    if (healthResult === "timeout") throw new DOMException("Timed out", "TimeoutError");
    return new Response(null, { status: healthResult });
  });
  const signals = new EventEmitter(); const logs = [];
  const running = startProduction({ cwd: directory, env: { PORT: String(port), HOST: "127.0.0.1", MAINTENANCE_BACKEND_PORT: String(backendPort), MAINTENANCE_CONTROL_PORT: String(controlPort), MAINTENANCE_STATE_FILE: stateFile }, signals, log: { log: message => logs.push(message), error: message => logs.push(message) }, spawnProcess(_node, args) {
    const child = new EventEmitter();
    if (args[0].endsWith("apply-postgres-migrations.mjs")) { queueMicrotask(() => child.emit("exit", 0)); return child; }
    const backendServer = createServer((_req, res) => res.end('{"status":"ok"}'));
    backendServer.listen(backendPort, "127.0.0.1");
    child.kill = () => { backendServer.closeIdleConnections(); backendServer.close(() => child.emit("exit", 0)); return true; };
    return child;
  } });
  const url = `http://127.0.0.1:${port}`;
  const phase = async () => (await (await fetch(`${url}/api/maintenance/status`)).json()).phase;
  const check = async result => {
    healthResult = result;
    const previous = healthChecks;
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(healthChecks, previous + 1);
    return phase();
  };
  try {
    await until(() => healthChecks > 0);
    assert.equal(await phase(), "starting");
    assert.equal((await fetch(`${url}/api/data`)).status, 503);
    healthResult = 200;
    await until(async () => await phase() === "ready");
    logs.length = 0;
    assert.equal(await check("timeout"), "ready");
    assert.equal(await check(503), "ready");
    assert.equal(await check(200), "ready");
    assert.equal(await check(503), "ready");
    assert.equal(await check(503), "ready");
    assert.deepEqual(logs, []);
    assert.equal(await check("timeout"), "unavailable");
    assert.equal((await fetch(`${url}/api/data`)).status, 503);
    assert.match(logs[0], /lost after 3 consecutive failed probes \(timeout\)/);
    assert.equal(await check(503), "unavailable"); assert.equal(logs.length, 1);
    assert.equal(await check(200), "ready");
    assert.match(logs[1], /restored.*previous failed probes: 4/);
    assert.equal(await check(200), "ready"); assert.equal(logs.length, 2);
    writeMaintenanceState(stateFile, true);
    assert.equal(await check(503), "maintenance");
    assert.equal(await check(200), "maintenance");
    assert.equal((await fetch(`${url}/api/data`)).status, 503);
    assert.equal(logs.length, 2);
  } finally {
    signals.emit("SIGTERM");
    assert.equal(await running, 0);
  }
});
