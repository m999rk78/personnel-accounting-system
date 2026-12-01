import { createServer, request as httpRequest } from "node:http";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { serveMaintenanceAsset } from "./maintenance-assets.mjs";

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
const PHASES = new Set(["starting", "stopping", "ready", "unavailable"]);
export const MAX_GATEWAY_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_GATEWAY_BUFFER_BYTES = 64 * 1024 * 1024;
export const MAX_GATEWAY_CONCURRENT_WRITES = 32;
export const MAX_UNCERTAINTY_DIAGNOSTICS = 50;
const RECEIPT_MAX_BYTES = 16 * 1024;
const RECEIPT_LIFETIME_MS = 120000;
const BODY_SEGMENT_BYTES = 64 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SAFE_DIAGNOSTIC_PATHS = new Set(["/", "/login", "/invite", "/api/data", "/api/equipment", "/api/personnel-report", "/api/personnel-report-draft", "/api/equipment-report", "/api/equipment-report-draft", "/api/timesheet", "/api/roles", "/api/audit-log", "/api/access-rights", "/api/statistics", "/api/table-order", "/api/work-types", "/api/auth/login", "/api/auth/logout", "/api/auth/status", "/api/auth/invitation", "/api/auth/password", "/api/auth/bootstrap"]);
export const defaultMaintenanceStateFile = (cwd = process.cwd()) => resolve(cwd, ".runtime/maintenance.json");
export const maintenanceReconciliationPaths = stateFile => ({ receipt: `${stateFile}.reconcile.json`, auditDirectory: `${stateFile}.reconciliations` });
const hasControlCharacters = value => Array.from(value).some(character => { const code = character.codePointAt(0); return code < 32 || code >= 127 && code <= 159; });

export function maintenanceReconciliationExpectation(status) {
  if (!status || !UUID.test(status.instanceId ?? "") || !UUID.test(status.revision ?? "")) throw new Error("Укажите instanceId и revision проверенного состояния.");
  const expected = { instanceId: status.instanceId, revision: status.revision };
  for (const key of ["uncertainRequests", "uncertainWrites", "uncertaintySequence", "requestSequence"]) {
    if (!Number.isSafeInteger(status[key]) || status[key] < 0) throw new Error(`Укажите проверенное значение ${key}.`);
    expected[key] = status[key];
  }
  if (expected.uncertainWrites > expected.uncertainRequests || expected.uncertaintySequence < expected.uncertainRequests) throw new Error("Некорректные ожидаемые счётчики.");
  return expected;
}

function privateDirectory(path, create = false) {
  if (create) mkdirSync(path, { mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o022 || typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("Каталог подтверждения должен принадлежать текущему пользователю и быть защищён от записи другими пользователями.");
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function readPrivateReceipt(stateFile) {
  const path = maintenanceReconciliationPaths(stateFile).receipt;
  privateDirectory(dirname(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > RECEIPT_MAX_BYTES || typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("Небезопасный файл подтверждения.");
    const bytes = Buffer.alloc(RECEIPT_MAX_BYTES + 1);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    if (length > RECEIPT_MAX_BYTES || fstatSync(fd).size > RECEIPT_MAX_BYTES) throw new Error("Файл подтверждения слишком большой.");
    return { value: JSON.parse(bytes.toString("utf8", 0, length)), stat };
  } finally { closeSync(fd); }
}

function removeReceiptIfUnchanged(stateFile, stat) {
  const path = maintenanceReconciliationPaths(stateFile).receipt;
  try {
    const current = lstatSync(path);
    if (current.dev === stat.dev && current.ino === stat.ino) { unlinkSync(path); syncDirectory(dirname(path)); }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}

export function removeMaintenanceReconciliationReceipt(stateFile, id) {
  try {
    const receipt = readPrivateReceipt(stateFile);
    if (receipt.value.id === id) removeReceiptIfUnchanged(stateFile, receipt.stat);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}

/** This filesystem receipt is the authority; the loopback HTTP endpoint stays read-only. */
export function writeMaintenanceReconciliationReceipt(stateFile, status, reason) {
  const expected = maintenanceReconciliationExpectation(status);
  if (typeof reason !== "string" || !reason.trim() || reason.length > 1000 || hasControlCharacters(reason)) throw new Error("Укажите причину подтверждения после проверки операций (1–1000 символов, без управляющих символов).");
  const now = Date.now();
  const receipt = { version: 1, id: randomUUID(), expected, reason: reason.trim(), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + RECEIPT_LIFETIME_MS).toISOString() };
  const path = maintenanceReconciliationPaths(stateFile).receipt;
  privateDirectory(dirname(path));
  const temporary = `${path}.${receipt.id}.tmp`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let published = false;
  try {
    try { writeFileSync(fd, `${JSON.stringify(receipt)}\n`); fsyncSync(fd); }
    finally { closeSync(fd); }
    linkSync(temporary, path); published = true;
  } finally { unlinkSync(temporary); }
  try { syncDirectory(dirname(path)); }
  catch (error) { if (published) removeMaintenanceReconciliationReceipt(stateFile, receipt.id); throw error; }
  return receipt;
}

function writeReconciliationAudit(stateFile, receipt, result, snapshot, suffix = "") {
  const { auditDirectory } = maintenanceReconciliationPaths(stateFile);
  try { privateDirectory(auditDirectory, true); }
  catch (error) { if (error.code === "EEXIST") privateDirectory(auditDirectory); else throw error; }
  const fd = openSync(resolve(auditDirectory, `${receipt.id}${suffix}.json`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify({ version: 1, id: receipt.id, time: new Date().toISOString(), action: "operator-reconciliation", result, reason: receipt.reason, expected: receipt.expected, before: snapshot })}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncDirectory(auditDirectory);
  syncDirectory(dirname(auditDirectory));
}

export function writeMaintenanceState(path, maintenance) {
  const value = { maintenance, revision: randomUUID() };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${value.revision}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return value;
}

function readMaintenanceState(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (typeof value.maintenance !== "boolean" || typeof value.revision !== "string") throw new Error("Invalid maintenance state");
    return { maintenance: value.maintenance, revision: value.revision, stateError: false };
  } catch (error) {
    if (error.code === "ENOENT") return { maintenance: false, revision: null, stateError: false };
    // A damaged or unreadable switch must never silently reopen writes.
    return { maintenance: true, revision: null, stateError: true };
  }
}

function copyHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_HEADERS.has(name.toLowerCase())));
}
function requestPath(url) {
  try { return new URL(url ?? "/", "http://localhost").pathname; }
  catch { return null; }
}

export function createMaintenanceGateway({ upstream, stateFile, html, htmlPath, archiveRoot, forcedMaintenance = false, initialPhase = "starting", retryAfterSeconds = 5, maxBodyBytes = MAX_GATEWAY_BODY_BYTES, maxBufferedBytes = MAX_GATEWAY_BUFFER_BYTES, maxConcurrentWrites = MAX_GATEWAY_CONCURRENT_WRITES, bodyTimeoutMs = 60000 }) {
  const target = new URL(upstream);
  if (target.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) throw new Error("Backend must use loopback HTTP.");
  const page = html ?? readFileSync(htmlPath, "utf8");
  for (const [value, cap] of [[maxBodyBytes, MAX_GATEWAY_BODY_BYTES], [maxBufferedBytes, MAX_GATEWAY_BUFFER_BYTES], [maxConcurrentWrites, MAX_GATEWAY_CONCURRENT_WRITES], [bodyTimeoutMs, 120000]]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > cap) throw new Error("Некорректный лимит приёма запросов.");
  }
  const instanceId = randomUUID();
  let phase = initialPhase;
  let activeWrites = 0;
  let activeRequests = 0;
  let uncertainWrites = 0;
  let uncertainRequests = 0;
  let uncertaintySequence = 0;
  let requestSequence = 0;
  let bufferedBytes = 0;
  let reservedBodyBytes = 0;
  let uncertaintyDiagnostics = [];
  let uncertaintyDiagnosticsOverflow = 0;
  let lastReconciliation = null;
  let reconciliationReceiptError = null;
  let closing = false;
  let closeTask;
  const sockets = new Set();
  const state = () => {
    const disk = readMaintenanceState(stateFile);
    const maintenance = forcedMaintenance || disk.maintenance || phase !== "ready";
    return { ...disk, instanceId, maintenance, phase: phase === "ready" && (forcedMaintenance || disk.maintenance) ? "maintenance" : phase, backendReady: phase === "ready", forcedMaintenance, inFlightRequests: activeRequests, inFlightWrites: activeWrites, bufferedBytes, reservedBodyBytes, uncertainWrites, uncertainRequests, uncertaintySequence, requestSequence, uncertaintyDiagnostics: uncertaintyDiagnostics.map(item => ({ ...item })), uncertaintyDiagnosticsOverflow, lastReconciliation, reconciliationReceiptError, retryAfterSeconds };
  };
  const reconciliationRefusal = expected => {
    const snapshot = state();
    if (snapshot.stateError || !snapshot.revision) return "STATE_UNREADABLE";
    if (!snapshot.maintenance || !readMaintenanceState(stateFile).maintenance) return "MAINTENANCE_REQUIRED";
    if (!snapshot.backendReady || snapshot.forcedMaintenance || closing) return "BACKEND_NOT_READY";
    if (snapshot.inFlightRequests || snapshot.inFlightWrites) return "REQUESTS_ACTIVE";
    for (const key of Object.keys(expected)) if (snapshot[key] !== expected[key]) return "STATE_CHANGED";
    if (!snapshot.uncertainRequests) return "NOTHING_TO_RECONCILE";
    return null;
  };
  const processReconciliationReceipt = () => {
    let receipt;
    try { receipt = readPrivateReceipt(stateFile); }
    catch (error) { reconciliationReceiptError = error.code === "ENOENT" ? null : "INVALID_RECEIPT_FILE"; return; }
    const value = receipt.value;
    try {
      if (value?.version !== 1 || !UUID.test(value.id ?? "") || typeof value.reason !== "string" || !value.reason.trim() || value.reason.length > 1000 || hasControlCharacters(value.reason)) throw new Error("Invalid receipt");
      const expected = maintenanceReconciliationExpectation(value.expected);
      value.expected = expected;
      const created = Date.parse(value.createdAt), expires = Date.parse(value.expiresAt), now = Date.now();
      if (!Number.isFinite(created) || !Number.isFinite(expires) || created > now || expires <= now || expires <= created || expires - created > RECEIPT_LIFETIME_MS) throw new Error("Expired receipt");
      reconciliationReceiptError = null;
      if (lastReconciliation?.id === value.id) { removeReceiptIfUnchanged(stateFile, receipt.stat); return; }
      let refusal = reconciliationRefusal(expected);
      // The audit is durable before counters change. A receipt can never be
      // replayed after its audit file already exists (exclusive creation).
      writeReconciliationAudit(stateFile, value, refusal ?? "ACKNOWLEDGED", state());
      if (!refusal) {
        // Filesystem writes may overlap another operator's on/off command.
        // Recheck the revision immediately before the synchronous mutation.
        refusal = reconciliationRefusal(expected);
        if (refusal) writeReconciliationAudit(stateFile, value, refusal, state(), ".not-applied");
      }
      if (!refusal) {
        uncertainRequests = 0; uncertainWrites = 0;
        uncertaintyDiagnostics = []; uncertaintyDiagnosticsOverflow = 0;
      }
      lastReconciliation = { id: value.id, status: refusal ? "rejected" : "accepted", code: refusal, at: new Date().toISOString() };
      removeReceiptIfUnchanged(stateFile, receipt.stat);
    } catch (error) {
      reconciliationReceiptError = error.code === "EEXIST" ? "RECEIPT_ALREADY_USED" : "RECEIPT_NOT_APPLIED";
    }
  };
  const headers = { "Cache-Control": "no-store, max-age=0", "Retry-After": String(retryAfterSeconds), "X-Personnel-Maintenance": "1" };
  const json = (res, body, status = 200, extra = {}) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra }); res.end(JSON.stringify(body)); };
  const unavailable = (req, res) => {
    if (res.headersSent) { res.destroy(); return; }
    const path = requestPath(req.url) ?? "/";
    if (path.startsWith("/api/")) return json(res, { code: "MAINTENANCE", error: "Сейчас ведутся технические работы. Доступ к сайту скоро возобновится.", maintenance: true, phase: state().phase }, 503, headers);
    res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", ...headers });
    res.end(req.method === "HEAD" ? undefined : page);
  };
  const server = createServer((req, res) => {
    const pathname = requestPath(req.url);
    if (pathname === null) return json(res, { error: "Некорректный адрес запроса." }, 400);
    if (pathname === "/__maintenance/control" || pathname.startsWith("/__maintenance/control/")) return json(res, { error: "Not found" }, 404);
    // A lazy import already started by an open tab must still receive its code.
    if (archiveRoot && serveMaintenanceAsset(req, res, { archiveRoot })) return;
    const snapshot = state();
    if (pathname === "/api/maintenance/status" && ["GET", "HEAD"].includes(req.method)) return json(res, { maintenance: snapshot.maintenance, phase: snapshot.phase, retryAfterSeconds });
    const health = pathname === "/api/health" && ["GET", "HEAD"].includes(req.method);
    if (closing || snapshot.maintenance && !health || phase !== "ready") return unavailable(req, res);
    const unsafe = UNSAFE.has(req.method);
    // Application reads (including session renewal) never accept request bodies.
    // Reject partial safe-method uploads before any backend work can begin.
    if (!unsafe && (Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined)) {
      req.resume(); return json(res, { code: "UNEXPECTED_REQUEST_BODY", error: "Этот метод запроса не поддерживает тело." }, 400, { Connection: "close" });
    }
    if (unsafe && activeWrites >= maxConcurrentWrites) { req.resume(); return json(res, { code: "REQUEST_CAPACITY", error: "Сервер обрабатывает другие сохранения. Повторите попытку через несколько секунд." }, 429, { "Retry-After": String(retryAfterSeconds), Connection: "close" }); }
    activeRequests++;
    if (!health) requestSequence++;
    if (unsafe) activeWrites++;
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    let heldBytes = 0;
    let heldCapacity = 0;
    let bodyTimer;
    let finished = false;
    const finish = (reason = null) => {
      if (finished) return;
      finished = true;
      clearTimeout(bodyTimer);
      bufferedBytes -= heldBytes; heldBytes = 0;
      reservedBodyBytes -= heldCapacity; heldCapacity = 0;
      activeRequests--;
      if (reason && !health) {
        uncertainRequests++; uncertaintySequence++;
        if (uncertaintyDiagnostics.length === MAX_UNCERTAINTY_DIAGNOSTICS) { uncertaintyDiagnostics.shift(); uncertaintyDiagnosticsOverflow++; }
        uncertaintyDiagnostics.push({ id: requestId, method: /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(req.method) ? req.method : "OTHER", pathname: SAFE_DIAGNOSTIC_PATHS.has(pathname) ? pathname : pathname.startsWith("/api/") ? "/api/[redacted]" : "/[redacted]", startedAt, observedAt: new Date().toISOString(), reason, unsafe });
      }
      if (unsafe) { activeWrites--; if (reason) uncertainWrites++; }
    };
    const forward = body => {
      const proxy = httpRequest(target, { method: req.method, path: req.url, headers: copyHeaders(req.headers) }, response => {
        response.on("end", () => finish());
        response.on("aborted", () => { finish("upstream-response-aborted"); if (!res.destroyed) res.destroy(); });
        response.on("error", () => { finish("upstream-response-error"); if (!res.destroyed) res.destroy(); });
        // A complete upload may already be saving after its browser closes.
        // Consume upstream to completion; never retry an uncertain operation.
        if (res.destroyed) { response.resume(); return; }
        res.once("close", () => { response.unpipe(res); response.resume(); });
        res.writeHead(response.statusCode ?? 502, copyHeaders(response.headers));
        response.pipe(res);
      });
      proxy.on("error", () => { finish("upstream-request-error"); if (phase === "ready") phase = "unavailable"; if (!res.destroyed) unavailable(req, res); });
      if (unsafe) { for (const segment of body) proxy.write(segment); proxy.end(); }
      else {
        const abortIncompleteRequest = () => { if (!req.complete) proxy.destroy(); };
        req.on("aborted", abortIncompleteRequest); req.on("error", abortIncompleteRequest);
        req.pipe(proxy);
      }
    };
    if (!unsafe) { forward(); return; }
    let segments = [];
    const rejectBody = (status, code, error) => {
      if (finished) return;
      segments = []; finish(); req.resume();
      if (!res.destroyed) json(res, { code, error }, status, { Connection: "close" });
    };
    const declared = req.headers["content-length"];
    if (declared && Number(declared) > maxBodyBytes) return rejectBody(413, "REQUEST_TOO_LARGE", "Запрос слишком большой. Сохраните данные по частям.");
    bodyTimer = setTimeout(() => rejectBody(408, "REQUEST_BODY_TIMEOUT", "Не удалось получить запрос полностью. Повторите сохранение."), bodyTimeoutMs);
    bodyTimer.unref();
    req.on("data", chunk => {
      if (finished) return;
      if (heldBytes + chunk.length > maxBodyBytes) return rejectBody(413, "REQUEST_TOO_LARGE", "Запрос слишком большой. Сохраните данные по частям.");
      for (let offset = 0; offset < chunk.length;) {
        let segment = segments.at(-1);
        if (!segment || segment.used === segment.bytes.length) {
          const capacity = Math.min(BODY_SEGMENT_BYTES, maxBodyBytes - heldCapacity, maxBufferedBytes - reservedBodyBytes);
          if (capacity <= 0) return rejectBody(429, "REQUEST_CAPACITY", "Сервер обрабатывает другие сохранения. Повторите попытку через несколько секунд.");
          segment = { bytes: Buffer.alloc(capacity), used: 0 }; segments.push(segment);
          heldCapacity += capacity; reservedBodyBytes += capacity;
        }
        const length = Math.min(chunk.length - offset, segment.bytes.length - segment.used);
        chunk.copy(segment.bytes, segment.used, offset, offset + length);
        segment.used += length; offset += length; heldBytes += length; bufferedBytes += length;
      }
    });
    const abandonBody = () => { if (!finished && !req.complete) { segments = []; finish(); } };
    req.on("aborted", abandonBody); req.on("error", abandonBody);
    req.on("end", () => {
      if (finished) return;
      if (!req.complete) return rejectBody(400, "INCOMPLETE_REQUEST", "Запрос не получен полностью. Повторите сохранение.");
      clearTimeout(bodyTimer);
      // No backend connection exists until the complete byte sequence arrives.
      // Fixed-size segments keep one-byte chunk streams linear in time and
      // memory. Forward slices directly, without a second full-body allocation.
      const body = segments.map(segment => segment.bytes.subarray(0, segment.used)); segments = [];
      forward(body);
    });
  });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  const control = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/status") return json(res, { error: "Not found" }, 404);
    processReconciliationReceipt();
    json(res, state());
  });
  const listen = (listener, port, host) => new Promise((resolveListen, reject) => { listener.once("error", reject); listener.listen(port, host, () => { listener.off("error", reject); resolveListen(listener.address()); }); });
  return {
    server, control, snapshot: state,
    setPhase(next) { if (!PHASES.has(next)) throw new Error("Unknown gateway phase"); phase = next; },
    async listen({ port, host = "0.0.0.0", controlPort }) {
      const address = await listen(server, port, host);
      try { const controlAddress = await listen(control, controlPort, "127.0.0.1"); return { address, controlAddress }; }
      catch (error) { await new Promise(resolveClose => server.close(resolveClose)); throw error; }
    },
    async waitForDrain({ timeoutMs = 120000 } = {}) {
      const started = Date.now();
      while (activeRequests) {
        if (timeoutMs > 0 && Date.now() - started >= timeoutMs) throw new Error(`Запросы не завершились: ${activeRequests}. Режим технических работ остаётся включённым.`);
        await new Promise(resolveWait => setTimeout(resolveWait, 25));
      }
      if (uncertainRequests) throw new Error(`Нельзя подтвердить завершение ${uncertainRequests} запросов после обрыва соединения с приложением.`);
    },
    async close() {
      if (closeTask) return closeTask;
      closing = true;
      server.closeIdleConnections(); control.closeIdleConnections();
      closeTask = Promise.all([server, control].map(listener => new Promise(resolveClose => listener.close(resolveClose))));
      return closeTask;
    },
    destroyConnections() { for (const socket of sockets) socket.destroy(); },
  };
}
