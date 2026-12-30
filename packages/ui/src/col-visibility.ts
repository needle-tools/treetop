/**
 * `use:colVisibility` — pause + DE-PROMOTE a session column's animations while
 * it's scrolled off-screen.
 *
 * Why: each session column header carries always-on animations (the agent
 * "working" glow, the idle "zZZ" sleep trail). An always-running animation
 * auto-promotes its element to a compositor layer, and `Layerize` walks the
 * entire layer tree — on- AND off-screen — every frame. With a wall of working
 * agents, the off-screen pills add 0 paint but bloat that walk, which a trace
 * showed dominating renderer CPU under load (plans/performance.md, round 3).
 *
 * Toggling `.col-offscreen` lets base.css apply `animation: none` to the
 * column's descendants. We use `none` (not `animation-play-state: paused` like
 * the tab-hidden / ui-idle gates) on purpose: `paused` stops the per-frame
 * work but keeps the element composited, so the Layerize walk wouldn't shrink.
 * `none` removes the auto-promotion → the layer leaves the tree.
 *
 * Mirrors App.svelte's existing `rowVisibility` action for worktree rows.
 */

export const COL_OFFSCREEN_CLASS = "col-offscreen";
export const VISIBILITY_ROOT_MARGIN_PX = 300;

interface OffscreenClassTarget {
  classList: {
    toggle: (name: string, force?: boolean) => boolean;
  };
}

export function syncOffscreenClass(
  node: OffscreenClassTarget,
  className: string,
  isIntersecting: boolean,
): void {
  node.classList.toggle(className, !isIntersecting);
}

/** Pure decision: an off-screen (non-intersecting) column should pause. */
export function shouldPauseColumn(isIntersecting: boolean): boolean {
  return !isIntersecting;
}

/** Key expensive per-session metadata reads only after the owning column is
 * close enough to become visible. An empty key means no request. */
export function visibleSessionRequestKey(
  source: string | undefined | null,
  daemonId: string | undefined,
  nearViewport: boolean,
  refreshRevision?: number,
): string {
  if (!source || !nearViewport) return "";
  const revision =
    typeof refreshRevision === "number" ? `\0${refreshRevision}` : "";
  return `${daemonId ?? ""}\0${source}${revision}`;
}

export function rectNearViewport(
  rect: Pick<DOMRect, "top" | "bottom" | "left" | "right">,
  viewport: { width: number; height: number },
  marginPx = VISIBILITY_ROOT_MARGIN_PX,
): boolean {
  // display:none rows in Zen have an empty bounding box at (0,0).
  // Counting that as visible loads every transcript on the next poll.
  if (rect.left === rect.right && rect.top === rect.bottom) return false;
  return (
    rect.bottom >= -marginPx &&
    rect.top <= viewport.height + marginPx &&
    rect.right >= -marginPx &&
    rect.left <= viewport.width + marginPx
  );
}

export function elementNearViewport(
  node: HTMLElement,
  viewport: { width: number; height: number } = {
    width: window.innerWidth,
    height: window.innerHeight,
  },
): boolean {
  return rectNearViewport(node.getBoundingClientRect(), viewport);
}

/** The session observer is the sole authority for mounting its body. The
 * row/column offscreen classes are deliberately only animation hints: they
 * come from separate observers and can briefly be stale when a hidden lane is
 * revealed, which must never strand real session content in a deferred state. */
export function sessionViewportNear(
  elementIntersecting: boolean,
  _animationAncestorsNear = true,
): boolean {
  return elementIntersecting;
}

export function colVisibility(node: HTMLElement) {
  if (typeof IntersectionObserver === "undefined") return {};
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        syncOffscreenClass(node, COL_OFFSCREEN_CLASS, entry.isIntersecting);
      }
    },
    // A generous margin pre-activates a column just before it scrolls into
    // view, so its animations are already running when the user sees it
    // (no pop-in). threshold 0: any sliver visible counts as on-screen.
    { root: null, rootMargin: `${VISIBILITY_ROOT_MARGIN_PX}px`, threshold: 0 },
  );
  io.observe(node);
  return {
    destroy() {
      io.disconnect();
    },
  };
}

// Use real intersection, including scrollport clipping. Share one
// observer per margin so a dashboard full of cold files stays cheap.
function viewportObserver(rootMargin: string) {
  const listeners = new WeakMap<Element, (visible: boolean) => void>();
  let observer: IntersectionObserver | undefined;
  return (node: Element, listener: (visible: boolean) => void) => {
    if (typeof IntersectionObserver === "undefined") return () => {};
    const shared = observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        listeners.get(entry.target)?.(entry.isIntersecting);
      }
    }, { rootMargin });
    listeners.set(node, listener);
    shared.observe(node);
    return () => {
      listeners.delete(node);
      shared.unobserve(node);
    };
  };
}

export const observeViewportIntersection = viewportObserver("0px");

// Give a long paper several frames to lay out its text on a fast fling.
// This range controls only the contents of an already measured scrollport.
export const observePaperRange = viewportObserver("1800px 600px");

// At 400–500 px per frame, allow about 20 frames for cold file I/O.
// Only low-priority excerpts without an indexed prompt use this range.
// Keep live history, transcript polls and PTY attachment independent.
export const observePreviewRange = viewportObserver("9600px 600px");
