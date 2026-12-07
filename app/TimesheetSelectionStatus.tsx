"use client";

import { formatTimesheetHours } from "./timesheetFormatting";
import "./timesheetSelectionStatus.css";

/** Reuse the existing totals label: no extra row or viewport space is needed. */
export function TimesheetSelectionStatus({ summary }: { summary: { sum: number; count: number } | null }) {
  return <span className="timesheet-selection-status">
    {summary ? <output aria-label="Сумма выделенных часов" aria-live="polite" aria-atomic="true"
      title={`Сумма выделенных часов. Ячеек: ${formatTimesheetHours(summary.count)}`}>
        Сумма: <strong>{formatTimesheetHours(Number(summary.sum.toPrecision(15)))} ч</strong>
      </output> : "Итого по дням"}
  </span>;
}
