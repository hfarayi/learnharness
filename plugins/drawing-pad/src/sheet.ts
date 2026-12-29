import type { PluginButtonProps, PluginFrontendContext, PluginSessionViewInput, PluginWidgetHandle } from "learnharness-plugin-api";
import { captureBackground } from "./capture.ts";
import { frame } from "./abort.ts";
import { PEN, ERASER, HAND, UNDO, ZOOM_OUT, ZOOM_IN } from "./icons.ts";
import { referenceFor, mountReference } from "./reference.ts";
import { referenceBounds, viewOrigin } from "./geometry.ts";
import { paintSegment, paintStroke, paintStrokes, strokeBounds, visibleStrokes, visibleUnderEraser, type Point, type Stroke } from "./strokes.ts";
import type { PublishReason, SessionSheet, Sheets } from "./state.ts";
import { appPalette } from "./theme.ts";

export interface LiveInk {
  start(tool: "pen" | "eraser", point: Point): number;
  points(start: number, points: Point[]): void;
  undo(): void;
  clear(): void;
}
export interface MountedSheet {
  flush(): void;
  dispose(): void;
  canUseEditingShortcuts(): boolean;
  canUndo(): boolean;
  undo(): void;
  togglePenEraser(): void;
  selectHand(): void;
  setLive(link?: LiveInk, size?: { width: number; height: number }): void;
  viewportSize(): { width: number; height: number };
}
export function mountSheet(container: HTMLElement, ctx: { ui: Pick<PluginFrontendContext["ui"], "mountButton" | "mountMarkdown"> }, sheets: Sheets, state: SessionSheet,
  input: PluginSessionViewInput | undefined, signal: AbortSignal, pair?: () => void, cameraTools = false): MountedSheet {
  const root = document.createElement("div"); root.className = "drawing-pad-root";
  const toolbar = document.createElement("div"); toolbar.className = "drawing-pad-tools";
  toolbar.setAttribute("role", "group");
  const viewport = document.createElement("div"); viewport.className = "drawing-pad-viewport";
  viewport.tabIndex = -1; viewport.dataset.pluginInitialFocus = "";
  viewport.setAttribute("role", "group"); viewport.setAttribute("aria-label", "Drawing sheet");
  const paper = document.createElement("div"); paper.className = "drawing-pad-paper";
  const background = document.createElement("img"); background.alt = "Frozen question reference";
  background.className = "drawing-pad-background"; background.draggable = false;
  const canvas = document.createElement("canvas"); canvas.className = "drawing-pad-ink";
  canvas.setAttribute("aria-label", "Draw with a mouse or pen. Pan with Hand, right-drag or one finger. Pinch to zoom.");
  const status = document.createElement("div"); status.className = "drawing-pad-status"; status.setAttribute("role", "status");
  paper.append(background, canvas); viewport.append(paper, status); root.append(toolbar, viewport); container.append(root);
  const buttons: PluginWidgetHandle<PluginButtonProps>[] = [];
  let disposed = false, preparing = !state.draft, active: Stroke | undefined, activeDraftId: number | undefined;
  let pointerId: number | undefined, liveStart: number | undefined;
  let pointerType: string | undefined;
  let live: LiveInk | undefined, sharedSize: { width: number; height: number } | undefined;
  let zoom = 1;
  const touches = new Map<number, { x: number; y: number }>();
  let panDrag: { x: number; y: number; pan: SessionSheet["pan"]; rightButton: boolean } | undefined;
  let preparation: AbortController | undefined, failure: string | undefined;
  // The first call fixes the context attributes. Keep this canvas CPU-backed:
  // an accelerated canvas made pan and erase frame times worse in device tests.
  let ink: CanvasRenderingContext2D | undefined;
  const inkContext = () => {
    ink ??= canvas.getContext("2d", { willReadFrequently: true }) ?? undefined;
    if (!ink) throw new Error("Could not create the drawing canvas.");
    return ink;
  };
  let view: { width: number; height: number; pixelRatio: number; scale: number; origin: { x: number; y: number } } | undefined;
  let geometry: { left: number; top: number; originX: number; originY: number; scale: number } | undefined;
  // What the canvas shows: `visible` (committed strokes, minus any under a live
  // eraser) painted for this draft, color, origin and bitmap size, plus the
  // live pen stroke `livePainted`, whose segments are drawn as they arrive.
  let painted: { draftId: number; color: string; originX: number; originY: number;
    pixelsWide: number; pixelsHigh: number; scale: number; visible: readonly Stroke[] } | undefined;
  let livePainted: Stroke | undefined;
  let inkFrame: number | undefined;
  const toolButton = (label: string, onClick: () => void, icon?: string) => {
    const target = document.createElement("span"); target.dataset.tool = label; toolbar.append(target);
    const handle = ctx.ui.mountButton(target, { label, title: label, onClick, variant: "outline", size: icon ? "icon-sm" : "sm",
      ...(icon ? { icon, iconOnly: true } : {}) }, { signal });
    buttons.push(handle); return handle;
  };
  const pen = toolButton("Pen", () => sheets.setTool(state, "pen"), PEN);
  const eraser = toolButton("Eraser", () => sheets.setTool(state, "eraser"), ERASER);
  const hand = toolButton("Hand", () => sheets.setTool(state, "hand"), HAND);
  const commitHistory = (strokes: Stroke[]) => sheets.update(state, strokes);
  const editable = () => !disposed && !signal.aborted && !preparing && !failure && !!state.draft && pointerId === undefined;
  const canUseEditingShortcuts = () => {
    if (!editable()) return false;
    const focused = document.activeElement;
    return focused instanceof HTMLElement && root.contains(focused) && !focused.isContentEditable &&
      !focused.closest('input,textarea,select,[role="textbox"],[role="combobox"]');
  };
  const canUndo = () => editable() && !!state.draft?.strokes.length;
  const canClear = () => editable() && sheets.canClear(state);
  const undoHistory = () => { if (canUndo()) { if (live) live.undo(); else sheets.undo(state); } };
  const togglePenEraser = () => { if (editable()) sheets.setTool(state, state.tool === "pen" ? "eraser" : "pen"); };
  const selectHand = () => { if (editable()) sheets.setTool(state, "hand"); };
  // Undo disables itself once the history is empty and Clear right after a
  // Clear, which drops their focus; move it to the sheet then so its shortcuts still work.
  const refocus = (action: () => void, disabled: () => boolean) => () => { action(); if (disabled()) viewport.focus({ preventScroll: true }); };
  const undo = toolButton("Undo", refocus(undoHistory, () => !canUndo()), UNDO);
  const clear = toolButton("Clear", refocus(() => { if (canClear()) { if (live) live.clear(); else sheets.clear(state); } }, () => !canClear()));
  if (pair) toolButton("Pair iPad", pair);
  if (cameraTools) {
    toolButton("Zoom out", () => zoomCenter(1 / 1.25), ZOOM_OUT);
    toolButton("Zoom in", () => zoomCenter(1.25), ZOOM_IN);
  }
  const sent = new Map<PluginWidgetHandle<PluginButtonProps>, Partial<PluginButtonProps>>();
  const setButton = (handle: PluginWidgetHandle<PluginButtonProps>, props: Pick<PluginButtonProps, "variant" | "disabled">) => {
    const last = sent.get(handle);
    if (last && last.variant === props.variant && last.disabled === props.disabled) return;
    sent.set(handle, { ...last, ...props }); handle.update(props);
  };
  const renderChrome = () => {
    if (disposed) return;
    const draft = state.draft;
    toolbar.setAttribute("aria-label", `Drawing tools. ${state.tool === "pen" ? "Pen" : state.tool === "eraser" ? "Eraser" : "Hand"} selected.`);
    setButton(pen, { variant: state.tool === "pen" ? "secondary" : "outline", disabled: preparing || !!failure });
    setButton(eraser, { variant: state.tool === "eraser" ? "secondary" : "outline", disabled: preparing || !!failure });
    setButton(hand, { variant: state.tool === "hand" ? "secondary" : "outline", disabled: preparing || !!failure });
    setButton(undo, { disabled: !canUndo() });
    setButton(clear, { disabled: !canClear() });
    canvas.style.cursor = panDrag ? "grabbing" : state.tool === "hand" ? "grab" : "default";
    status.hidden = !preparing && !failure;
    status.setAttribute("role", failure ? "alert" : "status");
    status.textContent = failure ?? (preparing ? "Preparing drawing sheet…" : "");
    paper.hidden = !draft || preparing || !!failure;
  };
  function camera(width: number, height: number) {
    const size = sharedSize ?? { width, height };
    const fit = Math.min(width / size.width, height / size.height);
    const scale = fit * zoom;
    const base = viewOrigin(size.width, size.height, { x: 0, y: 0 }, state.draft!.height);
    return { scale, origin: { x: width / 2 + (base.x - size.width / 2) * scale + state.pan.x,
      y: height / 2 + (base.y - size.height / 2) * scale + state.pan.y } };
  }
  const layout = (): boolean => {
    const draft = state.draft;
    if (disposed || !draft) return false;
    // Keep the previous raster and its ink readable until the new palette
    // is ready to replace them together.
    paper.style.backgroundColor = draft.backgroundColor;
    const width = viewport.clientWidth, height = viewport.clientHeight;
    if (!width || !height) { view = undefined; return false; }
    const { origin, scale } = camera(width, height), bounds = referenceBounds(draft.width, draft.height);
    background.hidden = !draft.background;
    if (draft.background && background.getAttribute("src") !== draft.background) background.src = draft.background;
    background.style.width = `${draft.width * scale}px`; background.style.height = `${draft.height * scale}px`;
    background.style.left = `${origin.x + bounds.x * scale}px`; background.style.top = `${origin.y + bounds.y * scale}px`;
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    const pixelsWide = Math.max(1, Math.round(width * pixelRatio)), pixelsHigh = Math.max(1, Math.round(height * pixelRatio));
    let changed = !view || view.scale !== scale || view.width !== width || view.height !== height || view.origin.x !== origin.x || view.origin.y !== origin.y;
    if (canvas.width !== pixelsWide) { canvas.width = pixelsWide; changed = true; }
    if (canvas.height !== pixelsHigh) { canvas.height = pixelsHigh; changed = true; }
    view = { width, height, pixelRatio, scale, origin };
    if (changed) geometry = undefined;
    return changed;
  };
  const inView = (stroke: Stroke) => {
    const box = strokeBounds(stroke), left = -view!.origin.x / view!.scale, top = -view!.origin.y / view!.scale;
    return box.right >= left && box.left <= left + view!.width / view!.scale && box.bottom >= top && box.top <= top + view!.height / view!.scale;
  };
  /** Bring the canvas to the current draft with the least painting: nothing
   * when it already shows the target, just the appended strokes when the
   * target extends what is shown, otherwise one full repaint. */
  const syncInk = () => {
    const draft = state.draft;
    if (disposed || !draft || !view) return;
    // A density-only monitor change need not resize the CSS content box.
    // Reconcile on ordinary input, but leave unchanged gestures incremental.
    if (view.pixelRatio !== Math.min(window.devicePixelRatio || 1, 2)) { layout(); if (!view) return; }
    const liveStroke = !live && active && activeDraftId === draft.id ? active : undefined;
    let target = visibleStrokes(draft.strokes);
    if (liveStroke?.tool === "eraser") target = visibleUnderEraser(target, liveStroke);
    const context = inkContext();
    // A lost context has no usable bitmap or world transform. Keep collecting
    // input, but never remember failed paint commands as a current display.
    if (context.isContextLost?.()) { painted = undefined; livePainted = undefined; return; }
    if (painted && painted.draftId === draft.id && painted.color === draft.color && painted.originX === view.origin.x &&
      painted.originY === view.origin.y && painted.scale === view.scale && painted.pixelsWide === canvas.width && painted.pixelsHigh === canvas.height) {
      if (target === painted.visible) return;
      const shown = painted.visible;
      let prefix = shown.length <= target.length;
      for (let i = 0; prefix && i < shown.length; i++) prefix = shown[i] === target[i];
      const appended = prefix ? target.slice(shown.length) : [];
      // Appended strokes go on top of everything shown, including the live
      // stroke, so with a live stroke on the canvas the only appendable stroke
      // is that live stroke itself (just committed, already drawn).
      if (prefix && (!livePainted || !appended.length || (appended.length === 1 && appended[0] === livePainted))) {
        for (const stroke of appended) if (stroke !== livePainted) paintStroke(context, stroke, draft.color);
        painted.visible = target;
        return;
      }
    }
    // paintStrokes leaves this transform set for incremental painting; a canvas
    // resize resets it, and always lands here through the size check above.
    paintStrokes(context, view.width / view.scale, view.height / view.scale, target.filter(inView), draft.color,
      { x: view.origin.x / view.scale, y: view.origin.y / view.scale });
    painted = { draftId: draft.id, color: draft.color, originX: view.origin.x, originY: view.origin.y,
      pixelsWide: canvas.width, pixelsHigh: canvas.height, scale: view.scale, visible: target };
    if (liveStroke?.tool === "pen") { paintStroke(context, liveStroke, draft.color); livePainted = liveStroke; }
    else livePainted = undefined;
  };
  const cancelInk = () => { if (inkFrame !== undefined) { cancelAnimationFrame(inkFrame); inkFrame = undefined; } };
  const scheduleInk = () => {
    if (disposed || inkFrame !== undefined) return;
    inkFrame = requestAnimationFrame(() => { inkFrame = undefined; layout(); syncInk(); });
  };
  /** Discrete events apply a pending frame now, so state read right after them is current. */
  const applyScheduledInk = () => { if (inkFrame !== undefined) { cancelInk(); layout(); syncInk(); } };
  const render = () => {
    if (disposed) return;
    cancelInk(); renderChrome(); layout(); syncInk();
  };
  const measure = () => {
    const rect = canvas.getBoundingClientRect(), { origin, scale } = camera(rect.width, rect.height);
    return geometry = { left: rect.left, top: rect.top, originX: origin.x, originY: origin.y, scale };
  };
  const point = (event: PointerEvent): Point => {
    const at = geometry ?? measure();
    return { x: (event.clientX - at.left - at.originX) / at.scale, y: (event.clientY - at.top - at.originY) / at.scale,
      pressure: event.pointerType === "pen" && event.pressure > 0 ? event.pressure : 0.5 };
  };
  const flush = () => {
    const stroke = active, id = activeDraftId;
    active = undefined; activeDraftId = undefined; liveStart = undefined; panDrag = undefined;
    const draft = state.draft;
    if (!live && stroke && draft && draft.id === id) commitHistory([...draft.strokes, stroke]);
    // A discarded live stroke is still on the canvas: the next sync repaints.
    else if (stroke && stroke === livePainted) painted = undefined;
    livePainted = undefined;
  };
  const start = (event: PointerEvent) => {
    if (!state.draft || state.tool === "hand") return;
    applyScheduledInk(); syncInk();
    activeDraftId = state.draft.id;
    const tool = (event.buttons & 32) !== 0 ? "eraser" : state.tool;
    const first = point(event);
    active = { tool, points: [first] };
    if (live) liveStart = live.start(tool, first);
    else if (active.tool === "pen" && painted && view) {
      // The dot a full repaint would draw for point 0.
      paintSegment(inkContext(), active.points[0]!, active.points[0]!, state.draft.color); livePainted = active;
    }
    else if (active.tool === "eraser") syncInk();
    renderChrome();
  };
  function zoomAt(requested: number, x: number, y: number, dx = 0, dy = 0) {
    if (!state.draft) return;
    const rect = canvas.getBoundingClientRect();
    const next = Math.max(0.25, Math.min(8, requested)), ratio = next / zoom;
    zoom = next;
    sheets.setPan(state, {
      x: state.pan.x * ratio + (1 - ratio) * (x - rect.width / 2) + dx,
      y: state.pan.y * ratio + (1 - ratio) * (y - rect.height / 2) + dy,
    });
  }
  function zoomCenter(factor: number) {
    if (pointerId !== undefined) return;
    zoomAt(zoom * factor, canvas.clientWidth / 2, canvas.clientHeight / 2);
  }
  const touchPosition = ({ clientX: x, clientY: y }: PointerEvent) => ({ x, y });
  function moveTouch(event: PointerEvent) {
    const before = touches.get(event.pointerId);
    if (!before || !state.draft || pointerId !== undefined) return;
    const after = touchPosition(event);
    const other = [...touches].find(([id]) => id !== event.pointerId)?.[1];
    const x = after.x - before.x, y = after.y - before.y;
    if (other) {
      const distance = Math.hypot(before.x - other.x, before.y - other.y);
      if (distance > 4) {
        const rect = canvas.getBoundingClientRect();
        zoomAt(zoom * Math.hypot(after.x - other.x, after.y - other.y) / distance,
          (before.x + other.x) / 2 - rect.left, (before.y + other.y) / 2 - rect.top, x / 2, y / 2);
        touches.set(event.pointerId, after);
        return;
      }
    }
    touches.set(event.pointerId, after);
    sheets.setPan(state, { x: state.pan.x + x, y: state.pan.y + y });
  }
  const down = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      event.preventDefault();
      // Touch already receives implicit pointer capture. Safari can reject
      // explicit capture while transitioning from a Pencil contact.
      if (event.isTrusted && state.draft && pointerId === undefined && touches.size < 2 &&
          (state.tool === "hand" || Math.max(event.width, event.height) < 64))
        touches.set(event.pointerId, touchPosition(event));
      return;
    }
    const rightButton = event.pointerType === "mouse" && event.button === 2;
    if (preparing || failure || !state.draft ||
      (event.pointerType !== "pen" && event.button !== 0 && !rightButton)) return;
    if (pointerId !== undefined) {
      // A fresh pen contact can arrive after Safari drops the previous release.
      if (event.pointerType !== "pen" || pointerType !== "pen") return;
      flush();
      if (pointerId !== event.pointerId && canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
      pointerId = undefined;
    }
    event.preventDefault(); viewport.focus({ preventScroll: true });
    // Snapshot each button before locking the gesture: after Clear, Undo is
    // available but Clear is not. Pressure gaps may commit ink before release.
    toolbar.toggleAttribute("data-undo-gesture-lock", canUndo());
    toolbar.toggleAttribute("data-clear-gesture-lock", canClear());
    touches.clear();
    pointerId = event.pointerId; pointerType = event.pointerType;
    try { canvas.setPointerCapture(event.pointerId); }
    catch (error) {
      // Safari can dispatch pen input before it reports an active pointer.
      if (event.pointerType !== "pen" || !(error instanceof DOMException) || error.name !== "NotFoundError") throw error;
    }
    if (rightButton || state.tool === "hand") {
      panDrag = { x: event.clientX, y: event.clientY, pan: state.pan, rightButton }; render();
    }
    else if (event.pointerType !== "pen" || event.pressure > 0 || (live && event.buttons !== 0)) {
      measure(); start(event);
    }
    else renderChrome();
  };
  const move = (event: PointerEvent) => {
    if (event.pointerType === "touch") { moveTouch(event); return; }
    if (preparing || failure || !state.draft || pointerId !== event.pointerId) return;
    if (event.pointerType === "pen" && !event.buttons && !event.pressure) { finish(event); return; }
    if (panDrag) {
      // Releasing Right while another mouse button is held emits pointermove,
      // not pointerup. End this gesture before any unheld movement can pan.
      if (panDrag.rightButton && (event.buttons & 2) === 0) { finish(event); return; }
      if (event.pointerType !== "pen" || event.pressure > 0) sheets.setPan(state,
        { x: panDrag.pan.x + event.clientX - panDrag.x, y: panDrag.pan.y + event.clientY - panDrag.y });
      return;
    }
    if (state.tool === "hand") return;
    const coalesced = event.getCoalescedEvents?.() ?? [];
    let batch: Point[] = [];
    const sendBatch = () => {
      if (live && liveStart !== undefined && batch.length) live.points(liveStart, batch);
      batch = [];
    };
    for (const sample of coalesced.length ? coalesced : [event]) {
      if (sample.pointerType === "pen" && sample.pressure <= 0) { sendBatch(); flush(); continue; }
      const nextTool = (sample.buttons & 32) !== 0 ? "eraser" : state.tool;
      if (active && active.tool !== nextTool) { sendBatch(); flush(); }
      if (!active) { start(sample); continue; }
      const next = point(sample);
      if (active.tool === "pen" && active === livePainted) paintSegment(inkContext(), active.points.at(-1)!, next, state.draft.color);
      if (live) batch.push(next); else active.points.push(next);
    }
    sendBatch();
    const draft = state.draft;
    if (draft && active?.tool === "eraser") scheduleInk();
  };
  const finish = (event: PointerEvent) => {
    if (event.pointerType === "touch") { touches.delete(event.pointerId); return; }
    if (pointerId !== event.pointerId ||
      (event.type === "lostpointercapture" && canvas.hasPointerCapture(event.pointerId))) return;
    if (panDrag && event.type === "pointerup" && event.pointerType !== "pen") sheets.setPan(state,
      { x: panDrag.pan.x + event.clientX - panDrag.x, y: panDrag.pan.y + event.clientY - panDrag.y });
    if (active && event.type === "pointerup" && event.pointerType !== "pen") {
      const next = point(event);
      // This final segment is otherwise drawn only by a full repaint.
      if (active.tool === "pen" && active === livePainted && state.draft) paintSegment(inkContext(), active.points.at(-1)!, next, state.draft.color);
      if (live && liveStart !== undefined) live.points(liveStart, [next]); else active.points.push(next);
    }
    flush(); pointerId = undefined; pointerType = undefined;
    toolbar.removeAttribute("data-undo-gesture-lock");
    toolbar.removeAttribute("data-clear-gesture-lock");
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    applyScheduledInk(); renderChrome(); syncInk();
  };
  // Context restoration resets both pixels and drawing state without changing
  // our draft/viewport keys. Reconstruct committed ink and any active gesture.
  // Do not preventDefault on loss: the browser owns automatic restoration.
  canvas.addEventListener("contextlost", () => { painted = undefined; livePainted = undefined; }, { signal });
  canvas.addEventListener("contextrestored", render, { signal });
  canvas.addEventListener("pointerdown", down, { signal });
  canvas.addEventListener("pointermove", move, { signal });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"] as const) canvas.addEventListener(name, finish, { signal });
  for (const name of ["pointerup", "pointercancel"] as const) root.ownerDocument.addEventListener(name, finish, { signal });
  canvas.addEventListener("contextmenu", event => event.preventDefault(), { signal });
  viewport.addEventListener("wheel", event => event.preventDefault(), { signal, passive: false });
  const changed = (reason: PublishReason) => {
    if (disposed) return;
    if (reason === "tool") { applyScheduledInk(); renderChrome(); syncInk(); }
    // Reference image and ink move together, in the same frame.
    else if (reason === "camera") { geometry = undefined; scheduleInk(); }
    else if (reason === "ink" && live) { renderChrome(); scheduleInk(); }
    else if (reason === "ink") { applyScheduledInk(); renderChrome(); syncInk(); }
    else render();
  };
  const visible = () => viewport.clientWidth > 0 && viewport.clientHeight > 0 && !viewport.closest("[hidden], [inert]");
  // Hiding a panel can retain full-size contents for motion, so a resize
  // alone cannot tell us when to cancel (or resume) initial preparation.
  const visibility = new MutationObserver(records => {
    if (records.some(({ target }) => target.contains(viewport))) prepareVisibleSheet();
  });
  if (preparing) visibility.observe(root.ownerDocument.documentElement, { subtree: true, attributes: true, attributeFilter: ["hidden", "inert"] });
  function prepareVisibleSheet() {
    if (disposed || signal.aborted || !preparing) return;
    if (!visible()) { preparation?.abort(); return; }
    if (preparation) return;
    const attempt = preparation = new AbortController();
    const captureSignal = AbortSignal.any([signal, attempt.signal]);
    void (async () => {
      let reference: HTMLElement | undefined, referenceMount: ReturnType<typeof mountReference> | undefined;
      try {
        await frame(captureSignal);
        captureSignal.throwIfAborted();
        if (!visible()) return;
        const width = viewport.clientWidth, height = viewport.clientHeight;
        const content = input && referenceFor(input);
        let slots: HTMLElement[] = [];
        if (content) {
          reference = document.createElement("div"); reference.className = "drawing-pad-reference";
          // Match the native question-content width independently of the viewport.
          reference.setAttribute("aria-hidden", "true");
          root.append(reference);
          referenceMount = mountReference(reference, ctx, content, captureSignal); slots = referenceMount.slots;
        }
        let palette: string, sheet: Awaited<ReturnType<typeof captureBackground>>;
        do {
          palette = appPalette().key;
          sheet = await captureBackground(reference, slots, width, height, getComputedStyle(root).backgroundColor, captureSignal);
        } while (palette !== appPalette().key);
        if (!visible() || captureSignal.aborted) return;
        preparing = false; visibility.disconnect();
        sheets.create(state, { ...sheet, reference: content, palette });
      } catch (error) {
        if (!captureSignal.aborted && visible()) {
          preparing = false; visibility.disconnect();
          failure = `Could not prepare the drawing background. ${error instanceof Error ? error.message : ""} Close and reopen Draw to try again.`;
          render();
        }
      } finally {
        referenceMount?.dispose(); reference?.remove(); preparation = undefined;
        prepareVisibleSheet();
      }
    })();
  }
  const unsubscribe = sheets.onChange(changed);
  const resize = new ResizeObserver(() => { render(); prepareVisibleSheet(); }); resize.observe(viewport);
  const dispose = () => {
    if (disposed) return;
    disposed = true; preparation?.abort(); flush(); pointerId = undefined; cancelInk();
    unsubscribe(); resize.disconnect(); visibility.disconnect();
    for (const button of buttons) button.dispose();
    signal.removeEventListener("abort", dispose); root.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });
  render(); prepareVisibleSheet();
  return { flush, dispose, canUseEditingShortcuts, canUndo, undo: undoHistory, togglePenEraser, selectHand,
    viewportSize: () => ({ width: viewport.clientWidth, height: viewport.clientHeight }),
    setLive(link, size) { flush(); live = link; sharedSize = size; geometry = undefined; render(); },
  };
}
