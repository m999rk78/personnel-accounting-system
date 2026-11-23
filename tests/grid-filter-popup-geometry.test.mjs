import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { columnFilterVisibility } from "../app/columnFilterToggle.ts";
import { gridFilterPopupGeometry } from "../app/gridFilterPopupGeometry.ts";

const geometry = changes => gridFilterPopupGeometry({ anchor: { top: 307, bottom: 331, left: 451 }, width: 334, height: 395, preferredHeight: 540, viewportWidth: 1000, viewportHeight: 720, ...changes });
test("a tall filter in the middle of a short viewport shrinks below its trigger instead of covering it", () => {
  const result = geometry();
  assert.deepEqual(result, { left: 451, top: 337, maxHeight: 371 });
  assert.ok(result.top > 331);
  assert.ok(result.top + Math.min(395, result.maxHeight) <= 708);
});

test("lower triggers use the space above; horizontal clamping and growth retain a reachable trigger", () => {
  const result = geometry({ anchor: { top: 610, bottom: 634, left: 970 } });
  assert.deepEqual(result, { left: 654, top: 209, maxHeight: 540 });
  assert.ok(result.top + 395 < 610);
  assert.deepEqual(geometry({ viewportWidth: 360, width: 334, viewportHeight: 1000 }), { left: 14, top: 337, maxHeight: 540 });
  // Expanding the state checklist may increase the content height, but not
  // move its upper edge over the column's filter button.
  assert.deepEqual(geometry({ height: 620 }), { left: 451, top: 337, maxHeight: 371 });
});

test("a compact filter fits below by its actual content and can grow after clearing a search", () => {
  const options = { anchor: { top: 460, bottom: 484, left: 100 }, preferredHeight: 380, fitContent: true };
  const compact = geometry({ ...options, height: 166 });
  assert.equal(compact.top, 490);
  assert.equal(compact.maxHeight, 218, "available space stays available to newly matching values");
  const expanded = geometry({ ...options, height: 350 });
  assert.equal(expanded.top, 104);
  assert.equal(expanded.maxHeight, 380);
  assert.ok(expanded.top + 350 < options.anchor.top);
});

test("a resized popup retains its original side while it fits, then chooses an available side", () => {
  const options = { anchor: { top: 490, bottom: 514, left: 451 }, width: 280, height: 220,
    preferredHeight: 220, viewportWidth: 1000, viewportHeight: 800, fitContent: true, preferredSide: "above" };
  const above = gridFilterPopupGeometry(options);
  assert.equal(above.top, 264);
  assert.equal(options.anchor.top - above.top - options.height, 6, "shrinking must close the old gap above the trigger");
  const below = gridFilterPopupGeometry({ ...options, anchor: { top: 100, bottom: 124, left: 451 } });
  assert.equal(below.top, 130, "scrolling near the top can switch to the side with sufficient room");
  const constrained = gridFilterPopupGeometry({ ...options, height: 600, preferredHeight: 600 });
  assert.equal(constrained.top, 12);
  assert.equal(constrained.maxHeight, 472);
});

test("a trigger moved outside the viewport cannot leave its resized popup offscreen", () => {
  for (const anchor of [{ top: -100, bottom: -76, left: -100 }, { top: 900, bottom: 924, left: 1100 }]) {
    const result = geometry({ anchor, height: 220, preferredHeight: 220, viewportHeight: 800, fitContent: true, preferredSide: "above" });
    assert.ok(result.top >= 12);
    assert.ok(result.top + Math.min(220, result.maxHeight) <= 788);
    assert.ok(result.left >= 12);
    assert.ok(result.left + 334 <= 988);
  }
});

const source = ts.createSourceFile("useGridFilterPopup.ts", await readFile(new URL("../app/useGridFilterPopup.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const hook = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "useGridFilterPopup");
assert.ok(hook);
const implementation = ts.transpileModule(hook.getText(source).replace(/^export\s+/, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test("the actual popup hook restores anchored placement after AG positioning, resize and page scroll, with cleanup", () => {
  const frames = new Map(), events = new Map(), observers = [], effects = [];
  const manualCalls = [];
  let manuallyResized = false;
  let nextFrame = 0;
  class FakeNode {}
  const anchor = new FakeNode(), header = new FakeNode(), grid = new FakeNode();
  const anchorRect = { top: 307, bottom: 331, left: 451 };
  Object.assign(anchor, { isConnected: true, getBoundingClientRect: () => ({ ...anchorRect }),
    closest: selector => selector === "[role='columnheader'], th" ? header : selector === "[role='grid'], [role='application']" ? grid : null });
  const popup = new FakeNode();
  Object.assign(popup, {
    isConnected: true,
    style: { top: "313px", left: "451px", visibility: "", maxHeight: "", position: "fixed" },
    getBoundingClientRect() { return { top: Number.parseFloat(this.style.top), left: Number.parseFloat(this.style.left), width: 334, height: Math.min(395, Number.parseFloat(this.style.maxHeight) || 540) }; },
    contains: target => target === popup,
  });
  const window = {
    innerWidth: 1000, innerHeight: 720,
    addEventListener(name, callback) { events.set(name, callback); },
    removeEventListener(name, callback) { if (events.get(name) === callback) events.delete(name); },
  };
  class Observer {
    constructor(callback) { this.callback = callback; this.targets = []; this.observations = []; this.disconnected = false; observers.push(this); }
    observe(target, options) { this.targets.push(target); this.observations.push({ target, options }); }
    disconnect() { this.disconnected = true; }
  }
  const api = { isDestroyed: () => false, addEventListener() {}, removeEventListener() {} };
  columnFilterVisibility(api).setAnchor("fullName", anchor);
  const environment = {
    useRef: initial => ({ current: initial }), useCallback: callback => callback, useEffect: effect => { effects.push(effect); },
    columnFilterVisibility, gridFilterPopupGeometry,
    constrainResizedFilterPopup: (target, liveAnchor) => {
      if (!manuallyResized) return false;
      manualCalls.push({ target, liveAnchor });
      Object.assign(target.style, { top: "400px", left: "68px" });
      return true;
    }, window, Node: FakeNode,
    getComputedStyle: () => ({ maxHeight: "540px" }), ResizeObserver: Observer, MutationObserver: Observer,
    requestAnimationFrame(callback) { const id = ++nextFrame; frames.set(id, callback); return id; }, cancelAnimationFrame(id) { frames.delete(id); },
  };
  const usePopup = new Function(...Object.keys(environment), `${implementation}; return useGridFilterPopup;`)(...Object.values(environment));
  const result = usePopup({ api, column: { getColId: () => "fullName" } });
  result.root.current = { closest: () => popup };
  const dispose = effects.map(effect => effect());
  const flush = () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(); } };
  result.attach();
  assert.equal(popup.style.visibility, "hidden"); flush();
  assert.equal(popup.style.top, "337px"); assert.equal(popup.style.maxHeight, "371px");
  assert.ok(observers[0].targets.includes(anchor), "button size changes are observed too");
  assert.ok(observers[0].targets.includes(header), "column resizing can move a fixed-size button");
  assert.ok(observers[0].targets.includes(grid), "grid resizing can move the column without resizing its button");
  assert.ok(observers[1].observations.some(item => item.target === header && item.options.attributes && item.options.attributeFilter.includes("style")), "AG header offset changes need observation even when its width is unchanged");
  popup.style.top = "313px"; observers[1].callback(); flush();
  assert.equal(popup.style.top, "337px", "AG's late clamp must not cover the trigger");
  window.innerHeight = 480; events.get("resize")(); flush();
  assert.equal(popup.style.top, "12px"); assert.equal(popup.style.maxHeight, "289px");
  assert.ok(popup.getBoundingClientRect().top + popup.getBoundingClientRect().height < 307);
  window.innerHeight = 1000; events.get("scroll")({ target: anchor }); flush();
  assert.equal(popup.style.top, "337px"); assert.equal(popup.style.maxHeight, "540px", "a larger viewport restores list space");
  events.get("scroll")({ target: popup }); assert.equal(frames.size, 0, "list scrolling does not schedule page positioning");
  anchorRect.left = 580;
  observers[1].callback([{ target: header, attributeName: "style" }]);
  assert.equal(popup.style.left, "451px", "header positioning is deferred out of observer delivery");
  assert.equal(frames.size, 1);
  observers[0].callback([{ target: grid }]);
  assert.equal(frames.size, 1, "ancestor resize and position-only mutations share the same frame");
  flush();
  assert.equal(popup.style.left, "580px", "a same-size header moving after another column resizes keeps its popup attached");
  manuallyResized = true;
  Object.assign(popup.style, { top: "90px", left: "70px", width: "600px", height: "480px", maxHeight: "976px" });
  observers[0].callback(); flush();
  assert.deepEqual(manualCalls, [{ target: popup, liveAnchor: anchor }], "the adapter receives the live trigger before ordinary anchored placement can override its chosen size");
  assert.equal(popup.style.top, "400px", "the hook leaves manual anchoring to the shared adapter");
  assert.equal(popup.style.left, "68px");
  assert.equal(popup.style.width, "600px");
  assert.equal(popup.style.height, "480px");
  assert.equal(popup.style.maxHeight, "976px", "anchored height limits must not overwrite manual limits");
  dispose.forEach(cleanup => cleanup?.());
  assert.ok(observers.every(observer => observer.disconnected)); assert.equal(events.size, 0); assert.equal(frames.size, 0);
});
