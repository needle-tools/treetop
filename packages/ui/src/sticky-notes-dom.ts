/**
 * DOM helpers for StickyNotesLayer's reposition hot path.
 *
 * The layer repositions notes from a MutationObserver covering all of
 * <main> (subtree:true) plus an afterUpdate pass — both of which used a
 * document-wide `querySelector` PER NOTE and interleaved rect reads.
 * xterm's DOM renderer mutates nodes on every keystroke / output chunk,
 * so any visible streaming TUI drove that work every frame: the
 * 2026-06-09 typing trace billed 1806ms to querySelector + 200ms to
 * getBoundingClientRect for passes that never moved a note (see
 * plans/performance.md, "Open TODOs — Layerize").
 *
 * Two levers, both here so they stay unit-testable without a DOM:
 *   - `mutationsAllInsideTerminal` — drop observer batches that are
 *     entirely terminal-internal. `.xterm-host` is `contain: layout`,
 *     so nothing inside it can change worktree-row geometry.
 *   - `buildAnchorRowMap` / `anchorRowFor` — ONE scoped querySelectorAll
 *     per reposition pass instead of a document-wide query per note.
 *
 * Generic over the element type (only `dataset.wtRow` / `closest` are
 * touched) so tests can drive them with plain objects.
 */

/** Rows a note may anchor to: present, not folded, notes not hidden.
 *  Mirrors the visibility rules documented on findAnchorLi in
 *  StickyNotesLayer.svelte. */
export const VISIBLE_ROW_SELECTOR =
  "[data-wt-row]:not(.row-folded):not(.row-notes-hidden)";

interface RowLike {
  dataset: { wtRow?: string };
}

/** Snapshot of the currently anchorable rows, keyed by worktree path.
 *  First row in document order wins (querySelector semantics). */
export function buildAnchorRowMap<T extends RowLike>(root: {
  querySelectorAll(selector: string): Iterable<T>;
}): Map<string, T> {
  const map = new Map<string, T>();
  for (const el of root.querySelectorAll(VISIBLE_ROW_SELECTOR)) {
    const path = el.dataset.wtRow;
    if (path !== undefined && !map.has(path)) map.set(path, el);
  }
  return map;
}

/** Resolve a note's anchor list against a row snapshot — the map-lookup
 *  equivalent of the old per-anchor document.querySelector. */
export function anchorRowFor<T>(
  rows: Map<string, T>,
  anchors: readonly string[],
): T | null {
  for (const a of anchors) {
    if (!a.startsWith("worktree:")) continue;
    const el = rows.get(a.slice("worktree:".length));
    if (el) return el;
  }
  return null;
}

/** Read a row rect at most once during a single layout pass. */
export function cachedRowRect<T, Rect>(
  rects: Map<T, Rect>,
  row: T,
  measure: (row: T) => Rect,
): Rect {
  const cached = rects.get(row);
  if (cached) return cached;
  const rect = measure(row);
  rects.set(row, rect);
  return rect;
}

type NotePositions = Record<string, { x: number; y: number } | null>;

/** A layout observation often leaves every anchor where it was. Keep the
 * previous snapshot in that case so Svelte skips the keyed list update. */
export function sameNotePositions(a: NotePositions, b: NotePositions): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((id) => {
    const prev = a[id];
    const next = b[id];
    return prev === next || (!!prev && !!next && prev.x === next.x && prev.y === next.y);
  });
}

export interface StickyNoteMountState {
  hasPosition: boolean;
  editing: boolean;
  staged: boolean;
  flying: boolean;
  removing: boolean;
  dragging: boolean;
  attachmentDropActive: boolean;
}

/** Hidden/folded-row notes do not need a mounted Svelte component or
 *  DOM subtree. Keep them mounted only while transient local state
 *  would be harmful to tear down mid-interaction. */
export function shouldMountStickyNote(state: StickyNoteMountState): boolean {
  return (
    state.hasPosition ||
    state.editing ||
    state.staged ||
    state.flying ||
    state.removing ||
    state.dragging ||
    state.attachmentDropActive
  );
}

/** Resize and DOM observers can fire during the same row transition.
 * Sample anchors once per frame, including the first frame after the
 * transition ends even if the browser missed the whole slide. */
export function createStickyLayoutScheduler(
  reposition: () => void,
  request: (callback: () => void) => void = callback => requestAnimationFrame(callback),
  now = () => performance.now(),
) {
  let pending = false;
  let destroyed = false;
  let until = 0;
  function schedule() {
    if (pending || destroyed) return;
    pending = true;
    request(() => {
      pending = false;
      if (destroyed) return;
      reposition();
      if (now() < until) schedule();
    });
  }
  return {
    schedule,
    followTransition() {
      until = now() + 220; // 180ms margin transition plus a frame of slack
      schedule();
    },
    destroy() { destroyed = true; },
  };
}

/** In Zen the hidden rows are outside the flow. Preserve their last
 * measured spacing so exit can scroll to the same row before the next
 * ResizeObserver pass. Reconcile edits and removals on reveal. */
export function updateStickyRowMargins<Row extends { style: { marginBottom: string } }>(
  previous: Set<Row>,
  measured: ReadonlyMap<Row, number>,
  preserveHidden: boolean,
): boolean {
  let changed = false;
  if (!preserveHidden) {
    for (const row of previous) {
      if (measured.has(row)) continue;
      row.style.marginBottom = "";
      previous.delete(row);
      changed = true;
    }
  }
  for (const [row, margin] of measured) {
    const current = parseFloat(row.style.marginBottom || "0") || 0;
    if (Math.abs(current - margin) > 0.5) {
      row.style.marginBottom = `${margin}px`;
      changed = true;
    }
    previous.add(row);
  }
  return changed;
}

export function shouldMeasureStickyRowMargins(
  noteCount: number,
  renderedStickyCount: number,
): boolean {
  return noteCount > 0 && renderedStickyCount > 0;
}

/** Loose shape of MutationRecord.target: elements expose closest(),
 *  text nodes reach their element via parentElement. */
export interface MutationTargetLike {
  closest?(selector: string): unknown;
  matches?(selector: string): boolean;
  getAttribute?(name: string): string | null;
  className?: unknown;
  parentElement?: MutationTargetLike | null;
}

/** True when every record in the batch targets a node inside
 *  `.xterm-host` — i.e. terminal-internal churn that cannot move a
 *  worktree row. Anything unresolvable (and the empty batch) returns
 *  false so the caller still schedules a tick when in doubt. */
export function mutationsAllInsideTerminal(
  records: readonly { target: MutationTargetLike | null }[],
): boolean {
  if (records.length === 0) return false;
  for (const r of records) {
    const t = r.target;
    const el = t && typeof t.closest === "function" ? t : t?.parentElement;
    if (!el || typeof el.closest !== "function" || !el.closest(".xterm-host")) {
      return false;
    }
  }
  return true;
}

type MutationRecordLike = {
  type?: string;
  attributeName?: string | null;
  oldValue?: string | null;
  target: MutationTargetLike | null;
};

const COL_NON_LAYOUT_CLASSES = new Set(["col-offscreen", "session-col-flash"]);
const ROW_NON_LAYOUT_CLASSES = new Set(["row-offscreen"]);

function classTokens(value: string): Set<string> {
  return new Set(value.split(/\s+/).filter(Boolean));
}

function currentClassName(target: MutationTargetLike): string | null {
  if (typeof target.getAttribute === "function") {
    return target.getAttribute("class") ?? "";
  }
  return typeof target.className === "string" ? target.className : null;
}

function changedClassTokens(oldValue: string, newValue: string): Set<string> {
  const oldTokens = classTokens(oldValue);
  const newTokens = classTokens(newValue);
  const changed = new Set<string>();
  for (const token of oldTokens) {
    if (!newTokens.has(token)) changed.add(token);
  }
  for (const token of newTokens) {
    if (!oldTokens.has(token)) changed.add(token);
  }
  return changed;
}

function isNonLayoutVisibilityClassMutation(
  record: MutationRecordLike,
): boolean {
  if (record.type !== "attributes" || record.attributeName !== "class") {
    return false;
  }
  const target = record.target;
  if (!target || typeof target.matches !== "function") return false;
  if (typeof record.oldValue !== "string") return false;
  const current = currentClassName(target);
  if (current === null) return false;
  const changed = changedClassTokens(record.oldValue, current);
  if (changed.size === 0) return true;
  const allowed = target.matches(".session-col")
    ? COL_NON_LAYOUT_CLASSES
    : target.matches("[data-wt-row]")
      ? ROW_NON_LAYOUT_CLASSES
      : null;
  if (!allowed) return false;
  for (const token of changed) {
    if (!allowed.has(token)) return false;
  }
  return true;
}

function closestTarget(target: MutationTargetLike | null, selector: string) {
  const el =
    target && typeof target.closest === "function"
      ? target
      : target?.parentElement;
  return el && typeof el.closest === "function" ? el.closest(selector) : null;
}

function isSessionStripChildMutation(record: MutationRecordLike): boolean {
  if (record.type !== "childList") return false;
  return (
    !!closestTarget(record.target, ".sessions-strip") ||
    !!closestTarget(record.target, ".session-col")
  );
}

/** True when a MutationObserver batch can change sticky-note anchor
 *  geometry. Drops known decorative visibility/flash class churn before
 *  it schedules a full note reposition pass; keeps the safe default for
 *  anything structural or unrecognized. */
export function mutationsAffectStickyNoteLayout(
  records: readonly MutationRecordLike[],
): boolean {
  if (records.length === 0) return true;
  if (mutationsAllInsideTerminal(records)) return false;
  for (const record of records) {
    if (isSessionStripChildMutation(record)) continue;
    // VisualTranscript's scrollport has size and layout containment.
    // Descendant class changes during streaming cannot move any anchor.
    // Keep observing the scrollport itself (and row structure above it).
    if (
      record.type === "attributes" && record.attributeName === "class" &&
      closestTarget(record.target?.parentElement ?? null, ".messages")
    ) continue;
    if (!isNonLayoutVisibilityClassMutation(record)) return true;
  }
  return false;
}
