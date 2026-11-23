type PopupGeometry = {
  anchor: { top: number; bottom: number; left: number };
  width: number;
  height: number;
  preferredHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  fitContent?: boolean;
  preferredSide?: "above" | "below";
};

/** Constrain the list on one side of its button, keeping the button clickable. */
export function gridFilterPopupGeometry({ anchor, width, height, preferredHeight, viewportWidth, viewportHeight, fitContent = false, preferredSide }: PopupGeometry) {
  const margin = 12, gap = 6;
  const below = Math.max(0, viewportHeight - anchor.bottom - margin - gap);
  const above = Math.max(0, anchor.top - margin - gap);
  const preferred = Math.max(0, Math.min(preferredHeight, viewportHeight - margin * 2));
  const requiredHeight = fitContent ? Math.min(height, preferred) : preferred;
  const placeBelow = preferredSide === "above"
    ? above < requiredHeight && (below >= requiredHeight || below > above)
    : preferredSide === "below"
      ? below >= requiredHeight || above < requiredHeight && below >= above
      : below >= requiredHeight || below >= above;
  const maxHeight = Math.floor(Math.min(preferred, placeBelow ? below : above));
  const visibleHeight = Math.min(height, maxHeight);
  const top = placeBelow ? anchor.bottom + gap : anchor.top - visibleHeight - gap;
  return {
    left: Math.round(Math.max(margin, Math.min(anchor.left, viewportWidth - width - margin))),
    top: Math.round(Math.max(margin, Math.min(top, viewportHeight - visibleHeight - margin))),
    maxHeight,
  };
}
