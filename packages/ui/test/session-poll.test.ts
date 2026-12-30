/**
 * The shared session poller (Lever 1, plans/performance.md "per-column
 * session-poll storm"): one timer + one batched request per daemon, replacing
 * each SessionView's own setInterval + fetch. These tests drive `tick()`
 * manually with an injected fetch so they assert the coalescing + dispatch
 * behaviour without real timers or network.
 */

import { test, expect, describe } from "bun:test";
import {
  applySessionMessagePatch,
  createSessionPoller,
  shouldStartSingleFlightPoll,
} from "../src/session-poll";

function jsonResponse(
  obj: unknown,
  { status = 200, etag }: { status?: number; etag?: string } = {},
): Response {
  const headers: Record<string, string> = {};
  if (etag) headers["ETag"] = etag;
  return new Response(status === 304 ? null : JSON.stringify(obj), {
    status,
    headers,
  });
}

function makeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: {
    url: string;
    method: string;
    body?: unknown;
    init?: RequestInit;
  }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      body: init?.body,
      init,
    });
    return handler(String(url), init);
  }) as typeof fetch;
  return { fn, calls };
}

const noop = () => {};

describe("createSessionPoller", () => {
  test("starts optional single-flight polls only when visible work is due", () => {
    expect(
      shouldStartSingleFlightPoll({
        hasTarget: true,
        idle: false,
        inFlight: false,
      }),
    ).toBe(true);
    expect(
      shouldStartSingleFlightPoll({
        hasTarget: false,
        idle: false,
        inFlight: false,
      }),
    ).toBe(false);
    expect(
      shouldStartSingleFlightPoll({
        hasTarget: true,
        idle: true,
        inFlight: false,
      }),
    ).toBe(false);
    expect(
      shouldStartSingleFlightPoll({
        hasTarget: true,
        idle: false,
        inFlight: true,
      }),
    ).toBe(false);
  });

  test("applies session message patches without dropping cached scrollback", () => {
    const body = JSON.stringify({
      agent: "codex",
      messages: [
        { id: "older", role: "user" },
        { id: "anchor", role: "assistant" },
      ],
    });
    const patched = applySessionMessagePatch(body, {
      session: { cwd: "/repo" },
      patch: {
        oldStart: 1,
        oldEnd: 2,
        messages: [{ id: "newer", role: "assistant" }],
      },
    });

    expect(JSON.parse(patched ?? "")).toEqual({
      agent: "codex",
      cwd: "/repo",
      messages: [
        { id: "older", role: "user" },
        { id: "anchor", role: "assistant" },
        { id: "newer", role: "assistant" },
      ],
    });
  });

  test("does not overlap poll cycles when ticks fire while a request is in flight", async () => {
    let resolveBatch!: () => void;
    const batchGate = new Promise<void>((resolve) => {
      resolveBatch = resolve;
    });
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch")) {
        return new Response(
          new ReadableStream({
            async start(controller) {
              await batchGate;
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    results: [
                      { source: "A", status: 200, etag: "a1", body: '{"v":1}' },
                    ],
                  }),
                ),
              );
              controller.close();
            },
          }),
        );
      }
      if (url.includes("/api/active-sends")) {
        return jsonResponse([], { etag: "rev-0-all" });
      }
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const got: string[] = [];
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: (body) => got.push(body),
      onInflight: noop,
    });

    const first = poller.tick();
    const second = poller.tick();
    await Promise.resolve();

    expect(
      calls.filter((c) => c.url.includes("/api/sessions/batch")),
    ).toHaveLength(1);
    expect(
      calls.filter((c) => c.url.includes("/api/active-sends")),
    ).toHaveLength(0);

    resolveBatch();
    await Promise.all([first, second]);

    expect(
      calls.filter((c) => c.url.includes("/api/sessions/batch")),
    ).toHaveLength(2);
    expect(
      calls.filter((c) => c.url.includes("/api/active-sends")),
    ).toHaveLength(2);
    expect(got).toEqual(['{"v":1}']);
  });

  test("a newly visible transcript loads while a peer batch and local send indicators are stalled", async () => {
    const blocked = Promise.withResolvers<void>();
    const sendsStarted = Promise.withResolvers<void>();
    const batches: string[][] = [];
    let peerBatches = 0;
    let activeReads = 0;
    const poller = createSessionPoller({
      isIdle: () => false,
      fetchImpl: async (url, init) => {
        if (String(url).includes("batch")) {
          const sources = JSON.parse(String(init?.body)).sources.map((s: {source: string}) => s.source);
          if (String(url).includes("/daemons/")) {
            peerBatches++;
            await blocked.promise;
          } else batches.push(sources);
          return jsonResponse({ results: sources.map((source: string) => ({
            source, status: 200, body: source, etag: "v1",
          })) });
        }
        activeReads++;
        sendsStarted.resolve();
        await blocked.promise;
        return jsonResponse([]);
      },
    });
    let visible = "first";
    const seen: string[] = [];
    for (const source of ["first", "next", "peer"]) {
      poller.register({
        source, daemonId: source === "peer" ? "remote" : undefined,
        shouldPollSession: () => source === "peer" || visible === source,
        getSessionId: () => source, onSession: text => seen.push(text), onInflight: noop,
      });
    }
    const first = poller.tick();
    await sendsStarted.promise;
    visible = "next";
    const second = poller.tick();
    try {
      // Give the already available local response a turn to dispatch.
      await Bun.sleep(0);
      expect(batches).toEqual([["first"], ["next"]]);
      expect(seen).toEqual(["first", "next"]);
      expect(peerBatches).toBe(1);
      expect(activeReads).toBe(1);
    } finally {
      blocked.resolve();
      await Promise.all([first, second]);
    }
    expect(seen).toEqual(["first", "next", "peer"]);
    expect(peerBatches).toBe(2);
  });

  test("a source replaced mid-request cannot deliver old messages or badges into its former column", async () => {
    const batch = Promise.withResolvers<Response>();
    const delivered: string[] = [];
    const poller = createSessionPoller({
      isIdle: () => false,
      fetchImpl: async url => String(url).includes("batch")
        ? batch.promise : jsonResponse([{ id: "send", sessionId: "old" }]),
    });
    const unregister = poller.register({
      source: "old", getSessionId: () => "old",
      onSession: body => delivered.push(body), onInflight: () => delivered.push("badge"),
    });
    const inProgress = poller.tick();
    unregister();
    batch.resolve(jsonResponse({ results: [
      { source: "old", status: 200, body: "old body", etag: "v1" },
    ] }));
    await inProgress;
    expect(delivered).toEqual([]);
  });

  test("a landing cancels an obsolete batch but keeps any still-visible source", async () => {
    const seen: string[] = [];
    let visible = ["left", "right"];
    const first = Promise.withResolvers<Response>();
    let signal: AbortSignal | undefined;
    const poller = createSessionPoller({
      isIdle: () => false,
      fetchImpl: async (url, init) => {
        if (!String(url).includes("batch")) return jsonResponse([]);
        if (!signal) {
          signal = init!.signal!;
          signal.addEventListener("abort", () => first.reject(signal!.reason), { once: true });
          return first.promise;
        }
        const { sources } = JSON.parse(String(init?.body));
        return jsonResponse({ results: sources.map(({ source }: { source: string }) =>
          ({ source, status: 200, body: source, etag: "v1" })) });
      },
    });
    for (const source of ["left", "right", "landing"]) {
      poller.register({
        source, shouldPollSession: () => visible.includes(source),
        getSessionId: () => undefined, onSession: value => seen.push(value), onInflight: noop,
      });
    }
    const start = poller.tick();
    visible = ["right", "landing"];
    const crossing = poller.tick();
    await Promise.resolve();
    expect(signal?.aborted).toBe(false);
    visible = ["landing"];
    const landed = poller.tick();
    await Promise.resolve();
    try {
      expect(signal?.aborted).toBe(true);
    } finally {
      first.resolve(jsonResponse({ results: [] }));
      await Promise.all([start, crossing, landed]);
    }
    expect(seen).toEqual(["landing"]);
  });

  test("a burst during a poll coalesces into one fresh read of the latest viewport", async () => {
    const gate = Promise.withResolvers<void>();
    const batches: string[][] = [];
    let sends = 0;
    let visible = 0;
    const poller = createSessionPoller({
      isIdle: () => false,
      fetchImpl: async (url, init) => {
        if (String(url).includes("batch")) {
          batches.push(JSON.parse(String(init?.body)).sources.map((s: {source: string}) => s.source));
          await gate.promise;
          return jsonResponse({ results: [] });
        }
        sends++;
        return jsonResponse([]);
      },
    });
    for (let i = 0; i < 50; i++) {
      poller.register({
        source: String(i), shouldPollSession: () => visible === i,
        getSessionId: () => undefined, onSession: noop, onInflight: noop,
      });
    }
    const requests = Array.from({ length: 50 }, (_, i) => {
      visible = i;
      return poller.tick();
    });
    gate.resolve();
    await Promise.all(requests);
    expect(batches).toEqual([["0"], ["49"]]);
    expect(sends).toBe(2);
  });

  test("explicit local and remote refreshes only request their own daemon", async () => {
    const { fn, calls } = makeFetch(url => jsonResponse(url.includes("batch") ? { results: [] } : []));
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    for (const daemonId of [undefined, "peer"]) {
      poller.register({
        source: "work", daemonId,
        getSessionId: () => undefined, onSession: noop, onInflight: noop,
      });
    }
    await poller.tick({ daemonId: undefined });
    expect(calls.map(c => c.url)).toEqual(["/api/sessions/batch", "/api/active-sends"]);
    calls.length = 0;
    await poller.tick({ daemonId: "peer" });
    expect(calls.map(c => c.url)).toEqual([
      "/api/daemons/peer/sessions/batch", "/api/daemons/peer/active-sends",
    ]);
  });

  test("times out stuck requests so later session polls can recover", async () => {
    const calls: string[] = [];
    let batchAttempt = 0;
    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/api/sessions/batch") && batchAttempt++ === 0) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      }
      if (url.includes("/api/sessions/batch")) {
        return jsonResponse({
          results: [{ source: "A", status: 200, etag: "a1", body: '{"v":1}' }],
        });
      }
      return jsonResponse([], { etag: "rev-0-all" });
    }) as typeof fetch;
    const poller = createSessionPoller({
      fetchImpl,
      isIdle: () => false,
      requestTimeoutMs: 5,
    });
    const received: string[] = [];
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: (body) => received.push(body),
      onInflight: noop,
    });

    const firstSettled = await Promise.race([
      poller.tick().then(() => true),
      Bun.sleep(100).then(() => false),
    ]);
    expect(firstSettled).toBe(true);

    await poller.tick();
    expect(
      calls.filter((url) => url.includes("/api/sessions/batch")),
    ).toHaveLength(2);
    expect(received).toEqual(['{"v":1}']);
  });

  test("coalesces N same-daemon sources into ONE batch POST + ONE active-sends GET", async () => {
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch"))
        return jsonResponse({
          results: [
            { source: "A", status: 200, etag: "a1", body: '{"v":"a"}' },
            { source: "B", status: 200, etag: "b1", body: '{"v":"b"}' },
          ],
        });
      if (url.includes("/api/active-sends"))
        return jsonResponse([], { etag: "rev-0-all" });
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const gotA: string[] = [];
    const gotB: string[] = [];
    poller.register({
      source: "A",
      getSessionId: () => "S1",
      onSession: (b) => gotA.push(b),
      onInflight: noop,
    });
    poller.register({
      source: "B",
      getSessionId: () => "S2",
      onSession: (b) => gotB.push(b),
      onInflight: noop,
    });

    await poller.tick();

    const batch = calls.filter((c) => c.url.includes("/api/sessions/batch"));
    const sends = calls.filter((c) => c.url.includes("/api/active-sends"));
    expect(batch).toHaveLength(1);
    expect(sends).toHaveLength(1);
    expect(batch[0]!.method).toBe("POST");
    const sources = JSON.parse(batch[0]!.body as string).sources.map(
      (s: { source: string }) => s.source,
    );
    expect(sources.sort()).toEqual(["A", "B"]);
    expect(gotA).toEqual(['{"v":"a"}']);
    expect(gotB).toEqual(['{"v":"b"}']);
  });

  test("sends a per-column requested message window for visual scroll-back", async () => {
    let minMessages = 100;
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch"))
        return jsonResponse({
          results: [
            {
              source: "A",
              status: 200,
              etag: "a1",
              body: '{"messages":[]}',
              messageHashes: [],
            },
          ],
        });
      if (url.includes("/api/active-sends"))
        return jsonResponse([], { etag: "rev-0-all" });
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      getMinMessages: () => minMessages,
      onSession: noop,
      onInflight: noop,
    });

    await poller.tick();
    minMessages = 300;
    await poller.tick();

    const batches = calls.filter((c) => c.url.includes("/api/sessions/batch"));
    expect(JSON.parse(batches[0]!.body as string).sources[0]).toMatchObject({
      source: "A",
      minMessages: 100,
    });
    expect(JSON.parse(batches[1]!.body as string).sources[0]).toMatchObject({
      source: "A",
      etag: "a1",
      minMessages: 300,
    });
  });

  test("dispatches a session body only when it changes, and forwards the etag next tick", async () => {
    let phase = 0;
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch")) {
        phase++;
        if (phase === 1)
          return jsonResponse({
            results: [
              { source: "A", status: 200, etag: "a1", body: '{"v":1}' },
            ],
          });
        return jsonResponse({
          results: [{ source: "A", status: 304, etag: "a1" }],
        });
      }
      if (url.includes("/api/active-sends"))
        return jsonResponse([], { etag: "rev-0-all" });
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const got: string[] = [];
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: (b) => got.push(b),
      onInflight: noop,
    });

    await poller.tick();
    await poller.tick();

    expect(got).toEqual(['{"v":1}']); // only the changed tick
    const batches = calls.filter((c) => c.url.includes("/api/sessions/batch"));
    expect(JSON.parse(batches[1]!.body as string).sources[0].etag).toBe("a1");
  });

  test("reuses cached session bodies and etags when a column remounts", async () => {
    let phase = 0;
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch")) {
        phase++;
        if (phase === 1) {
          return jsonResponse({
            results: [
              { source: "A", status: 200, etag: "a1", body: '{"v":1}' },
            ],
          });
        }
        return jsonResponse({
          results: [{ source: "A", status: 304, etag: "a1" }],
        });
      }
      if (url.includes("/api/active-sends"))
        return jsonResponse([], { etag: "rev-0-all" });
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const first: string[] = [];
    const unmount = poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: (body) => first.push(body),
      onInflight: noop,
    });

    await poller.tick();
    unmount();

    const remount: string[] = [];
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: (body) => remount.push(body),
      onInflight: noop,
    });
    await Promise.resolve();
    await poller.tick();

    expect(first).toEqual(['{"v":1}']);
    expect(remount).toEqual(['{"v":1}']);
    const batches = calls.filter((c) => c.url.includes("/api/sessions/batch"));
    expect(JSON.parse(batches[1]!.body as string).sources).toEqual([
      { source: "A", etag: "a1" },
    ]);
  });

  test("does not replay cached transcript bodies into registrations that skip session polling", async () => {
    let phase = 0;
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch")) {
        phase++;
        return jsonResponse({
          results: [
            { source: "A", status: 200, etag: `a${phase}`, body: '{"v":1}' },
          ],
        });
      }
      if (url.includes("/api/active-sends"))
        return jsonResponse([], { etag: "rev-0-all" });
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const first: string[] = [];
    const unmount = poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: (body) => first.push(body),
      onInflight: noop,
    });

    await poller.tick();
    unmount();

    const skipped: string[] = [];
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      shouldPollSession: () => false,
      onSession: (body) => skipped.push(body),
      onInflight: noop,
    });
    await Promise.resolve();
    await poller.tick();

    expect(first).toEqual(['{"v":1}']);
    expect(skipped).toEqual([]);
    const batches = calls.filter((c) => c.url.includes("/api/sessions/batch"));
    expect(batches).toHaveLength(1);
  });

  test("sends message hashes and dispatches daemon tail patches without full-body callback", async () => {
    let phase = 0;
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch")) {
        phase++;
        if (phase === 1) {
          return jsonResponse({
            results: [
              {
                source: "A",
                status: 200,
                etag: "a1",
                body: '{"agent":"claude","messages":[{"role":"user","blocks":[{"type":"text","text":"first"}]}]}',
                messageHashes: ["h-first"],
              },
            ],
          });
        }
        return jsonResponse({
          results: [
            {
              source: "A",
              status: 206,
              etag: "a2",
              session: { agent: "claude" },
              patch: {
                oldStart: 0,
                oldEnd: 1,
                messages: [
                  {
                    role: "assistant",
                    blocks: [{ type: "text", text: "second" }],
                  },
                ],
              },
              messageHashes: ["h-first", "h-second"],
            },
          ],
        });
      }
      if (url.includes("/api/active-sends"))
        return jsonResponse([], { etag: "rev-0-all" });
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const bodies: string[] = [];
    const patches: unknown[] = [];
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: (body) => bodies.push(body),
      onSessionPatch: (patch) => patches.push(patch),
      onInflight: noop,
    });

    await poller.tick();
    await poller.tick();

    expect(bodies).toHaveLength(1);
    expect(patches).toEqual([
      {
        session: { agent: "claude" },
        patch: {
          oldStart: 0,
          oldEnd: 1,
          messages: [
            { role: "assistant", blocks: [{ type: "text", text: "second" }] },
          ],
        },
      },
    ]);
    const batches = calls.filter((c) => c.url.includes("/api/sessions/batch"));
    expect(JSON.parse(batches[1]!.body as string).sources[0]).toMatchObject({
      source: "A",
      etag: "a1",
      messageCursor: [{ index: 0, hash: "h-first" }],
    });
  });

  test("falls back to synthesizing a patched body for non-patch-aware registrations", async () => {
    let phase = 0;
    const { fn } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch")) {
        phase++;
        if (phase === 1) {
          return jsonResponse({
            results: [
              {
                source: "A",
                status: 200,
                etag: "a1",
                body: '{"agent":"claude","messages":[{"role":"user","blocks":[{"type":"text","text":"first"}]}]}',
                messageHashes: ["h-first"],
              },
            ],
          });
        }
        return jsonResponse({
          results: [
            {
              source: "A",
              status: 206,
              etag: "a2",
              session: { agent: "claude", cwd: "/repo" },
              patch: {
                oldStart: 0,
                oldEnd: 1,
                messages: [
                  {
                    role: "assistant",
                    blocks: [{ type: "text", text: "second" }],
                  },
                ],
              },
              messageHashes: ["h-first", "h-second"],
            },
          ],
        });
      }
      if (url.includes("/api/active-sends"))
        return jsonResponse([], { etag: "rev-0-all" });
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const bodies: string[] = [];
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: (body) => bodies.push(body),
      onInflight: noop,
    });

    await poller.tick();
    await poller.tick();

    expect(bodies.map((body) => JSON.parse(body))).toEqual([
      {
        agent: "claude",
        messages: [{ role: "user", blocks: [{ type: "text", text: "first" }] }],
      },
      {
        agent: "claude",
        cwd: "/repo",
        messages: [
          { role: "user", blocks: [{ type: "text", text: "first" }] },
          { role: "assistant", blocks: [{ type: "text", text: "second" }] },
        ],
      },
    ]);
  });

  test("polls active-sends once and slices it per column by sessionId; dispatch on change only", async () => {
    const { fn } = makeFetch((url, init) => {
      if (url.includes("/api/sessions/batch"))
        return jsonResponse({
          results: [
            { source: "A", status: 304, etag: "a1" },
            { source: "B", status: 304, etag: "b1" },
          ],
        });
      if (url.includes("/api/active-sends")) {
        const etag = "rev-7-all";
        const inm = (init?.headers as Record<string, string>)?.[
          "If-None-Match"
        ];
        if (inm === etag) return jsonResponse(null, { status: 304, etag });
        return jsonResponse(
          [
            { id: "1", sessionId: "S1" },
            { id: "2", sessionId: "S2" },
          ],
          { etag },
        );
      }
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const aInf: { id: string }[][] = [];
    const bInf: { id: string }[][] = [];
    poller.register({
      source: "A",
      getSessionId: () => "S1",
      onSession: noop,
      onInflight: (l) => aInf.push(l as { id: string }[]),
    });
    poller.register({
      source: "B",
      getSessionId: () => "S2",
      onSession: noop,
      onInflight: (l) => bInf.push(l as { id: string }[]),
    });

    await poller.tick(); // 200 → list, dispatch
    await poller.tick(); // 304 → cached list, same slice, no dispatch

    expect(aInf).toHaveLength(1);
    expect(aInf[0]!.map((r) => r.id)).toEqual(["1"]);
    expect(bInf[0]!.map((r) => r.id)).toEqual(["2"]);
  });

  test("a visible first read queued behind a slow batch survives the idle transition", async () => {
    let idle = false;
    let landed = false;
    const slow = Promise.withResolvers<Response>();
    const batches: string[][] = [];
    const got: string[] = [];
    const { fn, calls } = makeFetch((_, init) => {
      const sources = JSON.parse(String(init?.body)).sources.map((s: {source: string}) => s.source);
      batches.push(sources);
      if (batches.length === 1) return slow.promise;
      return jsonResponse({ results: [{ source: "cold", status: 200, body: "answer", etag: "v1" }] });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => idle });
    for (const source of ["warm", "cold", "offscreen"]) {
      poller.register({
        source, getSessionId: () => undefined,
        shouldPollSession: () => source === "warm" || (landed && source === "cold"),
        needsInitialSession: () => source !== "warm" && !got.length,
        onSession: text => got.push(text), onInflight: noop,
      });
    }
    const before = poller.tick();
    landed = true;
    const after = poller.tick();
    idle = true;
    slow.resolve(jsonResponse({ results: [] }));
    await Promise.all([before, after]);
    await poller.tick();
    expect(batches).toEqual([["warm"], ["cold"]]);
    expect(got).toEqual(["answer"]);
    expect(calls).toHaveLength(2);
  });

  test("idle retries recover a missed first response without polling hidden windows", async () => {
    let hidden = true;
    const seen: string[] = [];
    const { fn, calls } = makeFetch(() => calls.length === 1
      ? jsonResponse({}, {status: 503})
      : jsonResponse({ results: [{ source: "cold", status: 200, body: "history", etag: "v1" }] }));
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => true });
    poller.register({
      source: "cold", getSessionId: () => undefined,
      needsInitialSession: () => !hidden && !seen.length,
      onSession: body => seen.push(body), onInflight: noop,
    });
    await poller.tick();
    expect(calls).toHaveLength(0);
    hidden = false;
    await poller.tick();
    await poller.tick();
    await poller.tick();
    expect(seen).toEqual(["history"]);
    expect(calls).toHaveLength(2);
  });

  test("does no network when the UI is idle", async () => {
    const { fn, calls } = makeFetch(() => jsonResponse({ results: [] }));
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => true });
    poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: noop,
      onInflight: noop,
    });
    await poller.tick();
    expect(calls).toHaveLength(0);
  });

  test("unregister removes a source from later batches and stops the timer when empty", async () => {
    const { fn, calls } = makeFetch((url) =>
      url.includes("/api/sessions/batch")
        ? jsonResponse({ results: [] })
        : jsonResponse([], { etag: "r" }),
    );
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const un = poller.register({
      source: "A",
      getSessionId: () => undefined,
      onSession: noop,
      onInflight: noop,
    });
    poller.register({
      source: "B",
      getSessionId: () => undefined,
      onSession: noop,
      onInflight: noop,
    });
    un();
    await poller.tick();
    const batch = calls.find((c) => c.url.includes("/api/sessions/batch"))!;
    expect(
      JSON.parse(batch.body as string).sources.map(
        (s: { source: string }) => s.source,
      ),
    ).toEqual(["B"]);
  });

  test("groups by daemonId — one batch per distinct daemon", async () => {
    const { fn, calls } = makeFetch((url) =>
      url.includes("/api/sessions/batch") || url.includes("batch")
        ? jsonResponse({ results: [] })
        : jsonResponse([], { etag: "r" }),
    );
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    poller.register({
      source: "A",
      daemonId: undefined,
      getSessionId: () => undefined,
      onSession: noop,
      onInflight: noop,
    });
    poller.register({
      source: "B",
      daemonId: "remote1",
      getSessionId: () => undefined,
      onSession: noop,
      onInflight: noop,
    });
    await poller.tick();
    const batchCalls = calls.filter((c) => c.url.includes("batch"));
    expect(batchCalls).toHaveLength(2);
    expect(batchCalls.some((c) => c.url.includes("/api/daemons/remote1"))).toBe(
      true,
    );
  });

  test("hundreds of open session panes still produce one batch and one active-sends request", async () => {
    const openCount = 200;
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch"))
        return jsonResponse({
          results: Array.from({ length: openCount }, (_, index) => ({
            source: `session-${index}`,
            status: 304,
            etag: `etag-${index}`,
          })),
        });
      if (url.includes("/api/active-sends"))
        return jsonResponse(
          Array.from({ length: 50 }, (_, index) => ({
            id: `send-${index}`,
            sessionId: `sid-${index * 2}`,
          })),
          { etag: "rev-hundreds" },
        );
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    let sessionDispatches = 0;
    let inflightDispatches = 0;
    for (let index = 0; index < openCount; index += 1) {
      poller.register({
        source: `session-${index}`,
        getSessionId: () => `sid-${index}`,
        onSession: () => {
          sessionDispatches += 1;
        },
        onInflight: () => {
          inflightDispatches += 1;
        },
      });
    }

    await poller.tick();
    await poller.tick();

    const batchCalls = calls.filter((c) =>
      c.url.includes("/api/sessions/batch"),
    );
    const sendsCalls = calls.filter((c) => c.url.includes("/api/active-sends"));
    expect(batchCalls).toHaveLength(2);
    expect(sendsCalls).toHaveLength(2);
    expect(JSON.parse(batchCalls[0]!.body as string).sources).toHaveLength(
      openCount,
    );
    expect(sessionDispatches).toBe(0);
    expect(inflightDispatches).toBe(200);
  });

  test("can skip transcript body polling for live-streamed panes while active-sends stays live", async () => {
    const { fn, calls } = makeFetch((url) => {
      if (url.includes("/api/sessions/batch"))
        return jsonResponse({
          results: [{ source: "history", status: 304, etag: "h1" }],
        });
      if (url.includes("/api/active-sends"))
        return jsonResponse([{ id: "send-1", sessionId: "live-sid" }], {
          etag: "rev-live",
        });
      return jsonResponse({}, { status: 404 });
    });
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    const liveInflight: string[][] = [];
    poller.register({
      source: "live",
      getSessionId: () => "live-sid",
      shouldPollSession: () => false,
      onSession: () => {
        throw new Error("live stream should not poll transcript bodies");
      },
      onInflight: (list) => liveInflight.push(list.map((item) => item.id)),
    });
    poller.register({
      source: "history",
      getSessionId: () => "history-sid",
      onSession: noop,
      onInflight: noop,
    });

    await poller.tick();

    const batch = calls.find((call) =>
      call.url.includes("/api/sessions/batch"),
    );
    expect(JSON.parse(batch!.body as string).sources).toEqual([
      { source: "history" },
    ]);
    expect(
      calls.filter((call) => call.url.includes("/api/active-sends")),
    ).toHaveLength(1);
    expect(liveInflight).toEqual([["send-1"]]);
  });
});

test("keeps cursor indexes aligned with retained history after the daemon tail slides", async () => {
 let phase = 0;
 const cursors: unknown[] = [];
 const { fn } = makeFetch((url, init) => {
  if (!url.includes("/api/sessions/batch")) return jsonResponse([]);
  cursors.push(JSON.parse(String(init?.body)).sources[0].messageCursor);
  phase++;
  return jsonResponse({results: [phase === 1
   ? {source: "slide", status: 200, etag: "1", body: '{"messages":["a","b"]}', messageHashes: ["a","b"]}
   : {source: "slide", status: 206, etag: String(phase), session: {}, patch: {oldStart: 1, oldEnd: phase === 2 ? 2 : 3, messages: [phase === 2 ? "c" : "latest user message"]}, messageHashes: phase === 2 ? ["b","c"] : ["b","c","latest"]}]});
 });
 const poller = createSessionPoller({fetchImpl: fn, isIdle: () => false});
 const bodies: string[] = [];
 poller.register({source: "slide", getSessionId: () => undefined, onSession: body => bodies.push(body), onInflight: noop});
 await poller.tick(); await poller.tick(); await poller.tick();
 expect(cursors[2]).toEqual([{index: 2, hash: "c"}, {index: 1, hash: "b"}, {index: 0, hash: "a"}]);
 expect(JSON.parse(bodies[2]).messages).toEqual(["a", "b", "c", "latest user message"]);
});

test("a delayed compaction snapshot updates a marker older than the last twelve messages", async () => {
  const { getSessionsBatchResults, parseCodexJsonl } = await import("../../daemon/src/sessions");
  const { mkdtemp, writeFile, appendFile, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "poll-compact-"));
  const source = join(dir, "test.jsonl");
  const snapshot = (input: number, total: number) => ({
    type: "event_msg",
    payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: input, output_tokens: 0, total_tokens: total },
      total_token_usage: { input_tokens: 600, output_tokens: 0, total_tokens: 600 },
    } },
  });
  const statuses: number[] = [];
  const { fn } = makeFetch(async (url, init) => {
    if (!url.includes("/api/sessions/batch")) return jsonResponse([]);
    const { sources } = JSON.parse(String(init?.body));
    const results = await getSessionsBatchResults(sources, () => "codex", () => undefined);
    statuses.push(results[0]!.status);
    return jsonResponse({ results });
  });
  try {
    await writeFile(source, [
      { role: "user", content: "Check progress" }, snapshot(600, 600), { type: "compacted" },
    ].map(record => JSON.stringify(record)).join("\n") + "\n");
    const poller = createSessionPoller({ fetchImpl: fn, isIdle: () => false });
    let body = "";
    const register = () => poller.register({
      source, getSessionId: () => undefined, onInflight: noop, onSession: value => { body = value; },
    });
    const unregister = register();
    await poller.tick();
    await appendFile(source, Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({ role: "assistant", content: "Progress " + i }) + "\n").join(""));
    await poller.tick();
    expect(JSON.parse(body).messages.at(-1).blocks[0].text).toBe("Progress 19");
    unregister();
    register();
    await appendFile(source, JSON.stringify(snapshot(0, 40)) + "\n");
    await poller.tick();
    const messages: import("../../daemon/src/sessions").NormalizedMessage[] = JSON.parse(body).messages;
    const marker = messages.find(message => message.blocks[0]?.compaction);
    expect(marker?.blocks[0]?.compaction).toEqual({ beforeTokens: 600, afterTokens: 40 });
    const fresh = parseCodexJsonl(await readFile(source, "utf8"));
    expect(messages).toEqual(JSON.parse(JSON.stringify(fresh.messages)));
    expect(statuses).toEqual([200, 206, 206]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
