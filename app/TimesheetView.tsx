"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConfirmationDialog } from "./useConfirmationDialog";
import { requestTimesheetMonthChange } from "./timesheetNavigation";
import { createIdlePageRefresh } from "./idlePageRefresh";
import { useWorkspaceAccess } from "./TableAccessContext";
import { useNativeRowMoves, useWorkspaceTableOrder } from "./TableRowMoves";
import { useTableViewport } from "./useTableViewport";
import { TimesheetSelectionStatus } from "./TimesheetSelectionStatus";
import { createPortal } from "react-dom";
import { openExcelExportPreview } from "./excelExportPreviewStore";
import { ExcelActionsMenu } from "./ExcelActionsMenu";
import { excelFileName } from "./excelFiles";
import { TimesheetFilterableHeading, TimesheetFiltersProvider } from "./TimesheetColumnFilter";
import { useTimesheetFilters, type TimesheetFilterColumn } from "./useTimesheetFilters";
import { TimesheetCellPopover } from "./TimesheetCellPopover";
import { TimesheetMonthPicker } from "./TimesheetMonthPicker";
import { type TimesheetClipboardChange, type TimesheetClipboardSaveContext } from "./useTimesheetClipboard";
import { useOrderedTimesheetClipboard as useTimesheetClipboard } from "./useOrderedTimesheetClipboard";
import { TableStatusToast } from "./useTableCopyToast";
import { useTimesheetBatchSave } from "./useTimesheetBatchSave";
import { TimesheetSaveStatus } from "./TimesheetSaveStatus";
import type { TimesheetSavedResult } from "./timesheetBatchSave";
import { orderRowsByIds } from "./tableRowOrder";
import { PERSONNEL_TIMESHEET_CODES, PERSONNEL_TIMESHEET_OPTIONS, isPersonnelTimesheetValue } from "./personnelTimesheetValues";
import "./timesheetEmptyRows.css";
import "./personnelTimesheetValues.css";
import { useNativeEmptyColumns } from "./useNativeEmptyColumns";
import { useTimesheetColumnResize } from "./useTimesheetColumnResize";
import { useNativeTimesheetColumnMenu } from "./useNativeTimesheetColumnMenu";
import { NativeTimesheetPageScroll } from "./NativeTimesheetPageScroll";
import { formatTimesheetHours } from "./timesheetFormatting";

type TimesheetEmployee = {
  id: number;
  fullName: string;
  employmentType: string;
  department: string;
  position: string;
  profileDate?: string | null;
  profileSource?: "report" | "profile" | "directory";
  roster?: {
    included: boolean;
    periods: { startDate: string; endDate: string }[];
    unknownDates: string[];
    reason: "assignment" | "history" | "excluded";
  };
  reportDates?: string[];
  reportTrackedByDate?: Record<string, boolean>;
};

type TimesheetEntry = {
  employeeId: number;
  workDate: string;
  hours: number;
  reportTracked?: boolean;
  masters: string;
  zones: string;
};

type TimesheetMark = {
  employeeId: number;
  workDate: string;
  hours: number | null;
  code: string | null;
  note: string;
  updatedBy: string;
  revision?: string;
};

type PersonnelTimesheetSavedCell = {
  employeeId: number;
  workDate: string;
  mark?: TimesheetMark;
  change: TimesheetClipboardChange;
  undoValue: string;
  undoNote: string;
  previousRevision?: string | null;
  refreshRoster?: boolean;
  removedMark?: boolean;
  irreversibleRemoval?: boolean;
  context?: TimesheetClipboardSaveContext;
  viewScope?: string;
};

type PersonnelMarkChange = { key: string; employeeId: number; value: string; allowRosterRemoval?: boolean };

type TimesheetPayload = {
  siteId: number;
  siteName: string;
  month: string;
  canEdit: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  employees: TimesheetEmployee[];
  entries: TimesheetEntry[];
  marks: TimesheetMark[];
  error?: string;
};

type EditorCell = { employeeId: number; workDate: string; anchor: HTMLElement };
type InlineEditorCell = { session: number; employeeId: number; workDate: string; rowIndex: number; columnIndex: number; value: string; error: string; selectAll: boolean };
type InlineEditorMove = { row: number; column: number };
const employeeFilterRowId = (employee: TimesheetEmployee) => String(employee.id);

const MONTH_FORMATTER = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" });
const WEEKDAY_FORMATTER = new Intl.DateTimeFormat("ru-RU", { weekday: "short", timeZone: "UTC" });
const DATE_FORMATTER = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const TIMESHEET_ROSTER_REASONS = {
  assignment: "Назначение на объект в выбранном месяце",
  history: "Отчёты или отметки за выбранный месяц",
  excluded: "Нет назначения, отчётов или отметок за выбранный месяц",
};
const TIMESHEET_DAY_STATES = [
  { value: "filled", label: "Есть значение" },
  { value: "empty", label: "Нет значения" },
  { value: "manual", label: "Ручная правка" },
  { value: "mismatch", label: "Расхождение" },
] as const;

function TimesheetMarkList({ value, canReset, canWrite, disabled, onChoose, onClose }: {
  value: string;
  canReset: boolean;
  canWrite: boolean;
  disabled: boolean;
  onChoose: (value: string) => void;
  onClose: () => void;
}) {
  const options = useMemo(() => [
    ...(canWrite ? PERSONNEL_TIMESHEET_OPTIONS : []),
    ...(canReset ? [{ value: "", label: "Вернуть значение из отчёта", reset: true }] : []),
  ], [canReset, canWrite]);
  const optionEnabled = (option: typeof options[number]) => canWrite || ("reset" in option && option.reset === true);
  const selectedIndex = options.findIndex((option) => optionEnabled(option) && option.value === value);
  const initialIndex = Math.max(0, selectedIndex >= 0 ? selectedIndex : options.findIndex(optionEnabled));
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  const optionButtons = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => optionButtons.current[activeIndex]?.focus());
    return () => cancelAnimationFrame(frame);
  }, [activeIndex]);

  function moveActive(offset: number) {
    setActiveIndex((current) => {
      let next = current;
      for (let index = 0; index < options.length; index += 1) {
        next = (next + offset + options.length) % options.length;
        if (optionEnabled(options[next])) return next;
      }
      return current;
    });
  }

  return <div className="custom-select-options timesheet-mark-options personnel-timesheet-mark-options" role="listbox" aria-label="Значение табеля">
    {options.map((option, index) => {
      const selected = Boolean(option.value) && option.value === value;
      return <button
        ref={(element) => { optionButtons.current[index] = element; }}
        key={option.value || "reset"}
        type="button"
        role="option"
        aria-selected={selected}
        className={["custom-select-option", selected ? "selected" : "", activeIndex === index ? "active" : "", "reset" in option && option.reset ? "timesheet-mark-reset-option" : ""].filter(Boolean).join(" ")}
        disabled={disabled || (!canWrite && !("reset" in option && option.reset))}
        tabIndex={activeIndex === index ? 0 : -1}
        onMouseEnter={() => { if (optionEnabled(option)) setActiveIndex(index); }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            moveActive(event.key === "ArrowDown" ? 1 : -1);
          } else if (event.key === "Home" || event.key === "End") {
            event.preventDefault();
            const enabledIndex = event.key === "Home" ? options.findIndex(optionEnabled) : options.findLastIndex(optionEnabled);
            if (enabledIndex >= 0) setActiveIndex(enabledIndex);
          } else if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
        onClick={() => onChoose(option.value)}
      >
        <span>{option.label}</span>
        {selected && <svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>}
      </button>;
    })}
  </div>;
}

function monthDate(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year, monthNumber - 1, 1));
}

function shiftMonth(month: string, amount: number) {
  const value = monthDate(month);
  value.setUTCMonth(value.getUTCMonth() + amount);
  return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, "0")}`;
}

function daysInMonth(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
}

function dateForDay(month: string, day: number) {
  return `${month}-${String(day).padStart(2, "0")}`;
}

function monthLabel(month: string) {
  const value = MONTH_FORMATTER.format(monthDate(month));
  return value.charAt(0).toLocaleUpperCase("ru-RU") + value.slice(1);
}

function dateLabel(value: string) {
  return DATE_FORMATTER.format(new Date(`${value}T00:00:00Z`));
}

function employeeTimesheetTitle(employee: TimesheetEmployee) {
  const periods = employee.roster?.periods.map(({ startDate, endDate }) => {
    const lastDay = new Date(`${endDate}T00:00:00Z`);
    lastDay.setUTCDate(lastDay.getUTCDate() - 1);
    const inclusiveEnd = lastDay.toISOString().slice(0, 10);
    return startDate === inclusiveEnd ? dateLabel(startDate) : `С ${dateLabel(startDate)} по ${dateLabel(inclusiveEnd)}`;
  }) ?? [];
  const reason = employee.roster && TIMESHEET_ROSTER_REASONS[employee.roster.reason];
  const profile = employee.profileDate ? `Данные сотрудника из отчёта за ${dateLabel(employee.profileDate)}`
    : employee.profileSource === "profile" ? "Данные из истории карточки сотрудника"
    : employee.profileSource === "directory" ? "Текущие данные из справочника сотрудников" : "";
  return [employee.fullName, employee.position, profile, reason, ...periods].filter(Boolean).join("\n");
}

function cellKey(employeeId: number, workDate: string) {
  return `${employeeId}:${workDate}`;
}

function planRosterMarkRemovals(payload: TimesheetPayload, changes: readonly PersonnelMarkChange[]) {
  const changesByKey = new Map(changes.map(change => [change.key, change]));
  const deletionsByEmployee = new Map<number, string[]>();
  const retainedEmployees = new Set(payload.entries.map(entry => entry.employeeId));
  const marksByKey = new Set<string>();
  for (const mark of payload.marks) {
    const key = cellKey(mark.employeeId, mark.workDate);
    marksByKey.add(key);
    if (payload.canDelete && changesByKey.get(key)?.value === "") {
      const deletions = deletionsByEmployee.get(mark.employeeId) ?? [];
      deletions.push(key);
      deletionsByEmployee.set(mark.employeeId, deletions);
    } else retainedEmployees.add(mark.employeeId);
  }
  const replacements = new Set(changes.filter(change => payload.canCreate && change.value && !marksByKey.has(change.key)
    && isPersonnelTimesheetValue(change.value)).map(change => change.employeeId));
  const keys = new Set<string>();
  let employeeCount = 0;
  let mixedReplacement = false;
  for (const employee of payload.employees) {
    const deletions = deletionsByEmployee.get(employee.id);
    if (!deletions || employee.roster?.reason !== "history" || employee.reportDates?.length || retainedEmployees.has(employee.id)) continue;
    if (replacements.has(employee.id)) mixedReplacement = true;
    else {
      employeeCount++;
      for (const key of deletions) keys.add(key);
    }
  }
  return { keys, employeeCount, mixedReplacement };
}

function effectiveHours(entry: TimesheetEntry | undefined, mark: TimesheetMark | undefined) {
  if (mark?.code) return 0;
  if (mark?.hours !== null && mark?.hours !== undefined) return Number(mark.hours);
  return Number(entry?.hours ?? 0);
}

function markValue(mark: TimesheetMark | undefined, entry: TimesheetEntry | undefined) {
  if (mark?.code) return mark.code;
  if (mark?.hours !== null && mark?.hours !== undefined) return String(mark.hours);
  return entry?.hours ? String(entry.hours) : "";
}

function isReportTracked(employee: TimesheetEmployee, entry?: TimesheetEntry, workDate = entry?.workDate) {
  if (entry?.reportTracked === true) return true;
  const reportTracked = workDate ? employee.reportTrackedByDate?.[workDate] : undefined;
  return reportTracked ?? employee.employmentType.trim().toLocaleUpperCase("ru-RU") === "ОПР";
}

function isMismatch(employee: TimesheetEmployee, entry: TimesheetEntry | undefined, mark: TimesheetMark | undefined) {
  return isReportTracked(employee, entry, entry?.workDate ?? mark?.workDate) && Boolean(mark) && effectiveHours(entry, mark) !== Number(entry?.hours ?? 0);
}

function isExpectedManualMark(employee: TimesheetEmployee, entry: TimesheetEntry | undefined, mark: TimesheetMark | undefined) {
  return !mark?.code && mark?.hours !== null && mark?.hours !== undefined
    && (!isReportTracked(employee, entry, entry?.workDate ?? mark.workDate) || Boolean(entry) && Number(mark.hours) === Number(entry?.hours));
}

function matchesDayFilter(filters: string[], employee: TimesheetEmployee, entry: TimesheetEntry | undefined, mark: TimesheetMark | undefined) {
  if (filters.length === 0) return true;
  const value = markValue(mark, entry);
  return filters.some((filter) => {
    if (filter === "filled") return Boolean(value);
    if (filter === "empty") return !value;
    if (filter === "manual") return Boolean(mark);
    if (filter === "mismatch") return isMismatch(employee, entry, mark);
    return filter.startsWith("value:") && value === filter.slice(6);
  });
}

function cellDetails(employee: TimesheetEmployee, entry: TimesheetEntry | undefined, mark: TimesheetMark | undefined) {
  const details: string[] = [];
  if (entry) details.push(`Отчёт рабочих: ${entry.hours} ч.`);
  if (entry?.masters) details.push(`Мастер: ${entry.masters}`);
  if (entry?.zones) details.push(`Зона: ${entry.zones}`);
  if (mark) details.push(`Табель: ${mark.code ?? `${mark.hours} ч.`}`);
  if (mark?.note) details.push(`Комментарий: ${mark.note}`);
  if (mark?.updatedBy) details.push(`Изменил: ${mark.updatedBy}`);
  if (isMismatch(employee, entry, mark)) details.push("Есть расхождение с отчётом рабочих");
  return details.join("\n");
}

export function TimesheetView({ siteId, initialMonth, today, focusedEmployeeId, onClearEmployeeFocus, onMonthChange, onDirtyChange, onBusyChange }: { siteId: number; initialMonth: string; today: string; focusedEmployeeId?: number | null; onClearEmployeeFocus?: () => void; onMonthChange?: (month: string) => void; onDirtyChange?: (dirty: boolean) => void; onBusyChange?: (busy: boolean) => void }) {
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const [month, setMonth] = useState(initialMonth);
  const access = useWorkspaceAccess();
  const [loadedPayload, setPayload] = useState<TimesheetPayload | null>(null);
  const payload = useMemo(() => loadedPayload && access ? { ...loadedPayload, canCreate: access.create, canUpdate: access.update, canDelete: access.delete, canEdit: access.select } : loadedPayload, [loadedPayload, access]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [rosterRemovalCount, setRosterRemovalCount] = useState(0);
  const rosterDeletionCandidates = useRef(new Set<number>());
  const pendingMarkRemoval = useRef(false);
  const retryMarkChanges = useRef(new Map<string, PersonnelMarkChange>());
  const rowOrder = useWorkspaceTableOrder();
  const rowOrderScopeKey = `${siteId}:${month}`;
  const [headerActionsTarget, setHeaderActionsTarget] = useState<HTMLElement | null>(null);
  const [codesOpen, setCodesOpen] = useState(false);
  const [editor, setEditor] = useState<EditorCell | null>(null);
  const [inlineEditor, setInlineEditor] = useState<InlineEditorCell | null>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const inlineSession = useRef(0);
  const inlineSaveInFlight = useRef<{ session: number; promise: Promise<boolean> } | null>(null);
  const inlineCancelPending = useRef(false);
  const inlineGridFocusPending = useRef(false);
  const [savingMark, setSavingMark] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [refreshLoading, setRefreshLoading] = useState(false);
  const [rosterRefreshPending, setRosterRefreshPending] = useState(false);
  const [markConflict, setMarkConflict] = useState("");
  const refreshControl = useRef<ReturnType<typeof createIdlePageRefresh> | null>(null);
  const refreshBusy = useRef(true);
  const markWrites = useRef(0);
  const markRevision = useRef(0);
  const activeScope = useRef(`${siteId}:${month}`);
  const activeScopeVersion = useRef(0);
  const batchSave = useTimesheetBatchSave<PersonnelTimesheetSavedCell>({
    scopeKey: `${siteId}:${month}`,
    onStart: () => { markWrites.current += 1; markRevision.current += 1; },
    onFinish: () => { markWrites.current -= 1; refreshControl.current?.flush(); },
    onSaved: applySavedTimesheetCells,
  });
  const savingBulkMarks = batchSave.busy;
  const navigationDirty = Boolean(editor || inlineEditor || batchSave.hasFailures);
  const navigationBusy = savingMark || savingBulkMarks || Boolean(rowOrder?.busy || confirmationDialog);
  const exportBlocked = loading || navigationBusy || navigationDirty || refreshLoading || rosterRefreshPending || Boolean(refreshError || error || markConflict)
    || Boolean(rowOrder && !rowOrder.ready);
  useLayoutEffect(() => { onDirtyChange?.(navigationDirty); return () => onDirtyChange?.(false); }, [navigationDirty, onDirtyChange]);
  useLayoutEffect(() => { onBusyChange?.(navigationBusy); return () => onBusyChange?.(false); }, [navigationBusy, onBusyChange]);
  const [editorError, setEditorError] = useState("");
  const inlineEditorEmployeeId = inlineEditor?.employeeId;
  const inlineEditorWorkDate = inlineEditor?.workDate;
  const inlineEditorSelectAll = inlineEditor?.selectAll ?? false;
  const currentMonth = today.slice(0, 7);

  async function changeMonth(nextMonth: string) {
    await requestTimesheetMonthChange({ currentMonth: month, nextMonth, busy: navigationBusy, hasPendingEditor: navigationDirty,
      confirmDiscard: () => confirm({ title: "Сменить месяц без сохранения?", description: "В табеле есть несохранённые изменения. При смене месяца они будут отменены, включая ячейки с ошибкой сохранения.", confirmLabel: "Сменить без сохранения" }),
      commit: next => { setMonth(next); onMonthChange?.(next); },
    });
  }

  async function reloadConflictedTimesheet() {
    if (navigationBusy) return;
    if (navigationDirty && !await confirm({ title: "Обновить данные табеля?", description: "Несохранённые изменения будут сброшены. Табель загрузит сохранённые на сервере отметки.", confirmLabel: "Обновить данные" })) return;
    for (const { key } of batchSave.getSnapshot().status?.failures ?? []) batchSave.clearCell(key);
    setReloadKey(value => value + 1);
  }

  useEffect(() => {
    const task = window.setTimeout(() => setHeaderActionsTarget(document.getElementById("personnel-timesheet-actions")), 0);
    return () => window.clearTimeout(task);
  }, []);

  useLayoutEffect(() => {
    const scope = `${siteId}:${month}`;
    if (activeScope.current !== scope) { activeScopeVersion.current += 1; inlineSession.current++; }
    activeScope.current = scope;
    refreshBusy.current = Boolean(editor || inlineEditor || savingMark || savingBulkMarks || loading);
    refreshControl.current?.flush();
  }, [editor, inlineEditor, savingMark, savingBulkMarks, loading, month, siteId]);

  useEffect(() => {
    const controller = new AbortController();
    const task = window.setTimeout(() => {
      setLoading(true);
      setError("");
      setRefreshError("");
      setRefreshLoading(false);
      setRosterRefreshPending(false);
      setMarkConflict("");
      setRosterRemovalCount(0);
      rosterDeletionCandidates.current.clear();
      retryMarkChanges.current.clear();
      setEditor(null);
      setInlineEditor(null);
      fetch(`/api/timesheet?siteId=${siteId}&month=${month}`, { cache: "no-store", signal: controller.signal })
        .then(async (response) => {
          if (response.status === 401) {
            window.location.replace("/login");
            return null;
          }
          const result = await response.json() as TimesheetPayload;
          if (!response.ok) throw new Error(result.error ?? "Не удалось сформировать табель.");
          return result;
        })
        .then((result) => { if (result && !controller.signal.aborted) setPayload(result); })
        .catch((loadError: unknown) => {
          if (loadError instanceof DOMException && loadError.name === "AbortError") return;
          setError(loadError instanceof Error ? loadError.message : "Не удалось сформировать табель.");
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 0);
    return () => {
      window.clearTimeout(task);
      controller.abort();
    };
  }, [month, reloadKey, siteId]);

  useEffect(() => {
    if (!rosterRemovalCount) return;
    const timer = window.setTimeout(() => setRosterRemovalCount(0), 8000);
    return () => window.clearTimeout(timer);
  }, [rosterRemovalCount]);

  useEffect(() => {
    const controller = new AbortController();
    const isBusy = () => refreshBusy.current || markWrites.current > 0;
    const control = createIdlePageRefresh({ pageWindow: window, pageDocument: document, isBusy, refresh: async () => {
      const revision = markRevision.current;
      setRefreshLoading(true);
      try {
        const response = await fetch(`/api/timesheet?siteId=${siteId}&month=${month}`, { cache: "no-store", signal: controller.signal });
        if (controller.signal.aborted) return;
        if (response.status === 401) { window.location.replace("/login"); return; }
        const result = await response.json() as TimesheetPayload;
        if (controller.signal.aborted) return;
        if (response.status === 403 || response.status === 404) {
          setPayload(null);
          setError(result.error ?? "Нет доступа к табелю этого проекта.");
          return;
        }
        if (!response.ok) throw new Error(result.error ?? "Не удалось обновить табель.");
        // Do not replace an edit that began while the GET was in flight or an
        // acknowledged local write with a response from before that write.
        if (isBusy() || markRevision.current !== revision) { control.request(); return; }
        if (rosterDeletionCandidates.current.size) {
          const employeeIds = new Set(result.employees.map(employee => employee.id));
          const removed = Array.from(rosterDeletionCandidates.current).filter(id => !employeeIds.has(id)).length;
          rosterDeletionCandidates.current.clear();
          if (removed) setRosterRemovalCount(removed);
        }
        setPayload(result);
        setRosterRefreshPending(false);
        setError("");
        setRefreshError("");
      } catch (failure) {
        if (!controller.signal.aborted) setRefreshError(failure instanceof Error ? failure.message : "Не удалось обновить табель.");
      } finally {
        if (!controller.signal.aborted) setRefreshLoading(false);
      }
    } });
    refreshControl.current = control;
    return () => { controller.abort(); control.dispose(); if (refreshControl.current === control) refreshControl.current = null; };
  }, [month, reloadKey, siteId]);

  useEffect(() => {
    if (!editor) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !savingMark) setEditor(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [editor, savingMark]);

  useEffect(() => {
    if (inlineEditorEmployeeId === undefined || !inlineEditorWorkDate) return;
    const frame = requestAnimationFrame(() => {
      inlineInputRef.current?.focus({ preventScroll: true });
      if (inlineEditorSelectAll) inlineInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [inlineEditorEmployeeId, inlineEditorSelectAll, inlineEditorWorkDate]);

  const days = useMemo(() => Array.from({ length: daysInMonth(month) }, (_, index) => index + 1), [month]);
  const entriesByCell = useMemo(() => new Map((payload?.entries ?? []).map((entry) => [cellKey(entry.employeeId, entry.workDate), entry])), [payload?.entries]);
  const marksByCell = useMemo(() => new Map((payload?.marks ?? []).map((mark) => [cellKey(mark.employeeId, mark.workDate), mark])), [payload?.marks]);
  const employeeById = useMemo(() => new Map((payload?.employees ?? []).map((employee) => [employee.id, employee])), [payload?.employees]);
  const rowMetricsByEmployee = useMemo(() => new Map((payload?.employees ?? []).map((employee) => {
    let timesheet = 0;
    let reports = 0;
    let difference = 0;
    for (const day of days) {
      const workDate = dateForDay(month, day);
      const entry = entriesByCell.get(cellKey(employee.id, workDate));
      const mark = marksByCell.get(cellKey(employee.id, workDate));
      const effective = effectiveHours(entry, mark);
      const reported = Number(entry?.hours ?? 0);
      timesheet += effective;
      reports += reported;
      if (isReportTracked(employee, entry, workDate)) difference += effective - reported;
    }
    return [employee.id, { timesheet, reports, difference }] as const;
  })), [days, entriesByCell, marksByCell, month, payload?.employees]);
  const filterColumns = useMemo<TimesheetFilterColumn<TimesheetEmployee>[]>(() => [
    { colId: "employmentType", headerName: "Тип", getValue: employee => employee.employmentType },
    { colId: "department", headerName: "Отдел", getValue: employee => employee.department },
    { colId: "fullName", headerName: "Сотрудник", getValue: employee => employee.fullName,
      getFilterValue: employeeFilterRowId,
      formatFilterValue: value => {
        const employee = payload?.employees.find(employee => String(employee.id) === String(value));
        if (!employee) return `№${value}`;
        return payload!.employees.some(other => other.id !== employee.id && other.fullName === employee.fullName) ? `${employee.fullName} (№${employee.id})` : employee.fullName;
      },
    },
    { colId: "position", headerName: "Должность", getValue: employee => employee.position },
    ...days.map((day): TimesheetFilterColumn<TimesheetEmployee> => {
      const workDate = dateForDay(month, day);
      return {
        colId: workDate,
        headerName: dateLabel(workDate),
        kind: "number",
        getValue: employee => {
          const key = cellKey(employee.id, workDate);
          const mark = marksByCell.get(key);
          if (mark?.code) return mark.code;
          if (mark?.hours !== null && mark?.hours !== undefined) return Number(mark.hours);
          const hours = entriesByCell.get(key)?.hours;
          return hours ? Number(hours) : null;
        },
        presets: TIMESHEET_DAY_STATES.map(preset => ({
          ...preset,
          matches: employee => {
            const key = cellKey(employee.id, workDate);
            return matchesDayFilter([preset.value], employee, entriesByCell.get(key), marksByCell.get(key));
          },
        })),
      };
    }),
    { colId: "timesheet", headerName: "Табель", kind: "number", getValue: employee => rowMetricsByEmployee.get(employee.id)?.timesheet ?? 0 },
    { colId: "reports", headerName: "Отчёты", kind: "number", getValue: employee => rowMetricsByEmployee.get(employee.id)?.reports ?? 0 },
    { colId: "difference", headerName: "Разница", kind: "number", getValue: employee => rowMetricsByEmployee.get(employee.id)?.difference ?? 0 },
  ], [days, entriesByCell, marksByCell, month, rowMetricsByEmployee, payload]);
  const filterRows = useMemo(() => {
    const employees = payload?.employees ?? [];
    if (!rowOrder) return employees;
    if (!rowOrder.hasSavedOrder && rowOrder.hasImportOrder) return orderRowsByIds(employees, rowOrder.importIds, employee => employee.id);
    return rowOrder.order(employees, employee => employee.id);
  }, [payload?.employees, rowOrder]);
  const filters = useTimesheetFilters({ rows: filterRows, columns: filterColumns, getRowId: employeeFilterRowId, resetKey: `${siteId}:${month}`, presentation: "checklist", includeConditions: false,
    navigationFilter: focusedEmployeeId ? { columnId: "fullName", value: String(focusedEmployeeId), ready: Boolean(payload) && !loading, onCleared: onClearEmployeeFocus } : undefined,
  });
  // A day filter selects employees, not date columns: keep the month's layout
  // and clipboard coordinates stable, just like filtering an Excel column.
  const visibleDays = days;
  const visibleDaysKey = visibleDays.join("|");
  const visibleEmployees = filters.rows;

  const {
    rows: reconciliationRows,
    timesheet: reconciliationTimesheet,
    reports: reconciliationReports,
    difference: reconciliationDifference,
  } = useMemo(() => {
    const rows = new Map<number, { timesheet: number; reports: number; difference: number }>();
    for (const employee of visibleEmployees) {
      rows.set(employee.id, rowMetricsByEmployee.get(employee.id) ?? { timesheet: 0, reports: 0, difference: 0 });
    }
    const timesheet = Array.from(rows.values()).reduce((sum, row) => sum + row.timesheet, 0);
    const reports = Array.from(rows.values()).reduce((sum, row) => sum + row.reports, 0);
    return {
      rows,
      timesheet,
      reports,
      difference: Array.from(rows.values()).reduce((sum, row) => sum + row.difference, 0),
    };
  }, [rowMetricsByEmployee, visibleEmployees]);

  const dayTotals = useMemo(() => new Map(days.map((day) => {
    const workDate = dateForDay(month, day);
    let timesheet = 0;
    let reports = 0;
    let difference = 0;
    for (const employee of visibleEmployees) {
      const entry = entriesByCell.get(cellKey(employee.id, workDate));
      const mark = marksByCell.get(cellKey(employee.id, workDate));
      const effective = effectiveHours(entry, mark);
      const reported = Number(entry?.hours ?? 0);
      timesheet += effective;
      reports += reported;
      if (isReportTracked(employee, entry, workDate)) difference += effective - reported;
    }
    return [workDate, { timesheet, reports, difference }];
  })), [days, entriesByCell, marksByCell, month, visibleEmployees]);

  const employeesWithReports = useMemo(() => {
    const reportHoursIds = new Set(payload?.entries.map(entry => entry.employeeId));
    return visibleEmployees.filter(employee => employee.reportDates?.length || reportHoursIds.has(employee.id)).length;
  }, [payload?.entries, visibleEmployees]);
  const editingEmployee = editor ? employeeById.get(editor.employeeId) : undefined;
  const editingMark = editor ? marksByCell.get(cellKey(editor.employeeId, editor.workDate)) : undefined;
  const displayedRowIds = useMemo(() => visibleEmployees.map(employee => employee.id), [visibleEmployees]);
  const manualRowOrder = useMemo(() => rowOrder ? { ...rowOrder, move: (operation: Parameters<NonNullable<typeof rowOrder>["move"]>[0]) =>
    rowOrder.move(rowOrder.hasSavedOrder ? operation : { ...operation, displayedIds: displayedRowIds, displayedIdsOnlyIfUnsaved: true })
  } : null, [rowOrder, displayedRowIds]);
  const rowMoves = useNativeRowMoves(manualRowOrder, filters.isActive, Boolean(editor || inlineEditor || savingMark || savingBulkMarks || loading), { key: rowOrderScopeKey, ids: displayedRowIds });
  const rowOrderKey = useMemo(() => `${siteId}:${month}:${visibleEmployees.map((employee) => employee.id).join("|")}:days=${visibleDaysKey}`, [siteId, month, visibleEmployees, visibleDaysKey]);
  const clipboardViewScope = useRef(rowOrderKey);
  const pinnedEmployeeId = inlineEditor?.employeeId ?? editor?.employeeId;
  const viewport = useTableViewport(visibleEmployees.length, rowOrderKey, !loading && !error,
    pinnedEmployeeId === undefined ? undefined : visibleEmployees.findIndex((employee) => employee.id === pinnedEmployeeId));
  const columnResize = useTimesheetColumnResize(viewport.shellRef, { kind: "workers", dayCount: days.length, dayNumbers: visibleDays, enabled: !loading && !error });
  const clipboardColumnIndexes = columnResize.columnIds.map(id => ({ number: -5, employmentType: -4, department: -3, fullName: -2, position: -1, timesheet: visibleDays.length, reports: visibleDays.length + 1, difference: visibleDays.length + 2 }[id] ?? visibleDays.indexOf(Number(id.slice(4)))));
  const clipboardLayoutScope = `${rowOrderKey}:columns=${clipboardColumnIndexes.join("|")}`;
  useLayoutEffect(() => { clipboardViewScope.current = clipboardLayoutScope; }, [clipboardLayoutScope]);
  const {
    shellRef: clipboardShellRef,
    status: clipboardStatus,
    selectionSummary: clipboardSelectionSummary,
    cellClass: clipboardCellClass,
    headerClass: clipboardHeaderClass,
    cellHandlers: clipboardCellHandlers,
    shellHandlers: clipboardShellHandlers,
    rememberUndo: rememberTimesheetUndo,
    notify: notifyTimesheetClipboard,
    activeCell: clipboardActiveCell,
    headersSelected: clipboardHeadersSelected,
    focusCell: focusClipboardCell,
    adjacentColumn: adjacentClipboardColumn,
    contextMenu: clipboardContextMenu,
    forgetUndo: forgetTimesheetUndo,
  } = useTimesheetClipboard({
    hasSelectedRows: rowMoves.hasSelection,
    onClearRowSelection: rowMoves.clearSelection,
    escapeBlocked: Boolean(editor || inlineEditor || filters.context.openColumnId),
    shellRef: viewport.shellRef,
    ensureRowVisible: viewport.ensureRowVisible,
    getContextActions: (rowIndex, close) => { const employee = visibleEmployees[rowIndex]; return employee ? rowMoves.getActions(employee.id, close) : []; },
    rowCount: visibleEmployees.length,
    columnCount: visibleDays.length,
    columnIndexes: clipboardColumnIndexes,
    resetKey: `${rowOrderKey}:columns=${clipboardColumnIndexes.join(",")}`,
    getHeader: columnIndex => {
      const label = { [-5]: "№", [-4]: "Тип", [-3]: "Отдел", [-2]: "Сотрудник", [-1]: "Должность", [visibleDays.length]: "Табель", [visibleDays.length + 1]: "Отчёты", [visibleDays.length + 2]: "Разница" }[columnIndex];
      return label ?? `${String(visibleDays[columnIndex]).padStart(2, "0")}.${month.slice(5, 7)}.${month.slice(0, 4)}`;
    },
    getValue: (rowIndex, columnIndex) => {
      const employee = visibleEmployees[rowIndex];
      if (!employee) return "";
      if (columnIndex === -5) return String(rowIndex + 1);
      if (columnIndex === -4) return employee.employmentType || "—";
      if (columnIndex === -3) return employee.department || "—";
      if (columnIndex === -2) return columnResize.columnIds.includes("position") || !employee.position ? employee.fullName : `${employee.fullName} · ${employee.position}`;
      if (columnIndex === -1) return employee.position || "—";
      if (columnIndex >= visibleDays.length) {
        const totals = reconciliationRows.get(employee.id) ?? { timesheet: 0, reports: 0, difference: 0 };
        if (columnIndex === visibleDays.length) return String(totals.timesheet);
        if (columnIndex === visibleDays.length + 1) return String(totals.reports);
        return `${totals.difference > 0 ? "+" : ""}${totals.difference}`;
      }
      const day = visibleDays[columnIndex];
      if (!day) return "";
      const workDate = dateForDay(month, day);
      return markValue(marksByCell.get(cellKey(employee.id, workDate)), entriesByCell.get(cellKey(employee.id, workDate)));
    },
    getNumericValue: (rowIndex, columnIndex) => {
      const employee = visibleEmployees[rowIndex];
      if (!employee || columnIndex < 0) return null;
      if (columnIndex >= visibleDays.length) {
        const totals = reconciliationRows.get(employee.id);
        return totals ? [totals.timesheet, totals.reports, totals.difference][columnIndex - visibleDays.length] || null : null;
      }
      const day = visibleDays[columnIndex];
      if (!day) return null;
      const key = cellKey(employee.id, dateForDay(month, day));
      const mark = marksByCell.get(key);
      if (mark?.code) return null;
      if (mark?.hours !== null && mark?.hours !== undefined) return Number(mark.hours);
      const entry = entriesByCell.get(key);
      return entry?.hours ? Number(entry.hours) : null;
    },
    getUndoValue: (rowIndex, columnIndex) => {
      const employee = visibleEmployees[rowIndex];
      const day = visibleDays[columnIndex];
      if (!employee || !day) return "";
      const mark = marksByCell.get(cellKey(employee.id, dateForDay(month, day)));
      return mark ? markValue(mark, undefined) : "";
    },
    getUndoNote: (rowIndex, columnIndex) => {
      const employee = visibleEmployees[rowIndex];
      const day = visibleDays[columnIndex];
      if (!employee || !day) return "";
      return marksByCell.get(cellKey(employee.id, dateForDay(month, day)))?.note ?? "";
    },
    canPaste: (rowIndex, columnIndex) => {
      const employee = visibleEmployees[rowIndex];
      const day = visibleDays[columnIndex];
      if (!payload || !employee || !day || navigationBusy || loading) return false;
      const workDate = dateForDay(month, day);
      const existingMark = marksByCell.has(cellKey(employee.id, workDate));
      return existingMark ? payload.canUpdate || payload.canDelete : payload.canCreate;
    },
    onPaste: pasteTimesheetCells,
    canDelete: (rowIndex, columnIndex) => {
      const employee = visibleEmployees[rowIndex];
      const day = visibleDays[columnIndex];
      if (!payload?.canDelete || !employee || !day || navigationBusy) return false;
      const workDate = dateForDay(month, day);
      const key = cellKey(employee.id, workDate);
      return marksByCell.has(key) || batchSave.getCellState(key)?.state === "error";
    },
    onDelete: pasteTimesheetCells,
    onActivate: (rowIndex, columnIndex) => {
      const employee = visibleEmployees[rowIndex];
      const day = visibleDays[columnIndex];
      if (employee && day) openInlineEditor(employee.id, dateForDay(month, day), rowIndex, columnIndex);
    },
    onType: (rowIndex, columnIndex, _anchor, value) => {
      void _anchor;
      const employee = visibleEmployees[rowIndex];
      const day = visibleDays[columnIndex];
      if (employee && day) openInlineEditor(employee.id, dateForDay(month, day), rowIndex, columnIndex, value);
    },
  });

  useNativeEmptyColumns(clipboardShellRef, !loading && !error);
  const columnContextMenu = useNativeTimesheetColumnMenu(clipboardShellRef, {
    month, scope: `workers:${siteId}:${month}`, enabled: !loading && !error, columns: filters.columnActions, widths: columnResize.headerActions, pinning: columnResize.pinning,
  });
  useEffect(() => {
    if (inlineEditor || !inlineGridFocusPending.current) return;
    const frame = requestAnimationFrame(() => {
      inlineGridFocusPending.current = false;
      clipboardShellRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [clipboardShellRef, inlineEditor]);

  async function openEditor(employeeId: number, workDate: string, anchor: HTMLElement) {
    if (savingBulkMarks || loading) return;
    const existingMark = marksByCell.has(cellKey(employeeId, workDate));
    if (!payload || (existingMark ? !payload.canUpdate && !payload.canDelete
      : !payload.canCreate)) return;
    if (editor?.employeeId === employeeId && editor.workDate === workDate) {
      if (!savingMark) closeEditorAndRestoreGridFocus();
      return;
    }
    if (savingMark && !inlineSaveInFlight.current) return;
    const previousSession = inlineSession.current;
    const previousViewScope = clipboardViewScope.current;
    if (inlineEditor && !await saveInlineEditor(undefined, undefined, false)) {
      inlineInputRef.current?.focus({ preventScroll: true });
      return;
    }
    if (inlineSession.current !== previousSession || clipboardViewScope.current !== previousViewScope) return;
    inlineSession.current++;
    setInlineEditor(null);
    setEditor({ employeeId, workDate, anchor });
    setEditorError("");
  }

  async function openInlineEditor(employeeId: number, workDate: string, rowIndex: number, columnIndex: number, typedValue?: string) {
    if (savingBulkMarks || loading) return;
    const existingMark = marksByCell.has(cellKey(employeeId, workDate));
    if (!payload || (existingMark ? !payload.canUpdate
      : !payload.canCreate)) return;
    if (savingMark && !inlineSaveInFlight.current) return;
    if (inlineEditor?.employeeId === employeeId && inlineEditor.workDate === workDate) {
      inlineInputRef.current?.focus({ preventScroll: true });
      return;
    }
    const previousSession = inlineSession.current;
    const previousViewScope = clipboardViewScope.current;
    if (inlineEditor && !await saveInlineEditor(undefined, undefined, false)) {
      inlineInputRef.current?.focus({ preventScroll: true });
      return;
    }
    if (inlineSession.current !== previousSession || clipboardViewScope.current !== previousViewScope) return;
    const entry = entriesByCell.get(cellKey(employeeId, workDate));
    const mark = marksByCell.get(cellKey(employeeId, workDate));
    inlineCancelPending.current = false;
    setEditor(null);
    setInlineEditor({
      session: ++inlineSession.current,
      employeeId,
      workDate,
      rowIndex,
      columnIndex,
      value: typedValue ?? markValue(mark, entry),
      error: "",
      selectAll: typedValue === undefined,
    });
  }

  function restoreGridFocus() {
    requestAnimationFrame(() => clipboardShellRef.current?.focus({ preventScroll: true }));
  }

  function closeEditorAndRestoreGridFocus() {
    setEditor(null);
    restoreGridFocus();
  }

  async function confirmRosterMarkRemoval(employeeCount: number) {
    if (pendingMarkRemoval.current) return false;
    const scope = activeScope.current;
    const version = activeScopeVersion.current;
    const revision = markRevision.current;
    pendingMarkRemoval.current = true;
    markWrites.current++;
    try {
      const confirmed = await confirm({
        title: employeeCount === 1 ? "Удалить последние отметки сотрудника?" : "Удалить последние отметки сотрудников?",
        description: employeeCount === 1
          ? "Строка сотрудника исчезнет из табеля за этот месяц. Ctrl+Z не восстановит удалённые отметки."
          : "Строки сотрудников без отметок исчезнут из табеля за этот месяц. Ctrl+Z не восстановит удалённые отметки.",
        confirmLabel: "Удалить отметки",
        cancelLabel: "Отмена",
      });
      return confirmed && activeScope.current === scope && activeScopeVersion.current === version && markRevision.current === revision;
    } finally {
      pendingMarkRemoval.current = false;
      markWrites.current--;
      refreshControl.current?.flush();
    }
  }

  async function persistMark(target: { employeeId: number; workDate: string }, value: string, note = "") {
    if (!payload) throw new Error("Табель ещё не загружен.");
    if (savingBulkMarks) throw new Error("Дождитесь завершения сохранения ячеек.");
    if (pendingMarkRemoval.current) return false;
    const requestScope = `${payload.siteId}:${payload.month}`;
    const requestScopeVersion = activeScopeVersion.current;
    if (activeScope.current !== requestScope || target.workDate.slice(0, 7) !== payload.month) throw new Error("Табель обновляется. Дождитесь загрузки выбранного месяца.");
    const existingMark = marksByCell.has(cellKey(target.employeeId, target.workDate));
    if (!value && !existingMark && batchSave.getCellState(cellKey(target.employeeId, target.workDate))?.state !== "error") return true;
    if (!value && !payload.canDelete) throw new Error("Недостаточно прав для удаления отметки табеля.");
    if (value && existingMark && !payload.canUpdate) throw new Error("Недостаточно прав для изменения отметки табеля.");
    if (value && !existingMark && !payload.canCreate) throw new Error("Недостаточно прав для добавления отметки табеля.");
    const irreversibleRemoval = !value && existingMark && planRosterMarkRemovals(payload, [{
      key: cellKey(target.employeeId, target.workDate), employeeId: target.employeeId, value,
    }]).keys.size > 0;
    if (irreversibleRemoval && (!await confirmRosterMarkRemoval(1) || activeScope.current !== requestScope || activeScopeVersion.current !== requestScopeVersion)) return false;
    markWrites.current += 1;
    markRevision.current += 1;
    setSavingMark(true);
    const previousMark = marksByCell.get(cellKey(target.employeeId, target.workDate));
    const undoRowIndex = visibleEmployees.findIndex((employee) => employee.id === target.employeeId);
    const undoColumnIndex = visibleDays.indexOf(Number(target.workDate.slice(8, 10)));
    const undoViewScope = clipboardViewScope.current;
    try {
      const response = await fetch("/api/timesheet", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ siteId: payload.siteId, employeeId: target.employeeId, workDate: target.workDate, value, note,
          expectedRevision: previousMark?.revision ?? null, ...(irreversibleRemoval ? { allowRosterRemoval: true } : {}),
        }),
      });
      if (response.status === 401) {
        window.location.replace("/login");
        throw new Error("Требуется авторизация");
      }
      const result = await response.json() as { mark?: TimesheetMark; deleted?: boolean; error?: string };
      if (response.status === 409 && activeScope.current === requestScope && activeScopeVersion.current === requestScopeVersion) {
        setMarkConflict(result.error ?? "Отметка изменилась после загрузки табеля.");
      }
      if (!response.ok) throw new Error(result.error ?? "Не удалось сохранить отметку.");
      if (activeScope.current !== requestScope || activeScopeVersion.current !== requestScopeVersion) return false;
      setPayload((current) => current && activeScopeVersion.current === requestScopeVersion && current.siteId === payload.siteId && current.month === payload.month ? {
        ...current,
        marks: [
          ...current.marks.filter((mark) => cellKey(mark.employeeId, mark.workDate) !== cellKey(target.employeeId, target.workDate)),
          ...(result.mark ? [result.mark] : []),
        ],
      } : current);
      batchSave.clearCell(cellKey(target.employeeId, target.workDate));
      if (!irreversibleRemoval && clipboardViewScope.current === undoViewScope && undoRowIndex >= 0 && undoColumnIndex >= 0) rememberTimesheetUndo([{
        rowIndex: undoRowIndex, columnIndex: undoColumnIndex, value: previousMark ? markValue(previousMark, undefined) : "", note: previousMark?.note ?? "",
        expectedRevision: result.mark?.revision ?? null, previousRevision: previousMark?.revision ?? null,
      }]);
      if (result.deleted) rosterDeletionCandidates.current.add(target.employeeId);
      const terminalChanged = previousMark?.code !== result.mark?.code && [previousMark?.code, result.mark?.code].some(code => code === "УВ" || code === "ПЕ");
      if (result.deleted || Boolean(previousMark) !== Boolean(result.mark) || terminalChanged) {
        setRosterRefreshPending(true);
        refreshControl.current?.request();
      }
      return true;
    } finally {
      markWrites.current -= 1;
      setSavingMark(false);
      refreshControl.current?.flush();
    }
  }

  async function saveMark(clear = false, valueOverride?: string) {
    if (!editor) return;
    const nextValue = clear ? "" : valueOverride ?? "";
    const editorScope = activeScope.current;
    const editorScopeVersion = activeScopeVersion.current;
    setEditorError("");
    try {
      if (!await persistMark(editor, nextValue, marksByCell.get(cellKey(editor.employeeId, editor.workDate))?.note ?? "")) return;
      closeEditorAndRestoreGridFocus();
    } catch (saveError) {
      if (activeScope.current !== editorScope || activeScopeVersion.current !== editorScopeVersion) return;
      setEditorError(saveError instanceof Error ? saveError.message : "Не удалось сохранить отметку.");
    }
  }

  async function saveInlineEditor(move?: InlineEditorMove, valueOverride?: string, returnFocus = true): Promise<boolean> {
    const target = inlineEditor;
    if (!target || inlineCancelPending.current || target.session !== inlineSession.current) return false;
    const pending = inlineSaveInFlight.current;
    if (pending) return pending.session === target.session ? pending.promise : false;
    const editorScope = activeScope.current;
    const editorScopeVersion = activeScopeVersion.current;
    const editorViewScope = clipboardViewScope.current;
    const normalizedValue = (valueOverride ?? target.value).trim().toLocaleUpperCase("ru-RU");
    const valid = normalizedValue === "" || isPersonnelTimesheetValue(normalizedValue);
    if (!valid) {
      const validationMessage = "Недопустимое значение. Введите часы от 1 до 10 или табельный код.";
      if (move) {
        notifyTimesheetClipboard("Изменение не сохранено: допустимы часы 1–10 или табельный код");
      }
      setInlineEditor((current) => current?.session === target.session ? { ...current, value: normalizedValue, error: validationMessage } : current);
      return false;
    }
    const promise = (async () => {
      try {
        const currentMark = marksByCell.get(cellKey(target.employeeId, target.workDate));
        if (!await persistMark(target, normalizedValue, currentMark?.note ?? "")) return false;
        if (inlineSession.current !== target.session) return false;
        if (returnFocus) inlineGridFocusPending.current = true;
        setInlineEditor((current) => current?.session === target.session ? null : current);
        if (move && clipboardViewScope.current === editorViewScope) focusClipboardCell(target.rowIndex + move.row, adjacentClipboardColumn(target.columnIndex, move.column));
        return true;
      } catch (saveError) {
        if (activeScope.current !== editorScope || activeScopeVersion.current !== editorScopeVersion || inlineSession.current !== target.session) return false;
        setInlineEditor((current) => current?.session === target.session
          ? { ...current, value: normalizedValue, error: saveError instanceof Error ? saveError.message : "Не удалось сохранить отметку" }
          : current);
        return false;
      }
    })();
    const operation = { session: target.session, promise };
    inlineSaveInFlight.current = operation;
    void promise.finally(() => { if (inlineSaveInFlight.current === operation) inlineSaveInFlight.current = null; });
    return promise;
  }

  function applySavedTimesheetCells(saved: TimesheetSavedResult<PersonnelTimesheetSavedCell>[], retry: boolean) {
    const changedKeys = new Set(saved.map(({ job }) => job.key));
    for (const key of changedKeys) retryMarkChanges.current.delete(key);
    setPayload(current => current && current.siteId === siteId && current.month === month ? {
      ...current,
      marks: [
        ...current.marks.filter(mark => !changedKeys.has(cellKey(mark.employeeId, mark.workDate))),
        ...saved.flatMap(({ value }) => value.mark ? [value.mark] : []),
      ],
    } : current);
    for (const { value } of saved) if (value.removedMark) rosterDeletionCandidates.current.add(value.employeeId);
    if (saved.some(({ value }) => value.refreshRoster)) {
      setRosterRefreshPending(true);
      refreshControl.current?.request();
    }
    if (!retry) return;
    for (const { value } of saved) {
      if (value.viewScope !== undefined && value.viewScope !== clipboardViewScope.current) continue;
      const rowIndex = visibleEmployees.findIndex(employee => employee.id === value.employeeId);
      const columnIndex = visibleDays.indexOf(Number(value.workDate.slice(8, 10)));
      if (value.context?.operation === "undo") {
        forgetTimesheetUndo(value.context.historyId, [{ ...value.change, expectedRevision: value.mark?.revision ?? null }]);
      } else if (!value.irreversibleRemoval && rowIndex >= 0 && columnIndex >= 0) {
        rememberTimesheetUndo([{
          rowIndex, columnIndex, value: value.undoValue, note: value.undoNote,
          expectedRevision: value.mark?.revision ?? null, previousRevision: value.previousRevision,
        }], value.context?.historyId);
      }
    }
  }

  async function pasteTimesheetCells(changes: TimesheetClipboardChange[], context?: TimesheetClipboardSaveContext) {
    if (!payload?.canEdit) throw new Error("Недостаточно прав для изменения табеля");
    if (navigationBusy || loading) throw new Error("Дождитесь завершения сохранения и загрузки табеля.");
    if (pendingMarkRemoval.current) return { savedChanges: [], failedChanges: [], cancelled: true };
    const requestScope = `${payload.siteId}:${payload.month}`;
    const requestScopeVersion = activeScopeVersion.current;
    if (activeScope.current !== requestScope) throw new Error("Табель обновляется. Дождитесь загрузки выбранного месяца.");
    const targetSiteId = payload.siteId;
    const prepared = changes.flatMap((change) => {
      const employee = visibleEmployees[change.rowIndex];
      const day = visibleDays[change.columnIndex];
      const workDate = day ? dateForDay(month, day) : "";
      const value = change.value.trim().toLocaleUpperCase("ru-RU");
      if (!employee || !workDate) throw new Error("Выбранный диапазон содержит недоступные ячейки");
      const key = cellKey(employee.id, workDate);
      const previousMark = marksByCell.get(key);
      const expectedRevision = context?.operation === "undo" && change.expectedRevision !== undefined ? change.expectedRevision : previousMark?.revision ?? null;
      if (!value && !previousMark && expectedRevision === null && batchSave.getCellState(key)?.state !== "error") return [];
      return [{ key, employeeId: employee.id, workDate, value, note: change.note ?? previousMark?.note ?? "", employeeName: employee.fullName,
        change, previousCode: previousMark?.code, expectedRevision,
        undoValue: previousMark ? markValue(previousMark, undefined) : "", undoNote: previousMark?.note ?? "", allowRosterRemoval: false }];
    });
    if (!prepared.length) return { savedChanges: [], failedChanges: [] };
    const preparedViewScope = clipboardViewScope.current;
    const removal = planRosterMarkRemovals(payload, prepared);
    if (removal.mixedReplacement) throw new Error("Сначала добавьте новую отметку, затем удалите последнюю старую.");
    if (removal.employeeCount && (!await confirmRosterMarkRemoval(removal.employeeCount) || activeScope.current !== requestScope
      || activeScopeVersion.current !== requestScopeVersion || clipboardViewScope.current !== preparedViewScope)) {
      return { savedChanges: [], failedChanges: [], cancelled: true };
    }
    for (const item of prepared) {
      item.allowRosterRemoval = removal.keys.has(item.key);
      retryMarkChanges.current.set(item.key, item);
    }
    const changesByKey = new Map(prepared.map(item => [item.key, item.change]));

    const outcome = await batchSave.run(prepared.map(item => ({
      key: item.key,
      label: `${item.employeeName}, ${dateLabel(item.workDate)}`,
      value: item.value || "Вернуть значение из отчёта",
      save: async () => {
        if (item.value && !isPersonnelTimesheetValue(item.value)) {
          throw new Error(`Значение «${item.value}» нельзя вставить. Используйте часы 1–10 или табельный код.`);
        }
        const existed = marksByCell.has(item.key);
        if (!item.value && !payload.canDelete) throw new Error("Недостаточно прав для удаления отметок табеля.");
        if (item.value && existed && !payload.canUpdate) throw new Error("Недостаточно прав для изменения отметок табеля.");
        if (item.value && !existed && !payload.canCreate) throw new Error("Недостаточно прав для добавления отметок табеля.");
        const response = await fetch("/api/timesheet", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ siteId: targetSiteId, employeeId: item.employeeId, workDate: item.workDate, value: item.value, note: item.note,
            expectedRevision: item.expectedRevision, ...(item.allowRosterRemoval ? { allowRosterRemoval: true } : {}),
          }),
        });
        if (response.status === 401) {
          window.location.replace("/login");
          throw new Error("Требуется авторизация");
        }
        const result = await response.json() as { mark?: TimesheetMark; deleted?: boolean; error?: string };
        if (response.status === 409 && activeScope.current === requestScope && activeScopeVersion.current === requestScopeVersion) {
          setMarkConflict(result.error ?? "Отметка изменилась после загрузки табеля.");
        }
        if (!response.ok) throw new Error(result.error ?? "Не удалось вставить данные табеля");
        const nextCode = result.mark?.code;
        const terminalChanged = item.previousCode !== nextCode && [item.previousCode, nextCode].some(code => code === "УВ" || code === "ПЕ");
        const refreshRoster = result.deleted || existed !== Boolean(result.mark) || terminalChanged;
        return { employeeId: item.employeeId, workDate: item.workDate, mark: result.mark,
          change: item.change, undoValue: item.undoValue, undoNote: item.undoNote, previousRevision: item.expectedRevision, refreshRoster, removedMark: result.deleted,
          irreversibleRemoval: item.allowRosterRemoval, context, viewScope: preparedViewScope };
      },
    })));
    return {
      savedChanges: outcome.saved.map(({ value }) => value.change),
      failedChanges: outcome.failed.flatMap(({ job }) => { const change = changesByKey.get(job.key); return change ? [change] : []; }),
      ...(removal.employeeCount ? { undoableChanges: outcome.saved.filter(({ value }) => !value.irreversibleRemoval).map(({ value }) => value.change) } : {}),
      ...(outcome.saved.length ? { revisions: outcome.saved.map(({ value }) => ({
        rowIndex: value.change.rowIndex, columnIndex: value.change.columnIndex,
        expectedRevision: value.mark?.revision ?? null, previousRevision: value.previousRevision,
      })) } : {}),
    };
  }

  async function retryTimesheetMarks() {
    if (!payload?.canEdit || navigationBusy || pendingMarkRemoval.current) return;
    const changes = (batchSave.getSnapshot().status?.failures ?? []).flatMap(({ key }) => {
      const change = retryMarkChanges.current.get(key);
      return change ? [change] : [];
    });
    const requestScope = `${payload.siteId}:${payload.month}`;
    if (activeScope.current !== requestScope) return;
    const removal = planRosterMarkRemovals(payload, changes);
    if (removal.mixedReplacement) throw new Error("Сначала добавьте новую отметку, затем удалите последнюю старую.");
    if (removal.employeeCount && !await confirmRosterMarkRemoval(removal.employeeCount)) return;
    for (const change of changes) change.allowRosterRemoval = removal.keys.has(change.key);
    await batchSave.retry();
  }

  function openTimesheetExportPreview() {
    if (exportBlocked || !visibleEmployees.length) return;
    const dates = days.map((day) => dateForDay(month, day));
    const rows = visibleEmployees.map((employee) => {
      const masters = new Set<string>();
      const dailyTimesheetHours: number[] = [];
      const dailyReportHours: number[] = [];
      const dailyReportTracked: boolean[] = [];
      const dailyMasters: string[] = [];
      const dayValues = days.map((day) => {
        const workDate = dateForDay(month, day);
        const entry = entriesByCell.get(cellKey(employee.id, workDate));
        const mark = marksByCell.get(cellKey(employee.id, workDate));
        const dayMasterNames = entry?.masters.split(/[,;]/).map((value) => value.trim()).filter(Boolean) ?? [];
        for (const master of dayMasterNames) masters.add(master);
        dailyTimesheetHours.push(effectiveHours(entry, mark));
        dailyReportHours.push(Number(entry?.hours ?? 0));
        dailyReportTracked.push(isReportTracked(employee, entry, workDate));
        dailyMasters.push(dayMasterNames.join(", "));
        return mark?.code ?? mark?.hours ?? entry?.hours ?? "";
      });
      const timesheetHours = dailyTimesheetHours.reduce((sum, value) => sum + value, 0);
      const reportHours = dailyReportHours.reduce((sum, value) => sum + value, 0);
      const roster = employee.roster;
      const rosterDates = roster && dates.filter(date => {
        const key = cellKey(employee.id, date);
        return entriesByCell.has(key) || marksByCell.has(key) || employee.reportDates?.includes(date)
          || roster.periods.some(period => date >= period.startDate && date < period.endDate)
          || roster.reason === "assignment" && roster.unknownDates.includes(date);
      });
      return {
        employmentType: employee.employmentType,
        department: employee.department,
        fullName: employee.fullName,
        position: employee.position,
        positionNote: "",
        dailyValues: dayValues,
        dailyTimesheetHours,
        dailyReportHours,
        dailyReportTracked,
        dailyMasters,
        timesheetHours,
        reportHours,
        masters: Array.from(masters).join(", "),
        ...(rosterDates ? { rosterDates } : {}),
      };
    });
    const headers = ["Тип", "Отдел", "Фамилия, имя, отчество", "Должность", "Примечание к должности", ...days.map(String), "ЧАСЫ", "РАСТ", "Мастер"];
    const previewRows = rows.map((row) => [
      row.employmentType,
      row.department,
      row.fullName,
      row.position,
      row.positionNote,
      ...row.dailyValues,
      row.timesheetHours,
      row.dailyReportTracked.reduce((difference, tracked, index) => tracked ? difference + row.dailyTimesheetHours[index] - row.dailyReportHours[index] : difference, 0),
      row.masters,
    ]);
    setError("");
    try {
      openExcelExportPreview({
        version: 1,
        title: "Табель персонала",
        description: `${payload?.siteName ?? "Объект"} · ${monthLabel(month)}`,
        fileName: excelFileName("Табель персонала", [payload?.siteName, month]),
        headers,
        rows: previewRows,
        workbook: {
          kind: "personnel-timesheet",
          siteName: payload?.siteName ?? "Объект",
          monthLabel: monthLabel(month),
          dates,
          rows,
          dayTotals: dates.map((date) => dayTotals.get(date)?.timesheet ?? 0),
          totalHours: reconciliationTimesheet,
          totalDifference: reconciliationDifference,
        },
        source: { kind: "personnel-timesheet", siteId, siteName: payload?.siteName ?? "Объект", initialDate: dates[0],
          ...(filters.context.activeColumns.size ? { employeeIds: visibleEmployees.map(employee => employee.id) } : {}),
          ...(filters.context.sorts.size ? { orderedEmployeeIds: visibleEmployees.map(employee => employee.id) } : {}),
        },
      });
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "Не удалось открыть предпросмотр Excel.");
    }
  }

  return <TimesheetFiltersProvider value={filters.context}><section className="timesheet-page" aria-label="Табель учёта рабочего времени">{confirmationDialog}{filters.controller}{rowMoves.ui}
    {headerActionsTarget && createPortal(<div className="excel-actions personnel-timesheet-page-actions timesheet-heading-actions">
      {filters.isActive && <button type="button" className="timesheet-filter-reset timesheet-header-filter-reset" onClick={filters.reset}>Сбросить фильтры{filters.activeCount > 0 && <span>{filters.activeCount}</span>}</button>}
      <ExcelActionsMenu actions={[
        { label: "Экспорт в Excel", onSelect: openTimesheetExportPreview, disabled: exportBlocked || visibleEmployees.length === 0 },
      ]} />
      <button type="button" className="timesheet-info-button" aria-label="Информация" title="Информация" onClick={() => setCodesOpen(true)}><span aria-hidden="true">i</span></button>
    </div>, headerActionsTarget)}

    {error && <div className="timesheet-state timesheet-state-error"><strong>Не удалось открыть табель</strong><span>{error}</span><button type="button" onClick={() => setReloadKey((value) => value + 1)}>Повторить</button></div>}
    {filters.navigationError && <div className="timesheet-state timesheet-state-error" role="alert"><span>{filters.navigationError}</span><button type="button" onClick={filters.reset}>Сбросить фильтры</button></div>}
    {refreshError && !error && <div className="timesheet-state timesheet-state-error" role="status"><strong>Не удалось обновить табель</strong><span>{refreshError}</span><button type="button" onClick={() => refreshControl.current?.request()}>Повторить</button></div>}
    {markConflict && <div className="personnel-timesheet-roster-notice" role="status">{markConflict} <button type="button" disabled={navigationBusy} onClick={() => void reloadConflictedTimesheet()}>Обновить данные</button></div>}
    {rosterRemovalCount > 0 && <p className="personnel-timesheet-roster-notice" role="status">{rosterRemovalCount === 1
      ? "Последняя отметка удалена. Сотрудник больше не входит в табель за этот месяц."
      : "Последние отметки удалены. Строки этих сотрудников убраны из табеля за этот месяц."}</p>}
    {!error && <div className="personnel-timesheet-summary timesheet-top-summary" aria-label={`Период и итоги за ${monthLabel(month)}`} aria-busy={loading}>
      <div className="timesheet-month-control timesheet-summary-month-control" aria-label="Выбор месяца">
        <button type="button" onClick={() => changeMonth(shiftMonth(month, -1))} aria-label="Предыдущий месяц">‹</button>
        <TimesheetMonthPicker value={month} current={currentMonth} onChange={changeMonth} />
        <button type="button" onClick={() => changeMonth(shiftMonth(month, 1))} aria-label="Следующий месяц">›</button>
      </div>
      {!loading && <>
        <span><small>Сотрудники</small><strong>{visibleEmployees.length}</strong></span>
        <span><small>С отчётами</small><strong>{employeesWithReports}</strong></span>
        <span className="productive"><small>По табелю</small><strong>{formatTimesheetHours(reconciliationTimesheet)} ч.</strong></span>
        <span className={reconciliationDifference === 0 ? "difference ok" : "difference warning"}><small>Разница</small><strong>{reconciliationDifference > 0 ? "+" : ""}{formatTimesheetHours(reconciliationDifference)} ч.</strong></span>
      </>}
    </div>}
    <TimesheetSaveStatus status={batchSave.status} busy={savingBulkMarks}
      retryDisabled={savingMark || loading || Boolean(editor || inlineEditor)}
      onRetry={() => { void retryTimesheetMarks().catch(failure => notifyTimesheetClipboard(failure instanceof Error ? failure.message : "Не удалось повторить сохранение.")); }}
      onDismiss={batchSave.dismiss} />
    {/* The spreadsheet shell must receive focus so native copy and paste events reach it. */}
    {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
    {!error && <NativeTimesheetPageScroll viewportRef={clipboardShellRef} rowCount={visibleEmployees.length} geometryKey={`${rowOrderKey}:${loading}`} label="Горизонтальная прокрутка табеля рабочих"><div ref={clipboardShellRef} className={["timesheet-grid-shell", "timesheet-grid-shell-reconciled", "timesheet-clipboard-shell", clipboardActiveCell ? "timesheet-selection-active" : "", clipboardHeadersSelected ? "timesheet-headers-selected" : ""].filter(Boolean).join(" ")} role="application" tabIndex={0} aria-busy={loading} aria-label="Табель рабочих. Стрелки перемещают выбранную ячейку, Enter или F2 открывают редактирование." {...clipboardShellHandlers}>
      {clipboardContextMenu}
      {columnContextMenu}
      <TableStatusToast message={clipboardStatus} />
      {loading && <div className="timesheet-loading">Формируем табель…</div>}
      {!loading && visibleEmployees.length === 0 && <div className="timesheet-empty" role="status">
        {payload?.employees.length ? <><strong>По фильтрам никого не найдено</strong><span>Измените или сбросьте фильтры.</span></>
          : <><strong>За этот месяц нет сотрудников в табеле</strong><span>На объекте нет назначений, подтверждённых отчётов или отметок за выбранный месяц.</span></>}
      </div>}
      {!loading && <table className="timesheet-table personnel-timesheet-table timesheet-resizable" style={columnResize.tableStyle} aria-rowcount={visibleEmployees.length + 3}>
        {columnResize.colGroup}
        <thead>{columnResize.headers(<>
            <th className={`timesheet-sticky timesheet-number-column ${clipboardHeaderClass(-5)}`} rowSpan={2}>{rowMoves.headerCheckbox}{columnResize.handle("number", "№")}</th>
            <th className={`timesheet-sticky timesheet-type-column ${clipboardHeaderClass(-4)}`} rowSpan={2}><TimesheetFilterableHeading columnId="employmentType" label="Тип">Тип</TimesheetFilterableHeading>{columnResize.handle("employmentType", "Тип")}</th>
            <th className={`timesheet-sticky timesheet-department-column ${clipboardHeaderClass(-3)}`} rowSpan={2}><TimesheetFilterableHeading columnId="department" label="Отдел">Отдел</TimesheetFilterableHeading>{columnResize.handle("department", "Отдел")}</th>
            <th className={`timesheet-sticky timesheet-employee-column ${clipboardHeaderClass(-2)}`} rowSpan={2}><TimesheetFilterableHeading columnId="fullName" label="Сотрудник">Сотрудник</TimesheetFilterableHeading>{columnResize.handle("fullName", "Сотрудник")}</th>
            <th className={`timesheet-sticky timesheet-position-column ${clipboardHeaderClass(-1)}`} rowSpan={2}><TimesheetFilterableHeading columnId="position" label="Должность">Должность</TimesheetFilterableHeading>{columnResize.handle("position", "Должность")}</th>
            <th colSpan={visibleDays.length}>Дни месяца</th>
            <th className={`timesheet-total-column timesheet-tabell-total ${clipboardHeaderClass(visibleDays.length)}`} rowSpan={2}><TimesheetFilterableHeading columnId="timesheet" label="Табель">Табель</TimesheetFilterableHeading>{columnResize.handle("timesheet", "Табель")}</th>
            <th className={`timesheet-total-column timesheet-report-total ${clipboardHeaderClass(visibleDays.length + 1)}`} rowSpan={2}><TimesheetFilterableHeading columnId="reports" label="Отчёты">Отчёты</TimesheetFilterableHeading>{columnResize.handle("reports", "Отчёты")}</th>
            <th className={`timesheet-total-column timesheet-difference-total ${clipboardHeaderClass(visibleDays.length + 2)}`} rowSpan={2}><TimesheetFilterableHeading columnId="difference" label="Разница">Разница</TimesheetFilterableHeading>{columnResize.handle("difference", "Разница")}</th>
          </>, <>
            {visibleDays.map((day, columnIndex) => {
              const workDate = dateForDay(month, day);
              const weekDay = WEEKDAY_FORMATTER.format(new Date(`${workDate}T00:00:00Z`)).replace(".", "");
              const dayOfWeek = new Date(`${workDate}T00:00:00Z`).getUTCDay();
              return <th key={workDate} className={[clipboardHeaderClass(columnIndex), dayOfWeek === 0 || dayOfWeek === 6 ? "weekend" : "", workDate === today ? "today" : "", workDate > today ? "future" : ""].filter(Boolean).join(" ")}><TimesheetFilterableHeading compact columnId={workDate} label={`${day} ${weekDay}`}><span>{day}</span><small>{weekDay}</small></TimesheetFilterableHeading>{columnResize.handle(`day-${day}`, `${day} ${weekDay}`)}</th>;
            })}
          </>)}</thead>
        <tbody>
          {viewport.top > 0 && <tr className="timesheet-virtual-spacer" aria-hidden="true"><td colSpan={columnResize.columnCount} style={{ height: viewport.top }} /></tr>}
          {visibleEmployees.slice(viewport.start, viewport.end).map((employee, offset) => {
            const employeeIndex = viewport.start + offset;
            const totals = reconciliationRows.get(employee.id) ?? { timesheet: 0, reports: 0, difference: 0 };
            const difference = totals.difference;
            return <tr key={employee.id} {...rowMoves.rowProps(employee.id)} data-virtual-row={employeeIndex} aria-rowindex={employeeIndex + 3}>{columnResize.cells(<>
              <td className={`timesheet-sticky timesheet-number-column ${clipboardCellClass(employeeIndex, -5)}`} {...clipboardCellHandlers(employeeIndex, -5)}>{rowMoves.handle(employee.id, employee.fullName, employeeIndex + 1)}</td>
              <td className={`timesheet-sticky timesheet-type-column ${clipboardCellClass(employeeIndex, -4)}`} {...clipboardCellHandlers(employeeIndex, -4)} title={employee.employmentType || "Тип не указан"}>{employee.employmentType || "—"}</td>
              <td className={`timesheet-sticky timesheet-department-column ${clipboardCellClass(employeeIndex, -3)}`} {...clipboardCellHandlers(employeeIndex, -3)} title={employee.department || "Отдел не указан"}>{employee.department || "—"}</td>
              <th scope="row" className={`timesheet-sticky timesheet-employee-column ${clipboardCellClass(employeeIndex, -2)}`} {...clipboardCellHandlers(employeeIndex, -2)} title={employeeTimesheetTitle(employee)}>
                <span>{employee.fullName}</span>
                <small className="timesheet-employee-meta">{employee.position || "Должность не указана"}</small>
              </th>
              <td className={`timesheet-sticky timesheet-position-column ${clipboardCellClass(employeeIndex, -1)}`} {...clipboardCellHandlers(employeeIndex, -1)} title={employee.position}>{employee.position || "—"}</td>
              {visibleDays.map((day, columnIndex) => {
                const workDate = dateForDay(month, day);
                const entry = entriesByCell.get(cellKey(employee.id, workDate));
                const mark = marksByCell.get(cellKey(employee.id, workDate));
                const dayOfWeek = new Date(`${workDate}T00:00:00Z`).getUTCDay();
                const display = mark?.code ?? mark?.hours ?? entry?.hours ?? "";
                const hasPublishedReport = Boolean(entry || employee.reportDates?.includes(workDate));
                const publishedReportWithoutHours = hasPublishedReport && !entry;
                const reportHint = publishedReportWithoutHours ? "Есть подтверждённый отчёт. Часы этого типа персонала заполняются вручную." : "";
                const mismatch = isMismatch(employee, entry, mark);
                const expectedManualMark = isExpectedManualMark(employee, entry, mark);
                const isInlineEditing = inlineEditor?.employeeId === employee.id && inlineEditor.workDate === workDate && (mark ? payload?.canUpdate : payload?.canCreate);
                const isActiveCell = clipboardActiveCell?.rowIndex === employeeIndex && clipboardActiveCell.columnIndex === columnIndex;
                const saveState = batchSave.getCellState(cellKey(employee.id, workDate));
                return <td
                  key={workDate}
                  data-save-state={saveState?.state}
                  aria-invalid={saveState?.state === "error" || undefined}
                  className={[
                    entry || mark ? "filled" : "",
                    mark ? "manual" : "",
                    expectedManualMark ? "manual-expected" : "",
                    mark?.code ? "coded" : "",
                    mismatch ? "mismatch" : "",
                    payload?.canEdit ? "editable" : "",
                    dayOfWeek === 0 || dayOfWeek === 6 ? "weekend" : "",
                    workDate === today ? "today" : "",
                    workDate > today ? "future" : "",
                    publishedReportWithoutHours ? "published-report-without-hours" : "",
                    clipboardCellClass(employeeIndex, columnIndex),
                    saveState ? `timesheet-cell-save-${saveState.state}` : "",
                  ].filter(Boolean).join(" ")}
                  title={[isInlineEditing ? inlineEditor.error : "", reportHint, cellDetails(employee, entry, mark),
                    saveState?.state === "error" ? `Не удалось сохранить «${saveState.value}»: ${saveState.error}` : saveState?.state === "saved" ? "Изменение сохранено" : saveState ? "Сохраняем изменение…" : ""].filter(Boolean).join("\n")}
                  tabIndex={mismatch ? -1 : undefined}
                  {...clipboardCellHandlers(employeeIndex, columnIndex)}
                  onDoubleClick={(event) => {
                    if (event.target instanceof Element && event.target.closest("button, input")) return;
                    openInlineEditor(employee.id, workDate, employeeIndex, columnIndex);
                  }}
                >
                  {isInlineEditing ? <div className={["timesheet-cell-inline-editor", inlineEditor.error ? "invalid" : ""].filter(Boolean).join(" ")}>
                    <input
                      ref={inlineInputRef}
                      value={inlineEditor.value}
                      aria-label={`Значение табеля: ${employee.fullName}, ${dateLabel(workDate)}`}
                      aria-invalid={Boolean(inlineEditor.error)}
                      disabled={savingMark}
                      onMouseDown={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onChange={(event) => setInlineEditor((current) => current ? { ...current, value: event.target.value, error: "", selectAll: false } : current)}
                      onBlur={(event) => {
                        if (!inlineCancelPending.current) void saveInlineEditor(undefined, event.currentTarget.value, false);
                      }}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        const movement: Record<string, InlineEditorMove> = {
                          ArrowLeft: { row: 0, column: -1 },
                          ArrowRight: { row: 0, column: 1 },
                          ArrowUp: { row: -1, column: 0 },
                          ArrowDown: { row: 1, column: 0 },
                        };
                        if (movement[event.key]) {
                          event.preventDefault();
                          void saveInlineEditor(movement[event.key], event.currentTarget.value);
                        } else if (event.key === "Enter") {
                          event.preventDefault();
                          void saveInlineEditor(undefined, event.currentTarget.value);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          inlineCancelPending.current = true;
                          inlineSession.current++;
                          inlineGridFocusPending.current = true;
                          setInlineEditor(null);
                        }
                      }}
                    />
                    {inlineEditor.error && <span className="timesheet-cell-inline-error" role="alert" title={inlineEditor.error}>!</span>}
                  </div> : <>
                    <span className="timesheet-cell-value">{display}</span>
                    {publishedReportWithoutHours && <span className="personnel-timesheet-report-indicator" role="img" aria-label="Подтверждённый отчёт" />}
                    {payload && (mark ? payload.canUpdate || payload.canDelete : payload.canCreate) && isActiveCell && <button
                      type="button"
                      className="timesheet-cell-dropdown personnel-timesheet-cell-dropdown"
                      aria-label={`Выбрать значение: ${employee.fullName}, ${dateLabel(workDate)}`}
                      aria-expanded={editor?.employeeId === employee.id && editor.workDate === workDate}
                      title="Выбрать значение из списка"
                      onMouseDown={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        focusClipboardCell(employeeIndex, columnIndex);
                        openEditor(employee.id, workDate, event.currentTarget);
                      }}
                    ><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4 6 8l3.5-4Z" /></svg></button>}
                  </>}
                  {saveState && !isInlineEditing && <span className="timesheet-cell-save-indicator" aria-hidden="true">{saveState.state === "error" ? "!" : saveState.state === "saved" ? "✓" : "·"}</span>}
                </td>;
              })}
              <td className={`timesheet-total-column timesheet-tabell-total ${clipboardCellClass(employeeIndex, visibleDays.length)}`} {...clipboardCellHandlers(employeeIndex, visibleDays.length)}>{totals.timesheet ? formatTimesheetHours(totals.timesheet) : "—"}</td>
              <td className={`timesheet-total-column timesheet-report-total ${clipboardCellClass(employeeIndex, visibleDays.length + 1)}`} {...clipboardCellHandlers(employeeIndex, visibleDays.length + 1)}>{totals.reports ? formatTimesheetHours(totals.reports) : "—"}</td>
              <td className={`timesheet-total-column timesheet-difference-total ${difference ? "has-difference" : ""} ${clipboardCellClass(employeeIndex, visibleDays.length + 2)}`} {...clipboardCellHandlers(employeeIndex, visibleDays.length + 2)}>{difference > 0 ? "+" : ""}{difference ? formatTimesheetHours(difference) : "—"}</td>
            </>)}</tr>;
          })}
          {viewport.bottom > 0 && <tr className="timesheet-virtual-spacer" aria-hidden="true"><td colSpan={columnResize.columnCount} style={{ height: viewport.bottom }} /></tr>}
          <tr className="timesheet-fill-row" aria-hidden="true"><td colSpan={columnResize.columnCount} /></tr>
        </tbody>
        <tfoot>
          <tr>{columnResize.footer(<>
            <th className="timesheet-sticky timesheet-summary-label" colSpan={columnResize.metadataCount}><TimesheetSelectionStatus summary={clipboardSelectionSummary} /></th>
            {visibleDays.map((day) => {
              const workDate = dateForDay(month, day);
              const totals = dayTotals.get(workDate);
              return <td key={workDate} title={totals?.difference ? `Расхождение ОПР: ${totals.difference > 0 ? "+" : ""}${formatTimesheetHours(totals.difference)} ч.` : ""}>{totals?.timesheet ? formatTimesheetHours(totals.timesheet) : ""}</td>;
            })}
            <th className="timesheet-total-column timesheet-tabell-total">{formatTimesheetHours(reconciliationTimesheet)}</th>
            <th className="timesheet-total-column timesheet-report-total">{formatTimesheetHours(reconciliationReports)}</th>
            <th className={`timesheet-total-column timesheet-difference-total ${reconciliationDifference ? "has-difference" : ""}`}>{reconciliationDifference > 0 ? "+" : ""}{formatTimesheetHours(reconciliationDifference)}</th>
          </>)}</tr>
        </tfoot>
      </table>}
    </div></NativeTimesheetPageScroll>}

    {codesOpen && <div className="equipment-reference-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setCodesOpen(false); }}><section className="equipment-reference-dialog" role="dialog" aria-modal="true" aria-labelledby="personnel-timesheet-reference-title">
      <header><div><span>ТАБЕЛЬ ПЕРСОНАЛА</span><h2 id="personnel-timesheet-reference-title">Как формируется табель</h2><p>Назначения, подтверждённые отчёты и ручные отметки за выбранный месяц.</p></div><button type="button" aria-label="Закрыть информацию" onClick={() => setCodesOpen(false)}>×</button></header>
      <div className="equipment-reference-section personnel-timesheet-roster-help">
        <h3>Кто попадает в табель</h3>
        <p>В табель входят действующие сотрудники с назначением на объект в выбранном месяце. Подтверждённый отчёт или сохранённая отметка сохраняют строку за этот месяц, в том числе для архивной карточки.</p>
        <p>УВ и ПЕ прекращают автоматическое включение со следующего месяца. Новое назначение возвращает сотрудника в табель. Подтверждённые отчёты и сохранённые отметки остаются видимыми.</p>
      </div>
      <div className="equipment-reference-section"><h3>Обозначения в таблице</h3><div className="equipment-reference-colors">
        <div><i className="work" /><div><strong>Корректные часы</strong><small>Часы из отчёта, совпадающие с ним ручные часы или ручные часы сотрудника не-ОПР.</small></div></div>
        <div><i className="manual" /><div><strong>Ручная отметка</strong><small>Табельный код или ручное значение без соответствующего отчёта.</small></div></div>
        <div><i className="idle" /><div><strong>Расхождение ОПР</strong><small>Для сотрудника ОПР табель отличается от сохранённого отчёта. Для остальных типов сотрудников это не считается ошибкой.</small></div></div>
        <div><i className="published-report-without-hours" /><div><strong>Подтверждённый отчёт</strong><small>Точка отмечает отчёт, по которому часы заполняются вручную.</small></div></div>
      </div></div>
      <div className="equipment-reference-section"><h3>Табельные коды</h3><p>Отработанные часы: от 1 до 10. Очистка ручной отметки возвращает значение из отчёта.</p><div className="equipment-reference-codes">{PERSONNEL_TIMESHEET_CODES.map((code) => <div key={code.value}><strong>{code.value}</strong><span>{code.label}</span></div>)}</div></div>
      <footer><button type="button" onClick={() => setCodesOpen(false)}>Понятно</button></footer>
    </section></div>}

    {payload?.canEdit && editor && editingEmployee && <TimesheetCellPopover className="timesheet-mark-popover" anchor={editor.anchor} width={300} ariaLabel={`Выбор отметки: ${editingEmployee.fullName}, ${dateLabel(editor.workDate)}`} onClose={() => { if (!savingMark) closeEditorAndRestoreGridFocus(); }}>
      <TimesheetMarkList
        value={String(editingMark?.code ?? editingMark?.hours ?? "")}
        canReset={Boolean(editingMark && payload?.canDelete)}
        canWrite={Boolean(editingMark ? payload?.canUpdate : payload?.canCreate)}
        disabled={savingMark}
        onClose={closeEditorAndRestoreGridFocus}
        onChoose={(value) => void saveMark(value === "", value)}
      />
      {editorError && <div className="timesheet-inline-error">{editorError}</div>}
    </TimesheetCellPopover>}
  </section></TimesheetFiltersProvider>;
}
