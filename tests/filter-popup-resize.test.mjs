import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { makeFilterPopupResizable, constrainResizedFilterPopup } from "../app/filterPopupResize.ts";

// The browser owns resizing. Simulate its inline style writes, then exercise
// the real adapter without a custom drag algorithm, browser or database.
class Events {
  listeners = new Map();
  addEventListener(name, callback, capture = false) {
    capture = typeof capture === "object" ? Boolean(capture.capture) : capture;
    const key = `${name}:${capture}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key).add(callback);
  }
  removeEventListener(name, callback, capture = false) {
    capture = typeof capture === "object" ? Boolean(capture.capture) : capture;
    this.listeners.get(`${name}:${capture}`)?.delete(callback);
  }
  emit(name, changes = {}, capture = true) {
    const event = { type: name, target: this, currentTarget: this, button: 0, isPrimary: true, pointerId: 3, clientX: 0, clientY: 0,
      defaultPrevented: false, propagationStopped: false, ...changes,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; } };
    for (const callback of [...this.listeners.get(`${name}:${capture}`) ?? []]) callback(event);
    return event;
  }
  get listenerCount() { return [...this.listeners.values()].reduce((count, listeners) => count + listeners.size, 0); }
}

function harness({ initial = { left: 80, top: 100, width: 334, height: 390 }, viewport = { innerWidth: 1000, innerHeight: 800 }, title = null, condition = false, anchor: anchorRect = null } = {}) {
  const observers = [], frames = new Map(), canceledFrames = [];
  let nextFrame = 0;
  const flush = () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(); } };
  class Observer {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.disconnected = true; }
    flush() { if (!this.disconnected) this.callback([{ target: this.target, attributeName: "style" }]); }
  }
  const view = Object.assign(new Events(), viewport, {
    MutationObserver: Observer, MouseEvent: class { constructor(type) { this.type = type; } },
    requestAnimationFrame(callback) { const id = ++nextFrame; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { canceledFrames.push(id); frames.delete(id); },
  });
  const search = { value: "Стык", checkedValues: ["ОП1/1", "ОП1/2"] };
  const doc = Object.assign(new Events(), { defaultView: view, activeElement: search });
  const anchor = anchorRect ? { isConnected: true, rect: { ...anchorRect }, getBoundingClientRect() {
    return { ...this.rect, width: 24, height: this.rect.bottom - this.rect.top, right: this.rect.left + 24 };
  } } : null;
  const popup = Object.assign(new Events(), { ownerDocument: doc, children: [], attrs: {}, classes: new Set(), initial });
  const panel = condition ? { dispatched: [], dispatchEvent(event) { this.dispatched.push(event.type); } } : null;
  if (panel) popup.children.push(panel);
  popup.matches = selector => selector === ".ag-filter-menu" && !condition;
  popup.querySelector = selector => selector === ".ag-filter-body-wrapper" ? panel : null;
  popup.style = { width: "", height: "", getPropertyValue(name) { return this[name] ?? ""; }, setProperty(name, value) { this[name] = value; }, removeProperty(name) { delete this[name]; } };
  popup.classList = { add: (...names) => names.forEach(name => popup.classes.add(name)), remove: (...names) => names.forEach(name => popup.classes.delete(name)), contains: name => popup.classes.has(name) };
  popup.getAttribute = name => popup.attrs[name] ?? null;
  popup.setAttribute = (name, value) => { popup.attrs[name] = value; };
  popup.removeAttribute = name => { delete popup.attrs[name]; };
  Object.defineProperty(popup, "title", { get: () => popup.attrs.title ?? "", set: value => { popup.attrs.title = value; } });
  if (title !== null) popup.setAttribute("title", title);
  popup.getBoundingClientRect = () => {
    const rect = Object.fromEntries(Object.entries(popup.initial).map(([key, value]) => [key, Number.parseFloat(popup.style[key]) || value]));
    return { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height };
  };
  const cleanup = makeFilterPopupResizable(popup, anchor);
  const rect = () => { const { left, top, width, height } = popup.getBoundingClientRect(); return { left, top, width, height }; };
  const corner = overrides => { const { right, bottom } = popup.getBoundingClientRect(); return popup.emit("pointerdown", { clientX: right - 3, clientY: bottom - 3, ...overrides }); };
  const browserSize = (width, height, observe = true) => {
    popup.style.width = `${width}px`; popup.style.height = `${height}px`;
    if (observe) { observers[0].flush(); flush(); }
  };
  const finish = (name = "pointerup") => { view.emit(name, {}, true); view.emit(name, {}, false); flush(); };
  return { popup, panel, view, doc, search, anchor, observers, frames, canceledFrames, flush, cleanup, rect, corner, browserSize, finish };
}

test("native resize uses CSS both without custom grip, drag service or keyboard handler", async () => {
  const ui = harness();
  assert.equal(constrainResizedFilterPopup(ui.popup), false);
  assert.deepEqual(ui.rect(), { left: 80, top: 100, width: 334, height: 390 });
  assert.equal(ui.popup.style["--filter-popup-min-width"], "260px");
  assert.equal(ui.popup.style["--filter-popup-min-height"], "220px");
  assert.match(ui.popup.title, /Потяните за край или угол/);
  assert.equal(ui.popup.children.length, 0);
  assert.deepEqual([...ui.popup.listeners.keys()], ["mouseenter:false", "pointerdown:true"]);
  assert.equal(ui.doc.activeElement, ui.search);
  assert.deepEqual(ui.observers[0].options, { attributes: true, attributeFilter: ["style"] });
  const css = await readFile(new URL("../app/filterPopupResize.css", import.meta.url), "utf8");
  assert.match(css, /\.ag-popup-child\.resizable-filter-popup\s*\{[^}]*resize:\s*both;/);
  assert.doesNotMatch(css, /filter-popup-resize-handle/);
  ui.cleanup();
});

test("only lower-right corner preparation releases the anchored cap without preventing native input", () => {
  const ui = harness();
  for (const changes of [
    { clientX: 200, clientY: 250 }, { clientX: 413, clientY: 250 }, { clientX: 200, clientY: 489 },
    { clientX: 413, clientY: 489, button: 2 }, { clientX: 413, clientY: 489, isPrimary: false },
  ]) {
    const event = ui.popup.emit("pointerdown", changes);
    assert.equal(event.defaultPrevented, false);
    assert.equal(event.propagationStopped, false);
    assert.equal(constrainResizedFilterPopup(ui.popup), false);
  }
  const event = ui.corner();
  assert.equal(event.defaultPrevented, false);
  assert.equal(event.propagationStopped, false);
  assert.equal(ui.popup.style.maxHeight, "776px");
  assert.equal(ui.popup.classList.contains("filter-popup-manually-sized"), true);
  assert.deepEqual(ui.rect(), { left: 80, top: 100, width: 334, height: 390 });
  ui.cleanup();
});

test("native style changes grow and shrink the window while retaining search, selection and focus", () => {
  const ui = harness(), criteria = structuredClone(ui.search);
  ui.corner();
  ui.browserSize(584, 570);
  assert.deepEqual(ui.rect(), { left: 80, top: 100, width: 584, height: 570 });
  ui.browserSize(280, 240);
  assert.deepEqual(ui.rect(), { left: 80, top: 100, width: 280, height: 240 });
  assert.equal(ui.doc.activeElement, ui.search);
  assert.deepEqual(ui.search, criteria);
  ui.cleanup();
});

test("AG positioning adopts native dimensions before the MutationObserver callback", () => {
  const ui = harness();
  ui.browserSize(520, 470, false);
  assert.equal(constrainResizedFilterPopup(ui.popup), true);
  assert.deepEqual(ui.rect(), { left: 80, top: 100, width: 520, height: 470 });
  ui.observers[0].flush();
  ui.flush();
  assert.deepEqual(ui.rect(), { left: 80, top: 100, width: 520, height: 470 });
  ui.cleanup();
});

test("automatic width-only positioning does not claim the window as manually resized", () => {
  const ui = harness();
  ui.popup.style.width = "334px";
  ui.observers[0].flush();
  ui.flush();
  assert.equal(constrainResizedFilterPopup(ui.popup), false);
  assert.equal(ui.popup.classList.contains("filter-popup-manually-sized"), false);
  assert.equal(ui.popup.style.height, "");
  ui.cleanup();
});

test("shrinking an above-trigger popup reattaches its bottom edge on native gesture completion", () => {
  const ui = harness({ initial: { left: 451, top: 104, width: 334, height: 380 }, anchor: { left: 451, top: 490, bottom: 514 } });
  const criteria = structuredClone(ui.search);
  ui.corner();
  ui.browserSize(280, 220);
  assert.deepEqual(ui.rect(), { left: 451, top: 104, width: 280, height: 220 }, "native resizing retains its original corner geometry until release");
  ui.finish();
  assert.deepEqual(ui.rect(), { left: 451, top: 264, width: 280, height: 220 });
  assert.equal(ui.anchor.rect.top - (ui.rect().top + ui.rect().height), 6);
  assert.equal(ui.doc.activeElement, ui.search);
  assert.deepEqual(ui.search, criteria, "repositioning must not recreate filter input or selection");
  // AG may queue its original placement after the native resize observer.
  Object.assign(ui.popup.style, { top: "104px", left: "12px" });
  ui.observers[0].flush();
  ui.flush();
  assert.deepEqual(ui.rect(), { left: 451, top: 264, width: 280, height: 220 });
  ui.cleanup();
});

test("native completion, AG style writes and viewport changes coalesce into a frame using the latest trigger", () => {
  const ui = harness({ initial: { left: 451, top: 104, width: 334, height: 380 }, anchor: { left: 451, top: 490, bottom: 514 } });
  ui.corner();
  ui.browserSize(280, 220, false);
  ui.view.emit("pointerup");
  assert.deepEqual(ui.rect(), { left: 451, top: 104, width: 280, height: 220 }, "release adopts the browser's final dimensions without moving during its native gesture");
  assert.equal(ui.frames.size, 1);
  Object.assign(ui.anchor.rect, { left: 500, top: 530, bottom: 554 });
  ui.observers[0].flush(); ui.observers[0].flush(); ui.view.emit("resize", {}, false);
  assert.equal(ui.frames.size, 1, "all positioning notifications share the pending animation frame");
  assert.equal(ui.rect().top, 104, "observer delivery must not synchronously change layout");
  ui.flush();
  assert.deepEqual(ui.rect(), { left: 500, top: 304, width: 280, height: 220 });
  assert.equal(ui.frames.size, 0);
  Object.assign(ui.popup.style, { left: "12px", top: "104px" });
  ui.observers[0].flush();
  Object.assign(ui.anchor.rect, { left: 600, top: 550, bottom: 574 });
  ui.observers[0].flush(); ui.view.emit("resize", {}, false);
  assert.equal(ui.frames.size, 1);
  assert.equal(ui.rect().left, 12);
  ui.flush();
  assert.deepEqual(ui.rect(), { left: 600, top: 324, width: 280, height: 220 }, "late AG placement cannot detach the popup from its live trigger");
  ui.cleanup();
});

test("cleanup cancels a pending positioning frame before it can rewrite a disposed popup", () => {
  const ui = harness({ initial: { left: 451, top: 104, width: 334, height: 380 }, anchor: { left: 451, top: 490, bottom: 514 } });
  ui.corner(); ui.browserSize(280, 220, false); ui.view.emit("pointerup");
  const [frame] = ui.frames.keys();
  assert.equal(ui.frames.size, 1);
  ui.cleanup();
  assert.deepEqual(ui.canceledFrames, [frame]);
  assert.equal(ui.frames.size, 0);
  Object.assign(ui.anchor.rect, { left: 600, top: 550, bottom: 574 });
  const previous = ui.rect();
  ui.flush(); ui.observers[0].flush(); ui.view.emit("resize", {}, false);
  assert.deepEqual(ui.rect(), previous);
  assert.equal(ui.frames.size, 0);
  assert.equal(ui.view.listenerCount, 0);
});

test("below-trigger resizing and subsequent scrolling use the live trigger without losing chosen dimensions", () => {
  const ui = harness({ initial: { left: 80, top: 130, width: 334, height: 390 }, anchor: { left: 80, top: 100, bottom: 124 } });
  ui.corner(); ui.browserSize(280, 240); ui.finish();
  assert.deepEqual(ui.rect(), { left: 80, top: 130, width: 280, height: 240 });
  Object.assign(ui.anchor.rect, { left: 180, top: 180, bottom: 204 });
  constrainResizedFilterPopup(ui.popup);
  assert.deepEqual(ui.rect(), { left: 180, top: 210, width: 280, height: 240 });
  Object.assign(ui.anchor.rect, { left: 970, top: 180, bottom: 204 });
  constrainResizedFilterPopup(ui.popup);
  assert.deepEqual(ui.rect(), { left: 708, top: 210, width: 280, height: 240 });
  ui.cleanup();
});

test("a native-table anchor remains registered when its inner filter hook has no AG header anchor", () => {
  const ui = harness({ initial: { left: 80, top: 130, width: 334, height: 390 }, anchor: { left: 80, top: 100, bottom: 124 } });
  ui.corner(); ui.browserSize(300, 240); ui.finish();
  Object.assign(ui.anchor.rect, { left: 200, top: 180, bottom: 204 });
  assert.equal(constrainResizedFilterPopup(ui.popup, null), true);
  assert.deepEqual(ui.rect(), { left: 200, top: 210, width: 300, height: 240 });
  const replacement = { isConnected: true, getBoundingClientRect: () => ({ left: 250, top: 260, bottom: 284 }) };
  constrainResizedFilterPopup(ui.popup, replacement);
  assert.deepEqual(ui.rect(), { left: 250, top: 290, width: 300, height: 240 });
  ui.cleanup();
});

test("an anchored chosen size fits its side in a smaller viewport and restores on expansion", () => {
  const ui = harness({ initial: { left: 80, top: 130, width: 334, height: 390 }, viewport: { innerWidth: 1000, innerHeight: 1000 }, anchor: { left: 80, top: 100, bottom: 124 } });
  ui.corner(); ui.browserSize(584, 570); ui.finish();
  assert.deepEqual(ui.rect(), { left: 80, top: 130, width: 584, height: 570 });
  Object.assign(ui.view, { innerWidth: 420, innerHeight: 500 });
  ui.view.emit("resize", {}, false);
  ui.flush();
  assert.deepEqual(ui.rect(), { left: 12, top: 130, width: 396, height: 358 });
  ui.observers[0].flush();
  ui.flush();
  Object.assign(ui.view, { innerWidth: 1000, innerHeight: 1000 });
  ui.view.emit("resize", {}, false);
  ui.flush();
  assert.deepEqual(ui.rect(), { left: 80, top: 130, width: 584, height: 570 });
  ui.cleanup();
});

test("all native gesture completion paths reattach once, and cleanup removes those global listeners", () => {
  for (const event of ["pointerup", "mouseup", "pointercancel", "blur"]) {
    const ui = harness({ initial: { left: 451, top: 104, width: 334, height: 380 }, anchor: { left: 451, top: 490, bottom: 514 } });
    ui.corner(); ui.browserSize(280, 220); ui.finish(event);
    assert.equal(ui.anchor.rect.top - (ui.rect().top + ui.rect().height), 6, event);
    ui.cleanup();
    const previous = ui.rect();
    Object.assign(ui.anchor.rect, { top: 550, bottom: 574 });
    ui.finish(); ui.view.emit("resize", {}, false);
    assert.deepEqual(ui.rect(), previous, `${event}: disposed popup no longer moves`);
    assert.equal(ui.view.listenerCount, 0);
    assert.equal(ui.doc.listenerCount, 0);
  }
});

test("native dimensions fit the viewport and retain the chosen size after shrinking and restoring it", () => {
  const ui = harness();
  ui.browserSize(584, 570);
  const chosen = ui.rect();
  Object.assign(ui.view, { innerWidth: 360, innerHeight: 300 });
  ui.view.emit("resize", {}, false);
  ui.flush();
  assert.deepEqual(ui.rect(), { left: 12, top: 12, width: 336, height: 276 });
  ui.observers[0].flush();
  ui.flush();
  Object.assign(ui.view, { innerWidth: 1000, innerHeight: 800 });
  ui.view.emit("resize", {}, false);
  ui.flush();
  assert.deepEqual(ui.rect(), chosen);
  ui.browserSize(4000, 4000);
  assert.deepEqual(ui.rect(), { left: 12, top: 12, width: 976, height: 776 });
  ui.cleanup();
});

test("late React content mounting cannot leave a two-pixel minimum on the resized popup", () => {
  const ui = harness({ initial: { left: 80, top: 100, width: 2, height: 2 } });
  assert.equal(ui.popup.style["--filter-popup-min-width"], "260px");
  assert.equal(ui.popup.style["--filter-popup-min-height"], "220px");
  ui.popup.initial = { left: 80, top: 100, width: 334, height: 400 };
  ui.corner();
  assert.equal(ui.popup.style["--filter-popup-min-width"], "260px");
  assert.equal(ui.popup.style["--filter-popup-min-height"], "220px");
  assert.deepEqual(ui.rect(), { left: 80, top: 100, width: 334, height: 400 });
  ui.cleanup();
});

test("small condition windows can widen without extra height or a custom submenu grip", () => {
  const ui = harness({ initial: { left: 80, top: 100, width: 224, height: 82 }, condition: true });
  ui.corner();
  assert.equal(ui.popup.style["--filter-popup-min-width"], "224px");
  assert.equal(ui.popup.style["--filter-popup-min-height"], "82px");
  ui.browserSize(370, 82);
  assert.deepEqual(ui.rect(), { left: 80, top: 100, width: 370, height: 82 });
  assert.equal(ui.popup.children.length, 1, "only the pre-existing AG condition panel remains");
  ui.popup.emit("mouseenter", {}, false);
  assert.deepEqual(ui.panel.dispatched, ["mouseenter"], "hovering the native outer corner preserves AG's existing submenu hover guard");
  ui.cleanup();
  ui.popup.emit("mouseenter", {}, false);
  assert.deepEqual(ui.panel.dispatched, ["mouseenter"], "cleanup also removes the hover bridge");
});

test("cleanup removes observers, listeners, CSS minimums and manual state, and restores the title", () => {
  for (const title of [null, "Существующая подсказка"]) {
    const ui = harness({ title });
    ui.browserSize(400, 450);
    ui.cleanup();
    assert.equal(ui.observers[0].disconnected, true);
    assert.equal(ui.popup.listenerCount, 0);
    assert.equal(ui.view.listenerCount, 0);
    assert.equal(ui.popup.classList.contains("resizable-filter-popup"), false);
    assert.equal(ui.popup.classList.contains("filter-popup-manually-sized"), false);
    assert.equal(ui.popup.style["--filter-popup-min-width"], undefined);
    assert.equal(ui.popup.style["--filter-popup-min-height"], undefined);
    assert.equal(ui.popup.style["--filter-popup-available-height"], undefined);
    assert.equal(ui.popup.getAttribute("title"), title);
    assert.equal(constrainResizedFilterPopup(ui.popup), false);
  }
});
