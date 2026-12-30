/**
 * WebGL terminal renderer pool (plans/performance.md "Layerize storm
 * during typing", lever 2).
 *
 * xterm's DOM renderer adds/removes row <span>/#text nodes on every
 * keystroke — that structural churn is THE per-keystroke Layerize
 * trigger (54%→22% after `contain`, the rest goes away only by not
 * mutating the DOM at all). The WebGL renderer re-rasters inside one
 * composited canvas: zero DOM churn, no Layerize trigger.
 *
 * Why a pool: browsers cap live WebGL contexts at ~16 per page and
 * supergit mounts dozens of terminal columns. So contexts are a
 * managed resource: visible terminals acquire a slot (up to MAX),
 * hidden/destroyed ones release it, and anything that can't get one —
 * cap reached, WebGL unavailable, context evicted by the browser —
 * falls back to the DOM renderer (which keeps `contain: layout paint`).
 *
 * Use a controlled clock for renderer work. Browser tests exercise
 * terminal output and subscriptions across real visibility changes.
 */
import { describe, expect, test } from "bun:test";
import { createRendererQueue, createWebglPool } from "../src/terminal-webgl";

interface FakeAddon {
  dispose(): void;
  onContextLoss(listener: () => void): void;
  disposed: boolean;
  loseContext(): void;
}

function makeFakeAddon(): FakeAddon {
  let listener: (() => void) | null = null;
  const addon: FakeAddon = {
    disposed: false,
    dispose() {
      addon.disposed = true;
    },
    onContextLoss(l: () => void) {
      listener = l;
    },
    loseContext() {
      listener?.();
    },
  };
  return addon;
}

function makeTerm(opts: { loadThrows?: boolean } = {}) {
  const loaded: unknown[] = [];
  return {
    loaded,
    loadAddon(addon: unknown) {
      if (opts.loadThrows) throw new Error("WebGL2 not supported");
      loaded.push(addon);
    },
  };
}

describe("createWebglPool", () => {
  test("attaches the addon and reports the slot as used", () => {
    const created: FakeAddon[] = [];
    const pool = createWebglPool(2, () => {
      const a = makeFakeAddon();
      created.push(a);
      return a;
    });
    const term = makeTerm();
    const handle = pool.tryAttach(term);
    expect(handle).not.toBeNull();
    expect(handle!.active).toBe(true);
    expect(pool.inUse()).toBe(1);
    expect(term.loaded).toEqual([created[0]]);
  });

  test("returns null once the cap is reached; a release frees the slot", () => {
    const pool = createWebglPool(2, makeFakeAddon);
    const h1 = pool.tryAttach(makeTerm());
    const h2 = pool.tryAttach(makeTerm());
    expect(h1).not.toBeNull();
    expect(h2).not.toBeNull();
    expect(pool.tryAttach(makeTerm())).toBeNull();
    h1!.dispose();
    expect(pool.inUse()).toBe(1);
    expect(pool.tryAttach(makeTerm())).not.toBeNull();
  });

  test("dispose is idempotent — the slot is released exactly once", () => {
    const pool = createWebglPool(1, makeFakeAddon);
    const h = pool.tryAttach(makeTerm())!;
    h.dispose();
    h.dispose();
    expect(pool.inUse()).toBe(0);
    expect(h.active).toBe(false);
  });

  test("dispose disposes the underlying addon", () => {
    let addon: FakeAddon | null = null;
    const pool = createWebglPool(1, () => (addon = makeFakeAddon()));
    pool.tryAttach(makeTerm())!.dispose();
    expect(addon!.disposed).toBe(true);
  });

  test("loadAddon throwing (no WebGL2) → null, no slot leak, addon cleaned up", () => {
    let addon: FakeAddon | null = null;
    const pool = createWebglPool(1, () => (addon = makeFakeAddon()));
    expect(pool.tryAttach(makeTerm({ loadThrows: true }))).toBeNull();
    expect(pool.inUse()).toBe(0);
    expect(addon!.disposed).toBe(true);
    // The slot must still be usable by the next terminal.
    expect(pool.tryAttach(makeTerm())).not.toBeNull();
  });

  test("browser context loss self-disposes: slot freed, handle inactive", () => {
    let addon: FakeAddon | null = null;
    const pool = createWebglPool(1, () => (addon = makeFakeAddon()));
    const h = pool.tryAttach(makeTerm())!;
    addon!.loseContext();
    expect(h.active).toBe(false);
    expect(pool.inUse()).toBe(0);
    expect(addon!.disposed).toBe(true);
  });
});

describe("terminal renderer reconciliation", () => {
  function fixture() {
    const frames: Array<() => void> = [];
    let quiet = 0;
    const queue = createRendererQueue(fn => frames.push(fn), () => quiet);
    const changes: string[] = [];
    return {
      queue, frames, changes,
      terminal: (id: string) => (visible: boolean) => changes.push(id + (visible ? "+" : "-")),
      step(ms: number) {
        quiet = ms;
        expect(frames.length).toBe(1);
        frames.shift()!();
      },
    };
  }

  test("a new scroll postpones refits and only the latest visibility survives", () => {
    const { queue, frames, changes, terminal, step } = fixture();
    const render = terminal("A");
    queue.set(render, true);
    queue.set(render, false);
    step(100);
    queue.set(render, true);
    step(0);
    expect(changes).toEqual([]);
    step(500);
    expect(changes).toEqual(["A+"]);
    expect(frames).toHaveLength(0);
  });

  test("release slots before attaching, with at most one renderer switch per frame", () => {
    const { queue, frames, changes, terminal, step } = fixture();
    queue.set(terminal("A"), true);
    queue.set(terminal("B"), false);
    queue.set(terminal("C"), true);
    step(400);
    expect(changes).toEqual(["B-"]);
    step(400);
    expect(changes).toEqual(["B-", "A+"]);
    step(400);
    expect(changes).toEqual(["B-", "A+", "C+"]);
    expect(frames).toHaveLength(0);
  });

  test("disposal cancels pending attachment even during active scrolling", () => {
    const { queue, frames, changes, terminal, step } = fixture();
    const render = terminal("A");
    queue.set(render, true);
    queue.delete(render);
    step(0);
    expect(changes).toEqual([]);
    expect(frames).toHaveLength(0);
  });
});
