"use client";

import { useCallback, useEffect, useRef } from "react";
import type { Column, GridApi } from "ag-grid-community";
import { columnFilterVisibility } from "./columnFilterToggle";
import { gridFilterPopupGeometry } from "./gridFilterPopupGeometry";
import { constrainResizedFilterPopup } from "./filterPopupResize";

/** Keep Apply/Cancel reachable as an AG filter grows or its conditions expand. */
export function useGridFilterPopup<T extends HTMLElement>(context?: { api: GridApi; column: Column }) {
  const root = useRef<T>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const api = context?.api, columnId = context?.column.getColId();
  const attach = useCallback(() => {
    cleanup.current?.();
    const popup = root.current?.closest<HTMLElement>(".ag-filter-menu");
    if (!popup) return;
    popup.style.visibility = "hidden";
    const anchor = api && columnId ? columnFilterVisibility(api).getAnchor(columnId) : null;
    const computedHeight = Number.parseFloat(getComputedStyle(popup).maxHeight);
    const preferredHeight = Number.isFinite(computedHeight) ? computedHeight : 700;
    const fitContent = Boolean(popup.querySelector?.(".grid-checklist-filter-heading-compact"));
    let frame = 0;
    const constrain = () => {
      frame = 0;
      if (!popup.isConnected) return;
      if (constrainResizedFilterPopup(popup, anchor?.isConnected ? anchor : undefined)) return;
      let rect = popup.getBoundingClientRect();
      let top: number, left: number;
      if (anchor?.isConnected) {
        const geometry = () => gridFilterPopupGeometry({ anchor: anchor.getBoundingClientRect(), width: rect.width, height: rect.height, preferredHeight, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, fitContent });
        const maxHeight = `${geometry().maxHeight}px`;
        if (popup.style.position !== "fixed") popup.style.position = "fixed";
        if (popup.style.maxHeight !== maxHeight) popup.style.maxHeight = maxHeight;
        rect = popup.getBoundingClientRect();
        ({ top, left } = geometry());
      } else {
        // Native timesheet headers have their own public postProcessPopup
        // anchor; leave that placement and height intact when already in view.
        top = Math.max(12, Math.min(rect.top, window.innerHeight - rect.height - 12));
        left = Math.max(12, Math.min(rect.left, window.innerWidth - rect.width - 12));
      }
      if (Math.abs(rect.top - top) > .5) popup.style.top = `${top}px`;
      if (Math.abs(rect.left - left) > .5) popup.style.left = `${left}px`;
      if (popup.style.visibility !== "visible") popup.style.visibility = "visible";
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(constrain); };
    const resize = new ResizeObserver(schedule);
    resize.observe(popup);
    // AG changes a header's inline offset even when its own width stays fixed.
    const positioning = new MutationObserver(schedule);
    positioning.observe(popup, { attributes: true, attributeFilter: ["style"] });
    if (anchor) {
      resize.observe(anchor);
      // A fixed-size filter button can move when its column or grid is resized.
      // Its own ResizeObserver does not report that position-only change.
      const header = anchor.closest?.("[role='columnheader'], th");
      const table = anchor.closest?.("[role='grid'], [role='application']");
      if (header) {
        resize.observe(header);
        positioning.observe(header, { attributes: true, attributeFilter: ["style"] });
      }
      if (table && table !== header) resize.observe(table);
    }
    // AG Grid may reposition after rendering a new condition or value list.
    window.addEventListener("resize", schedule);
    const scroll = (event: Event) => { if (!(event.target instanceof Node) || !popup.contains(event.target)) schedule(); };
    window.addEventListener("scroll", scroll, true);
    schedule();
    cleanup.current = () => { cancelAnimationFrame(frame); resize.disconnect(); positioning.disconnect(); window.removeEventListener("resize", schedule); window.removeEventListener("scroll", scroll, true); };
  }, [api, columnId]);
  useEffect(() => () => cleanup.current?.(), []);
  return { root, attach };
}
