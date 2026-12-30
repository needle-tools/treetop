/**
 * Sticky-notes reposition hot path (plans/performance.md "Open TODOs —
 * Layerize" → the 1806ms querySelector).
 *
 * StickyNotesLayer repositions notes on a MutationObserver that watches
 * ALL of <main> with subtree:true. xterm's DOM renderer mutates row
 * <span>/#text nodes on every keystroke and every output chunk, so any
 * visible streaming TUI scheduled a reposition tick per frame — and each
 * tick ran a document-wide `querySelector` per note (twice: screenPosFor
 * + applyRowMargins) plus interleaved rect reads. The 2026-06-09 typing
 * trace billed 1806ms to querySelector + 200ms to getBoundingClientRect
 * for work that never moved a single note: `.xterm-host` is
 * `contain: layout`, so terminal-internal mutations CANNOT change row
 * geometry.
 *
 * Fix, pinned here:
 *   - `mutationsAllInsideTerminal` filters those records before they
 *     schedule a tick;
 *   - `buildAnchorRowMap` + `anchorRowFor` replace the per-note
 *     document-wide queries with ONE scoped querySelectorAll per pass.
 */
import { describe, expect, test } from "bun:test";
import {
  VISIBLE_ROW_SELECTOR,
  anchorRowFor,
  buildAnchorRowMap,
  cachedRowRect,
  createStickyLayoutScheduler,
  sameNotePositions,
  updateStickyRowMargins,
  mutationsAffectStickyNoteLayout,
  mutationsAllInsideTerminal,
  shouldMeasureStickyRowMargins,
  shouldMountStickyNote,
} from "../src/sticky-notes-dom";

interface FakeRow {
  dataset: { wtRow?: string };
}

function fakeRoot(rows: FakeRow[], onQuery?: (sel: string) => void) {
  return {
    querySelectorAll(sel: string): FakeRow[] {
      onQuery?.(sel);
      return rows;
    },
  };
}

describe("note anchors during row transitions", () => {
  function scene() {
    const frames: Array<() => void> = [];
    let now = 0;
    const painted: number[] = [];
    const layout = createStickyLayoutScheduler(
      () => painted.push(now),
      callback => frames.push(callback),
      () => now,
    );
    function frame(at: number) {
      now = at;
      for (const callback of frames.splice(0)) callback();
    }
    return { layout, painted, frames, frame };
  }

  test("a stalled frame still positions notes at the end of the slide", () => {
    const { layout, painted, frames, frame } = scene();
    layout.followTransition();
    frame(600);
    expect(painted).toEqual([600]);
    expect(frames).toHaveLength(0);
  });

  test("resize, mutations and an extended slide only reposition once per frame", () => {
    const { layout, painted, frames, frame } = scene();
    layout.schedule();
    layout.followTransition();
    frame(150);
    layout.followTransition();
    layout.schedule();
    layout.schedule();
    frame(250);
    frame(400);
    expect(painted).toEqual([150, 250, 400]);
    expect(frames).toHaveLength(0);
    layout.schedule();
    layout.destroy();
    frame(500);
    expect(painted).toEqual([150, 250, 400]);
  });
});

describe("buildAnchorRowMap", () => {
  test("maps rows by their worktree path using the visible-row selector", () => {
    const a = { dataset: { wtRow: "/repo/wt-a" } };
    const b = { dataset: { wtRow: "/repo/wt-b" } };
    let queried = "";
    const map = buildAnchorRowMap(fakeRoot([a, b], (sel) => (queried = sel)));
    expect(queried).toBe(VISIBLE_ROW_SELECTOR);
    expect(map.get("/repo/wt-a")).toBe(a);
    expect(map.get("/repo/wt-b")).toBe(b);
  });

  test("first row in document order wins on duplicate paths; rows without a path are skipped", () => {
    const first = { dataset: { wtRow: "/dup" } };
    const second = { dataset: { wtRow: "/dup" } };
    const map = buildAnchorRowMap(fakeRoot([{ dataset: {} }, first, second]));
    expect(map.size).toBe(1);
    expect(map.get("/dup")).toBe(first);
  });

  test("anchor-row selector keeps offscreen rows in layout", () => {
    expect(VISIBLE_ROW_SELECTOR).not.toContain("row-offscreen");
    expect(VISIBLE_ROW_SELECTOR).toContain(":not(.row-folded)");
    expect(VISIBLE_ROW_SELECTOR).toContain(":not(.row-notes-hidden)");
  });
});

describe("anchorRowFor", () => {
  const rows = new Map<string, FakeRow>([
    ["/wt-a", { dataset: { wtRow: "/wt-a" } }],
    ["/wt-b", { dataset: { wtRow: "/wt-b" } }],
  ]);

  test("resolves the first worktree anchor that has a visible row", () => {
    expect(
      anchorRowFor(rows, [
        "worktree:/gone",
        "worktree:/wt-b",
        "worktree:/wt-a",
      ]),
    ).toBe(rows.get("/wt-b")!);
  });

  test("ignores non-worktree anchors and returns null when nothing matches", () => {
    expect(anchorRowFor(rows, ["repo:xyz", "worktree:/gone"])).toBeNull();
    expect(anchorRowFor(rows, [])).toBeNull();
  });
});

describe("cachedRowRect", () => {
  test("measures a row once per cache and reuses the same rect", () => {
    const row = { dataset: { wtRow: "/wt-a" } };
    const rect = { bottom: 10, width: 20 };
    const cache = new Map<typeof row, typeof rect>();
    let calls = 0;
    const measure = () => {
      calls++;
      return rect;
    };

    expect(cachedRowRect(cache, row, measure)).toBe(rect);
    expect(cachedRowRect(cache, row, measure)).toBe(rect);
    expect(calls).toBe(1);
  });
});

describe("shouldMountStickyNote", () => {
  const idleHidden = {
    hasPosition: false,
    editing: false,
    staged: false,
    flying: false,
    removing: false,
    dragging: false,
    attachmentDropActive: false,
  };

  test("does not mount ordinary notes whose row is hidden", () => {
    expect(shouldMountStickyNote(idleHidden)).toBe(false);
  });

  test("mounts visible notes", () => {
    expect(shouldMountStickyNote({ ...idleHidden, hasPosition: true })).toBe(
      true,
    );
  });

  test("keeps transient hidden notes mounted", () => {
    for (const key of [
      "editing",
      "staged",
      "flying",
      "removing",
      "dragging",
      "attachmentDropActive",
    ] as const) {
      expect(shouldMountStickyNote({ ...idleHidden, [key]: true })).toBe(true);
    }
  });
});

test("Zen preserves dashboard spacing until normal note layout resumes", () => {
  const hidden = { style: { marginBottom: "140px" } };
  const focused = { style: { marginBottom: "75px" } };
  const rows = new Set([hidden, focused]);
  expect(updateStickyRowMargins(rows, new Map(), true)).toBe(false);
  expect(hidden.style.marginBottom).toBe("140px");
  expect(focused.style.marginBottom).toBe("75px");
  expect(rows.size).toBe(2);
  // Showing a note on the focused row can still resize it.
  expect(updateStickyRowMargins(rows, new Map([[focused, 96]]), true)).toBe(true);
  expect(focused.style.marginBottom).toBe("96px");
  expect(hidden.style.marginBottom).toBe("140px");
  // A note removed while hidden must no longer reserve space after exit.
  updateStickyRowMargins(rows, new Map([[focused, 75]]), false);
  expect(hidden.style.marginBottom).toBe("");
  expect(focused.style.marginBottom).toBe("75px");
  expect([...rows]).toEqual([focused]);
});

describe("shouldMeasureStickyRowMargins", () => {
  test("skips row-map work when no note components rendered", () => {
    expect(shouldMeasureStickyRowMargins(12, 0)).toBe(false);
  });

  test("measures only when stored notes have rendered stickies", () => {
    expect(shouldMeasureStickyRowMargins(0, 1)).toBe(false);
    expect(shouldMeasureStickyRowMargins(1, 1)).toBe(true);
  });
});

describe("mutationsAllInsideTerminal", () => {
  const insideXterm = {
    closest: (sel: string) => (sel === ".xterm-host" ? {} : null),
  };
  const outside = { closest: () => null };

  test("true when every record target sits inside .xterm-host", () => {
    expect(
      mutationsAllInsideTerminal([
        { target: insideXterm },
        { target: insideXterm },
      ]),
    ).toBe(true);
  });

  test("false as soon as one record escapes the terminal", () => {
    expect(
      mutationsAllInsideTerminal([
        { target: insideXterm },
        { target: outside },
      ]),
    ).toBe(false);
  });

  test("text-node targets resolve through parentElement", () => {
    const textInside = { parentElement: insideXterm };
    const textOutside = { parentElement: outside };
    expect(mutationsAllInsideTerminal([{ target: textInside }])).toBe(true);
    expect(mutationsAllInsideTerminal([{ target: textOutside }])).toBe(false);
  });

  test("unresolvable or empty batches are NOT treated as terminal-internal (safe: tick)", () => {
    expect(mutationsAllInsideTerminal([{ target: null }])).toBe(false);
    expect(
      mutationsAllInsideTerminal([{ target: { parentElement: null } }]),
    ).toBe(false);
    expect(mutationsAllInsideTerminal([])).toBe(false);
  });
});

describe("mutationsAffectStickyNoteLayout", () => {
  function target(
    className: string,
    matchesSelector: (sel: string) => boolean,
  ) {
    return {
      className,
      getAttribute: (name: string) => (name === "class" ? className : null),
      matches: matchesSelector,
      closest: () => null,
    };
  }

  const row = (className: string) =>
    target(className, (sel) => sel === "[data-wt-row]");
  const col = (className: string) =>
    target(className, (sel) => sel === ".session-col");
  const sessionStrip = {
    closest: (sel: string) => (sel === ".sessions-strip" ? {} : null),
  };
  const insideSessionCol = {
    closest: (sel: string) =>
      sel === ".sessions-strip" || sel === ".session-col" ? {} : null,
  };

  test("ignores visibility and flash classes that do not move note anchors", () => {
    expect(
      mutationsAffectStickyNoteLayout([
        {
          type: "attributes",
          attributeName: "class",
          oldValue: "session-col",
          target: col("session-col col-offscreen session-col-flash"),
        },
      ]),
    ).toBe(false);
    expect(
      mutationsAffectStickyNoteLayout([
        {
          type: "attributes",
          attributeName: "class",
          oldValue: "row",
          target: row("row row-offscreen"),
        },
      ]),
    ).toBe(false);
  });

  test("streaming class changes inside contained transcripts do not reposition notes", () => {
    const row = { closest: (selector: string) => selector === ".messages" ? {} : null };
    const streamed = {
      type: "attributes", attributeName: "class", oldValue: "work",
      target: { ...target("work complete", () => false), parentElement: row },
    };
    expect(mutationsAffectStickyNoteLayout([streamed])).toBe(false);
    // Keep measuring changes to the scrollport itself or an unrelated sibling.
    expect(mutationsAffectStickyNoteLayout([
      streamed,
      { ...streamed, target: target("messages collapsed", () => false) },
    ])).toBe(true);
  });

  test("ignores session-strip child churn that cannot move note anchors", () => {
    expect(
      mutationsAffectStickyNoteLayout([
        { type: "childList", target: sessionStrip },
        { type: "childList", target: insideSessionCol },
      ]),
    ).toBe(false);
  });

  test("keeps scheduling for note-layout row classes and structural mutations", () => {
    expect(
      mutationsAffectStickyNoteLayout([
        {
          type: "attributes",
          attributeName: "class",
          oldValue: "row",
          target: row("row row-folded"),
        },
      ]),
    ).toBe(true);
    expect(
      mutationsAffectStickyNoteLayout([
        {
          type: "attributes",
          attributeName: "data-wt-row",
          oldValue: "/old",
          target: row("row"),
        },
      ]),
    ).toBe(true);
    expect(
      mutationsAffectStickyNoteLayout([
        { type: "childList", target: row("row") },
      ]),
    ).toBe(true);
  });

  test("falls back to scheduling when class oldValue is unavailable", () => {
    expect(
      mutationsAffectStickyNoteLayout([
        {
          type: "attributes",
          attributeName: "class",
          target: row("row row-offscreen"),
        },
      ]),
    ).toBe(true);
  });
});

describe("sameNotePositions", () => {
  test("ignores fresh allocations but detects fractional moves, reveal, fold and replacement", () => {
    const before = { paper: { x: 1, y: 2 }, sticker: null };
    expect(sameNotePositions(before, { sticker: null, paper: { x: 1, y: 2 } })).toBe(true);
    expect(sameNotePositions(before, { ...before, paper: { x: 1, y: 2.25 } })).toBe(false);
    expect(sameNotePositions(before, { ...before, paper: { x: 1.5, y: 2 } })).toBe(false);
    expect(sameNotePositions(before, { ...before, sticker: before.paper })).toBe(false);
    expect(sameNotePositions(before, { ...before, paper: null })).toBe(false);
    expect(sameNotePositions(before, { paper: before.paper })).toBe(false);
    expect(sameNotePositions(before, { paper: before.paper, other: null })).toBe(false);
  });
});
