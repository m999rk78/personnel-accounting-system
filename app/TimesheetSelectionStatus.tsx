"use client";

import { formatTimesheetHours } from "./timesheetFormatting";
import "./timesheetSelectionStatus.css";

/** Reuse the existing totals label: no extra row or viewport space is needed. */
export function TimesheetSelectionStatus({ summary }: { summary: { sum: number; count: number } | null }) {
  const hours = summary ? formatTimesheetHours(Number(summary.sum.toPrecision(15))) : "";
  return <span className="timesheet-selection-status">
    {summary ? <output aria-label="Сумма выделенных часов" aria-live="polite" aria-atomic="true"
      title={`Сумма выделенных часов: ${hours} ч. Ячеек: ${formatTimesheetHours(summary.count)}`}>
        <span className="timesheet-selection-caption">Сумма: </span><strong>{hours}<span className="timesheet-selection-unit"> ч</span></strong>
      </output> : "Итого по дням"}
  </span>;
}
