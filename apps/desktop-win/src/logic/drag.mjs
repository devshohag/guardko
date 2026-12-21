// Pointer drag vs click: movement <= threshold is a click (toggle),
// movement > threshold starts a native window drag. Pure + testable.
export const DRAG_THRESHOLD_PX = 4;

export function dragDistance(start, current) {
  return Math.hypot(current.x - start.x, current.y - start.y);
}

export function shouldStartDrag(start, current, threshold = DRAG_THRESHOLD_PX) {
  return dragDistance(start, current) > threshold;
}

/** Clamp a window top-left so the whole window stays inside the
 * monitor work area. All values logical (CSS) pixels. */
export function clampPosition(pos, size, area) {
  const maxX = Math.max(area.x, area.x + area.width - size.width);
  const maxY = Math.max(area.y, area.y + area.height - size.height);
  return {
    x: Math.min(Math.max(pos.x, area.x), maxX),
    y: Math.min(Math.max(pos.y, area.y), maxY),
  };
}

/** Interactive elements inside a drag surface must keep their clicks. */
export function isInteractiveTarget(el, root = null) {
  const hit = el?.closest?.("button, input, select, textarea, a, label");
  return !!hit && hit !== root;
}

/**
 * Attach pointer-threshold drag to an element.
 *
 * Robustness (Gemini Step-1 review):
 * - Pointer capture is requested on pointerdown so move/up keep
 *   arriving even if the pointer leaves the element.
 * - move/up/cancel are ALSO listened for on the window, so a release
 *   outside the element (capture unavailable/failed, native drag
 *   eating the pointerup) can never leave stale drag state behind.
 * - State is reset in a `finally` after startDragging settles, and on
 *   pointerup/pointercancel — a drag never turns into a click, and
 *   the next pointerdown always starts clean.
 */
export function attachDrag(el, { onClick = null, startDragging = null, windowTarget = null } = {}) {
  let start = null;
  let dragging = false;
  let pointerId = null;
  const reset = () => { start = null; dragging = false; pointerId = null; };

  const onDown = (e) => {
    if (e.button !== 0 || isInteractiveTarget(e.target, el)) return;
    start = { x: e.clientX, y: e.clientY };
    dragging = false;
    pointerId = e.pointerId ?? null;
    try { el.setPointerCapture?.(e.pointerId); } catch { /* window listeners cover it */ }
  };

  const onMove = async (e) => {
    if (!start || dragging) return;
    if (pointerId != null && e.pointerId != null && e.pointerId !== pointerId) return;
    if (!shouldStartDrag(start, { x: e.clientX, y: e.clientY })) return;
    dragging = true;
    try {
      await startDragging?.();
    } catch { /* browser dev / no native drag: still reset below */ }
    finally {
      // Native drag may swallow the pointerup; never keep stale state
      // (it would suppress the next click or re-trigger a drag).
      reset();
    }
  };

  const onUp = (e) => {
    if (!start) return;
    if (pointerId != null && e.pointerId != null && e.pointerId !== pointerId) return;
    const wasDrag = dragging;
    reset();
    if (!wasDrag && onClick) onClick();
  };

  const onCancel = () => reset();

  el.addEventListener("pointerdown", onDown);
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerup", onUp);
  el.addEventListener("pointercancel", onCancel);
  if (windowTarget && windowTarget !== el) {
    windowTarget.addEventListener("pointermove", onMove);
    windowTarget.addEventListener("pointerup", onUp);
    windowTarget.addEventListener("pointercancel", onCancel);
  }
  if (onClick) el.addEventListener("click", (e) => {
    if (e.detail === 0) onClick(); // keyboard activation only; pointer handled above
  });
  return { reset };
}

/** Drawer resize bounds (logical px), mirrored in Rust + tauri.conf. */
export const DRAWER_MIN = { width: 320, height: 420 };
export const DRAWER_MAX = { width: 560, height: 920 };
export const DRAWER_DEFAULT = { width: 380, height: 560 };
export function clampDrawerSize(width, height) {
  const w = Number.isFinite(width) ? width : DRAWER_DEFAULT.width;
  const h = Number.isFinite(height) ? height : DRAWER_DEFAULT.height;
  return {
    width: Math.min(DRAWER_MAX.width, Math.max(DRAWER_MIN.width, Math.round(w))),
    height: Math.min(DRAWER_MAX.height, Math.max(DRAWER_MIN.height, Math.round(h))),
  };
}
