/**
 * createLimiter caps how many async tasks run at once. /api/repos enrich
 * used to fire cold git subprocesses for every repo/worktree simultaneously
 * on a cold cache — a thundering herd that spiked daemon RSS to multiple GB
 * and stalled the event loop (starving terminal spawns). Gating the cold git
 * ops through a shared limiter flattens that peak while preserving throughput.
 */

import { test, expect, describe } from "bun:test";
import { createLimiter, createGitWorkScheduler, createSharedTimeBudget } from "../src/concurrency";

test("concurrent readers share one time budget and let pending work through", async () => {
  let now = 0;
  const checkpoint = createSharedTimeBudget(8, () => now);
  const completed: number[] = [];
  const observed: number[] = [];
  const otherWork = new Promise<void>(resolve => {
    function sample() {
      observed.push(completed.length);
      if (completed.length === 50) resolve();
      else setImmediate(sample);
    }
    setImmediate(sample);
  });
  const readers = Array.from({ length: 50 }, async (_, index) => {
    const pause = checkpoint();
    if (pause) await pause;
    now += 2;
    completed.push(index);
  });
  await Promise.all([...readers, otherWork]);
  expect(observed).toEqual([4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 50]);
  expect(completed).toEqual(Array.from({ length: 50 }, (_, index) => index));
  expect(checkpoint()).toBeUndefined();
});

test("foreground launches pause new background Git work until every launch finishes", async () => {
  const schedule = createGitWorkScheduler();
  const releaseFirst = schedule.holdBackground();
  const releaseSecond = schedule.holdBackground();
  const started: string[] = [];
  const background = ["listWorktrees", "getWorktreeDetails", "getDirtyLineCount", "fetchAll"]
    .map(operation => schedule(operation, false, async () => { started.push(operation); }));
  try {
    expect(await schedule("listWorktrees", true, async () => "foreground inventory")).toBe("foreground inventory");
    await Bun.sleep(0);
    expect(started).toEqual([]);
    releaseFirst();
    releaseFirst(); // Releasing a completed request twice must not release another request.
    await Bun.sleep(0);
    expect(started).toEqual([]);
  } finally {
    releaseFirst();
    releaseSecond();
  }
  await Promise.all(background);
  expect(started.sort()).toEqual(["fetchAll", "getDirtyLineCount", "getWorktreeDetails", "listWorktrees"]);
});

test("status snapshots bypass optional diff and history queries", async () => {
  const schedule = createGitWorkScheduler();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const optional = [schedule("readGitText", false, () => blocked), schedule("getDiff", false, () => blocked)];
  try {
    expect(await Promise.race([
      schedule("readWorktreeStatus", false, async () => "files"),
      Bun.sleep(100).then(() => "blocked"),
    ])).toBe("files");
  } finally { release(); await Promise.all(optional); }
});

test("parent-file previews bypass recursive submodule status work", async () => {
  const schedule = createGitWorkScheduler();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const full = [schedule("readWorktreeStatus", false, () => blocked),
    schedule("getWorktreeDetails", false, () => blocked), schedule("getWorktreeDetails", false, () => blocked)];
  try {
    expect(await Promise.race([
      schedule("readParentWorktreeStatus", false, async () => "parent files"),
      Bun.sleep(100).then(() => "blocked"),
    ])).toBe("parent files");
  } finally { release(); await Promise.all(full); }
});

test("Git scheduler reports lane depth and releases counts after failure", async () => {
  const schedule = createGitWorkScheduler();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const first = schedule("readGitText", false, () => blocked);
  const second = schedule("readGitText", false, () => blocked);
  let started: unknown;
  const third = schedule("readGitText", false, async () => { throw Error("failed"); }, state => { started = state; });
  const rejected = third.catch(error => error.message);
  await Promise.resolve();
  expect(schedule.snapshot().queries).toEqual({ active: 2, queued: 1 });
  expect(schedule.snapshot().reads).toEqual({ active: 0, queued: 0 });
  release();
  await Promise.all([first, second]);
  expect(await rejected).toBe("failed");
  // Allow the limiter's finally callbacks to release their slots.
  await Bun.sleep(0);
  expect(started).toMatchObject({ lane: "queries", active: 1, queued: 0 });
  expect(schedule.snapshot().queries).toEqual({ active: 0, queued: 0 });
});

test("worktree inventory bypasses slow status and dirty-line reads", async () => {
  const schedule = createGitWorkScheduler();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = Array.from({ length: 4 }, () =>
    schedule("getWorktreeDetails", false, () => pending),
  );
  slow.push(schedule("getDirtyLineCount", false, () => pending));
  try {
    expect(
      await Promise.race([
        schedule("listWorktrees", false, async () => "inventory"),
        Bun.sleep(500).then(() => "blocked"),
      ]),
    ).toBe("inventory");
    expect(await schedule("listRemotes", false, async () => "remotes")).toBe(
      "remotes",
    );
  } finally {
    release();
    await Promise.all(slow);
  }
});

test("on-demand Git reads bypass saturated worktree scans", async () => {
  const schedule=createGitWorkScheduler();
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  const slow=[schedule("getWorktreeDetails",false,()=>pending),schedule("getWorktreeDetails",false,()=>pending)];
  try {
    expect(await Promise.race([
      schedule("readGitText",false,async()=>"summary"),
      Bun.sleep(100).then(()=>"blocked"),
    ])).toBe("summary");
  } finally {release();await Promise.all(slow);}
});

test("branch badges bypass slow worktree scans including the interactive scan", async () => {
  const schedule = createGitWorkScheduler();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const slow = [
    schedule("getWorktreeDetails", true, () => blocked),
    schedule("getWorktreeDetails", false, () => blocked),
    schedule("getWorktreeDetails", false, () => blocked),
  ];
  try {
    expect(await Promise.race([
      schedule("getSelectedRemoteBranchStatus", false, async () => "branch-counts"),
      Bun.sleep(100).then(() => "blocked"),
    ])).toBe("branch-counts");
  } finally {
    release();
    await Promise.all(slow);
  }
});

test("interactive git refresh bypasses saturated scans and network fetches", async () => {
  const schedule = createGitWorkScheduler();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const background = Array.from({ length: 4 }, () =>
    schedule("getWorktreeDetails", false, () => blocked),
  );
  background.push(schedule("fetchAll", false, () => blocked));
  try {
    const result = await Promise.race([
      schedule("getWorktreeDetails", true, async () => "fresh"),
      Bun.sleep(500).then(() => "blocked"),
    ]);
    expect(result).toBe("fresh");
  } finally {
    release();
    await Promise.all(background);
  }
});

const defer = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("createLimiter", () => {
  test("runs every task and returns each task's own result", async () => {
    const limit = createLimiter(2);
    const out = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => limit(async () => n * 10)),
    );
    expect(out).toEqual([10, 20, 30, 40, 50]);
  });

  test("never exceeds the configured concurrency", async () => {
    const limit = createLimiter(3);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        limit(async () => {
          active++;
          peak = Math.max(peak, active);
          await defer(5);
          active--;
        }),
      ),
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(0);
  });

  test("a rejecting task rejects only its own call and frees its slot", async () => {
    const limit = createLimiter(1);
    await expect(
      limit(async () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    // Slot must be released so later work still runs (limit=1 would
    // deadlock if the rejection leaked the slot).
    expect(await limit(async () => "ok")).toBe("ok");
  });

  test("limit of 1 serializes — tasks never overlap", async () => {
    const limit = createLimiter(1);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        limit(async () => {
          active++;
          peak = Math.max(peak, active);
          await defer(2);
          active--;
        }),
      ),
    );
    expect(peak).toBe(1);
  });
});
