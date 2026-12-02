import { test, expect, describe } from "bun:test";
import { rememberStripScroll, restoreScrollAfterDelay, type ScrollRestoreEnv } from "../src/scroll-restore";
import { type CoalescerTimer } from "../src/terminal-resize";

test("restores row offsets once their sessions fit and saves the latest position on unmount", () => {
  const offsets = new Map([["project-a", "320"], ["project-b", "80"]]);
  const prefs = {
    getItem: (key: string) => offsets.get(key) ?? null,
    setItem: (key: string, value: string) => offsets.set(key, value),
  };
  const strip = Object.assign(new EventTarget(), { scrollLeft: 0, clientWidth: 500, scrollWidth: 500 });
  const action = rememberStripScroll(strip as unknown as HTMLElement, "project-a", prefs);
  strip.dispatchEvent(new Event("scroll"));
  expect(offsets.get("project-a")).toBe("320");
  strip.scrollWidth = 900;
  action.restore();
  expect(strip.scrollLeft).toBe(320);
  strip.scrollLeft = 240;
  strip.dispatchEvent(new Event("scroll"));
  action.destroy();
  expect(offsets.get("project-a")).toBe("240");
  expect(offsets.get("project-b")).toBe("80");
});

/** Deterministic fake timer: only ever holds the most recent pending cb. */
function fakeTimer() {
  let pending: (() => void) | null = null;
  let nextId = 1;
  let clears = 0;
  const timer: CoalescerTimer = {
    set(cb) {
      pending = cb;
      return nextId++;
    },
    clear() {
      clears++;
      pending = null;
    },
  };
  return {
    timer,
    flush() {
      const cb = pending;
      pending = null;
      cb?.();
    },
    hasPending: () => pending !== null,
    clears: () => clears,
  };
}

/** Fake user-scroll source the test can fire manually. */
function fakeUserScroll() {
  let cb: (() => void) | null = null;
  let unsubscribed = false;
  return {
    subscribe: (fn: () => void) => {
      cb = fn;
      return () => {
        unsubscribed = true;
        cb = null;
      };
    },
    fire: () => cb?.(),
    unsubscribed: () => unsubscribed,
  };
}

function makeEnv(): {
  env: ScrollRestoreEnv;
  ft: ReturnType<typeof fakeTimer>;
  us: ReturnType<typeof fakeUserScroll>;
  scrolledTo: () => number[];
} {
  const ft = fakeTimer();
  const us = fakeUserScroll();
  const scrolls: number[] = [];
  return {
    ft,
    us,
    scrolledTo: () => scrolls,
    env: {
      timer: ft.timer,
      scrollTo: (y) => scrolls.push(y),
      onUserScroll: us.subscribe,
    },
  };
}

describe("restoreScrollAfterDelay", () => {
  test("scrolls to the target once the delay elapses with no user scroll", () => {
    const { env, ft, us, scrolledTo } = makeEnv();
    restoreScrollAfterDelay(1200, 200, env);

    expect(scrolledTo()).toEqual([]); // nothing until the timer fires
    ft.flush();
    expect(scrolledTo()).toEqual([1200]);
    expect(us.unsubscribed()).toBe(true); // listener cleaned up after firing
  });

  test("a user scroll before the delay aborts the restore", () => {
    const { env, ft, us, scrolledTo } = makeEnv();
    restoreScrollAfterDelay(1200, 200, env);

    us.fire(); // user took over
    expect(ft.hasPending()).toBe(false); // pending restore was cleared
    expect(us.unsubscribed()).toBe(true);

    ft.flush(); // even if the timer somehow fires, nothing happens
    expect(scrolledTo()).toEqual([]);
  });

  test("cancel() drops a pending restore without scrolling", () => {
    const { env, ft, scrolledTo } = makeEnv();
    const cancel = restoreScrollAfterDelay(1200, 200, env);

    cancel();
    expect(ft.hasPending()).toBe(false);
    ft.flush();
    expect(scrolledTo()).toEqual([]);
  });

  test("a user scroll after the restore already fired is a no-op", () => {
    const { env, ft, us, scrolledTo } = makeEnv();
    restoreScrollAfterDelay(1200, 200, env);

    ft.flush();
    expect(scrolledTo()).toEqual([1200]);

    us.fire(); // late scroll — must not re-scroll or throw
    expect(scrolledTo()).toEqual([1200]);
  });

  test("cancel() after firing is a harmless no-op", () => {
    const { env, ft, scrolledTo } = makeEnv();
    const cancel = restoreScrollAfterDelay(1200, 200, env);

    ft.flush();
    expect(scrolledTo()).toEqual([1200]);
    expect(() => cancel()).not.toThrow();
    expect(scrolledTo()).toEqual([1200]);
  });

  // ── Regression: synchronous callbacks during setup must not hit a
  // temporal-dead-zone. The first prod build crashed with "Cannot access
  // 'handle'/'cleanup' before initialization" because the onUserScroll
  // callback referenced `handle` (a `const` declared AFTER the
  // subscription). These pin that an env which fires synchronously is safe.

  test("onUserScroll firing SYNCHRONOUSLY during subscribe doesn't throw (TDZ guard)", () => {
    const scrolls: number[] = [];
    let timerFired = false;
    const env: ScrollRestoreEnv = {
      // The timer is set AFTER the (synchronous) user-scroll already
      // settled the restore, so when it fires it must early-out.
      timer: {
        set: (cb) => {
          // store + invoke later to prove the set callback no-ops
          queueMicrotask(() => {
            cb();
          });
          return 1;
        },
        clear: () => {},
      },
      scrollTo: (y) => {
        timerFired = true;
        scrolls.push(y);
      },
      // fire the user-scroll callback IMMEDIATELY, before subscribe returns
      onUserScroll: (cb) => {
        cb();
        return () => {};
      },
    };
    // The crux: this used to THROW "Cannot access 'handle' before
    // initialization" because the sync callback touched `handle` in its TDZ.
    expect(() => restoreScrollAfterDelay(1200, 200, env)).not.toThrow();
    // user took over synchronously → restore is settled → nothing scrolled.
    expect(scrolls).toEqual([]);
    expect(timerFired).toBe(false);
  });

  test("timer firing SYNCHRONOUSLY during set doesn't throw (TDZ guard)", () => {
    const scrolls: number[] = [];
    const env: ScrollRestoreEnv = {
      // timer fires its callback immediately, before set() returns
      timer: {
        set: (cb) => {
          cb();
          return 1;
        },
        clear: () => {},
      },
      scrollTo: (y) => scrolls.push(y),
      onUserScroll: () => () => {},
    };
    expect(() => restoreScrollAfterDelay(1200, 200, env)).not.toThrow();
    // synchronous timer = restore fires immediately.
    expect(scrolls).toEqual([1200]);
  });
});
