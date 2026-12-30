import { canRevealDashboardRow } from "../src/scroll-activity";
/**
 * Off-screen session columns must DE-PROMOTE their always-on animations.
 *
 * A working agent's pill (and the idle "zZZ" sleep trail) animate forever
 * while the column exists — even scrolled off-screen. An always-running
 * animation keeps its element on a compositor layer, and `Layerize` walks the
 * WHOLE layer tree (on- and off-screen) every frame. With a wall of working
 * agents, the off-screen pills dominate renderer CPU even though you can't see
 * them — they contribute 0 paint but bloat the tree (see plans/performance.md,
 * round 3). Gating them on scroll-visibility shrinks the tree.
 *
 * Crucially this uses `animation: none` (de-promote), NOT
 * `animation-play-state: paused` like the tab-hidden / ui-idle / row-offscreen
 * gates — `paused` stops the per-frame work but keeps the layer, so the
 * Layerize walk wouldn't shrink. Pinned here so a "consistency" refactor to
 * `paused` doesn't silently undo the win.
 */
import { describe, expect, test } from "bun:test";
import {
  rectNearViewport,
  sessionViewportNear,
  shouldPauseColumn,
  syncOffscreenClass,
  visibleSessionRequestKey,
} from "../src/col-visibility";

describe("sessionViewportNear", () => {
  test("uses the session observer as the sole body-visibility authority", () => {
    expect(sessionViewportNear(false, true)).toBe(false);
    expect(sessionViewportNear(false, false)).toBe(false);
    expect(sessionViewportNear(true, true)).toBe(true);
  });

  test("does not leave a visible body deferred behind a stale animation class", () => {
    expect(sessionViewportNear(true, false)).toBe(true);
  });
});

describe("shouldPauseColumn", () => {
  test("pauses when the column is not intersecting the viewport", () => {
    expect(shouldPauseColumn(false)).toBe(true);
  });
  test("runs when the column is on screen", () => {
    expect(shouldPauseColumn(true)).toBe(false);
  });
});

describe("rectNearViewport", () => {
  const viewport = { width: 1_000, height: 800 };

  test("a row hidden by Zen cannot trigger polling at the origin", () => {
    expect(rectNearViewport({ top: 0, bottom: 0, left: 0, right: 0 }, viewport)).toBe(false);
    // A real column on the same edge must wake up immediately on exit.
    expect(rectNearViewport({ top: 0, bottom: 1, left: 0, right: 200 }, viewport)).toBe(true);
  });

  test("uses the same generous margin as the column observer", () => {
    expect(
      rectNearViewport(
        { top: 1_050, bottom: 1_100, left: 0, right: 200 },
        viewport,
      ),
    ).toBe(true);
    expect(
      rectNearViewport(
        { top: 1_101, bottom: 1_151, left: 0, right: 200 },
        viewport,
      ),
    ).toBe(false);
  });

  test("rejects columns outside the horizontal margin too", () => {
    expect(
      rectNearViewport(
        { top: 0, bottom: 200, left: -299, right: -1 },
        viewport,
      ),
    ).toBe(true);
    expect(
      rectNearViewport(
        { top: 0, bottom: 200, left: -650, right: -350 },
        viewport,
      ),
    ).toBe(false);
  });
});

describe("visibleSessionRequestKey", () => {
  test("does not request metadata for an offscreen session", () => {
    expect(visibleSessionRequestKey("/session.jsonl", "remote", false)).toBe(
      "",
    );
  });

  test("keys a visible request by daemon and source", () => {
    expect(visibleSessionRequestKey("/session.jsonl", "remote", true)).toBe(
      "remote\0/session.jsonl",
    );
  });

  test("accepts an explicit refresh revision for completed live turns", () => {
    expect(visibleSessionRequestKey("/session.jsonl", "remote", true, 4)).toBe(
      `remote\0/session.jsonl\0${4}`,
    );
    expect(visibleSessionRequestKey("/session.jsonl", "remote", true, 5)).toBe(
      `remote\0/session.jsonl\0${5}`,
    );
  });
});

describe("offscreen class helpers", () => {
  function target() {
    const classes = new Set<string>();
    return {
      classes,
      node: {
        classList: {
          toggle(name: string, force?: boolean) {
            const shouldHave = force ?? !classes.has(name);
            if (shouldHave) classes.add(name);
            else classes.delete(name);
            return shouldHave;
          },
        },
      },
    };
  }

  test("syncs the class from observer intersection state", () => {
    const t = target();

    syncOffscreenClass(t.node, "col-offscreen", true);
    expect(t.classes.has("col-offscreen")).toBe(false);

    syncOffscreenClass(t.node, "col-offscreen", false);
    expect(t.classes.has("col-offscreen")).toBe(true);
  });
});

describe("fast dashboard scrolling", () => {
  test("defers a fling and releases on slowdown or after a jump lands", () => {
    expect(canRevealDashboardRow(12, 16)).toBe(true);
    expect(canRevealDashboardRow(108, 16)).toBe(false);
    expect(canRevealDashboardRow(100, 16)).toBe(false);
    expect(canRevealDashboardRow(4, 16)).toBe(true);
    expect(canRevealDashboardRow(-124, 16)).toBe(false);
    expect(canRevealDashboardRow(0, 100)).toBe(true);
    // A programmatic jump has already landed when the observer fires.
    expect(canRevealDashboardRow(0, 1)).toBe(true);
  });

  test("visual readers see the full transcript during steady scrolling without opening passing terminals", () => {
    expect(canRevealDashboardRow(55, 16, true)).toBe(true);
    expect(canRevealDashboardRow(-120, 45, true)).toBe(true);
    expect(canRevealDashboardRow(55, 16)).toBe(false);
    expect(canRevealDashboardRow(120, 45)).toBe(false);
    expect(canRevealDashboardRow(240, 150, true)).toBe(false);
    expect(canRevealDashboardRow(-90, 16, true)).toBe(false);
  });

  test("late frames cannot open passing terminals or starve a slow reader", () => {
    // At 240ms per frame even a whole row can fly by at an apparent
    // speed below the threshold. Compare the distance to the viewport lead.
    expect(canRevealDashboardRow(440, 240)).toBe(false);
    expect(canRevealDashboardRow(-320, 260)).toBe(false);
    expect(canRevealDashboardRow(38, 180)).toBe(true);
    expect(canRevealDashboardRow(0, 0)).toBe(true);
  });
});
