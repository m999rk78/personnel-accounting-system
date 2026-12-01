import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { defaultMaintenanceStateFile, maintenanceReconciliationExpectation, removeMaintenanceReconciliationReceipt, writeMaintenanceReconciliationReceipt, writeMaintenanceState } from "./maintenance-gateway.mjs";

export async function controlMaintenance(action, { stateFile = process.env.MAINTENANCE_STATE_FILE ?? defaultMaintenanceStateFile(), publicPort = Number(process.env.PORT ?? 8080), controlPort = Number(process.env.MAINTENANCE_CONTROL_PORT ?? Number(process.env.PORT ?? 8080) + 2), timeoutMs = Number(process.env.MAINTENANCE_DRAIN_TIMEOUT_MS ?? 120000), expected, reason } = {}) {
  if (!["on", "off", "status", "reconcile"].includes(action)) throw new Error("Используйте maintenance-control.mjs on | off | status | reconcile --expect-file <снимок.json> --reason <проверенная причина>.");
  if (!Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535 || !Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error("Некорректный порт или таймаут управления.");
  if (action === "reconcile") {
    const expectation = maintenanceReconciliationExpectation(expected);
    const response = await fetch(`http://127.0.0.1:${controlPort}/status`, { signal: AbortSignal.timeout(Math.min(2000, timeoutMs)), cache: "no-store" });
    if (!response.ok) throw new Error("Управляющий сервер недоступен.");
    const before = await response.json();
    if (!before.maintenance || before.stateError || !before.backendReady || before.forcedMaintenance || before.inFlightRequests || before.inFlightWrites) throw new Error("Подтверждение возможно только в режиме обслуживания, при готовом приложении и отсутствии выполняющихся запросов.");
    if (!before.uncertainRequests || Object.keys(expectation).some(key => before[key] !== expectation[key])) throw new Error("Состояние изменилось. Повторно проверьте операции и сохраните новый снимок статуса.");
    const receipt = writeMaintenanceReconciliationReceipt(stateFile, expectation, reason);
    const started = Date.now();
    try {
      do {
        const check = await fetch(`http://127.0.0.1:${controlPort}/status`, { signal: AbortSignal.timeout(Math.min(2000, timeoutMs)), cache: "no-store" });
        if (!check.ok) throw new Error("Управляющий сервер недоступен.");
        const status = await check.json();
        if (status.lastReconciliation?.id === receipt.id) {
          if (status.lastReconciliation.status !== "accepted") throw new Error(`Подтверждение отклонено: ${status.lastReconciliation.code}. Повторно проверьте операции.`);
          if (status.instanceId !== expectation.instanceId || status.revision !== expectation.revision || !status.maintenance || status.uncertainRequests || status.uncertainWrites || status.inFlightRequests || status.inFlightWrites) throw new Error("После подтверждения состояние изменилось. Проверьте статус; доступ автоматически не открывается.");
          return status;
        }
        if (status.reconciliationReceiptError) throw new Error(`Подтверждение не применено: ${status.reconciliationReceiptError}. Режим обслуживания сохраняется.`);
        await new Promise(resolveWait => setTimeout(resolveWait, 100));
      } while (Date.now() - started < Math.min(timeoutMs, 120000));
      throw new Error("Не получено подтверждение восстановления. Проверьте статус и журнал подтверждений.");
    } finally { removeMaintenanceReconciliationReceipt(stateFile, receipt.id); }
  }
  // Never reopen a deployment whose new backend is not actually healthy.
  if (action === "off") {
    // Verify the acknowledgement channel before changing the shared switch.
    // A wrong control port must never briefly reopen production traffic.
    try {
      const response = await fetch(`http://127.0.0.1:${controlPort}/status`, { signal: AbortSignal.timeout(Math.min(2000, timeoutMs)), cache: "no-store" });
      const status = response.ok ? await response.json() : null;
      if (!status?.backendReady || status.stateError) throw new Error("Приложение ещё не готово.");
      if (status.forcedMaintenance) throw new Error("Режим принудительно включён через MAINTENANCE_MODE.");
      if (status.uncertainRequests) throw new Error("Есть запросы с неизвестным результатом.");
    } catch (error) {
      writeMaintenanceState(stateFile, true);
      throw new Error(`${error.message} Режим технических работ остаётся включённым.`);
    }
    try {
      const health = await fetch(`http://127.0.0.1:${publicPort}/api/health`, { signal: AbortSignal.timeout(5000), cache: "no-store" });
      await health.body?.cancel();
      if (!health.ok) throw new Error("Not ready");
    } catch {
      writeMaintenanceState(stateFile, true);
      throw new Error("Приложение ещё не готово. Режим технических работ остаётся включённым.");
    }
  }
  const desired = action === "status" ? null : writeMaintenanceState(stateFile, action === "on");
  const started = Date.now();
  let lastError;
  do {
    try {
      const response = await fetch(`http://127.0.0.1:${controlPort}/status`, { signal: AbortSignal.timeout(2000), cache: "no-store" });
      if (!response.ok) throw new Error("Управляющий сервер недоступен.");
      const status = await response.json();
      if (!desired) return status;
      if (status.revision === desired.revision) {
        if (action === "off" && status.forcedMaintenance) throw new Error("Режим принудительно включён через MAINTENANCE_MODE. Измените переменную и перезапустите приложение.");
        if (status.stateError) throw new Error("Файл состояния недоступен приложению.");
        if (status.uncertainRequests) throw new Error("Есть запросы с неизвестным результатом. Развёртывание остановлено; проверьте их завершение.");
        if (action === "off" || status.inFlightRequests === 0) return status;
      }
    } catch (error) {
      lastError = error;
      if (action === "off") { writeMaintenanceState(stateFile, true); throw error; }
      if (error.message.includes("MAINTENANCE_MODE") || error.message.includes("неизвестным результатом")) {
        if (action === "off") writeMaintenanceState(stateFile, true);
        throw error;
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  } while (Date.now() - started < timeoutMs);
  if (action === "off") writeMaintenanceState(stateFile, true);
  throw new Error(`Не удалось дождаться безопасной остановки записи. Не продолжайте деплой. ${lastError?.message ?? "Запросы ещё выполняются."}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const action = process.argv[2] ?? "status";
    const options = {};
    if (action === "reconcile") {
      const args = process.argv.slice(3);
      if (args.length !== 4 || args[0] !== "--expect-file" || args[2] !== "--reason") throw new Error("Для reconcile нужны --expect-file <проверенный снимок статуса.json> --reason <причина после проверки сохранений>. Это не проверка результата операций автоматически.");
      options.expected = JSON.parse(readFileSync(args[1], "utf8")); options.reason = args[3];
    } else if (process.argv.length > 3) throw new Error("Неизвестные параметры команды.");
    const status = await controlMaintenance(action, options);
    console.log(action === "status" ? JSON.stringify(status) : action === "reconcile" ? "Результаты операций подтверждены оператором и записаны в защищённый журнал. Режим обслуживания остаётся включённым." : action === "on" ? "Технические работы включены. Принятые сохранения завершены; можно начинать работы." : "Ручной режим технических работ выключен. Доступ откроется после готовности приложения.");
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
