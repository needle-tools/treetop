import { describe, expect, it } from "bun:test";
import {
  isNearVisualScrollEnd,
  shouldPauseVisualTailAfterUserScroll,
  isVisualTailFollowActive,
  replacementVisualScrollTop,
  selectVisualScrollAnchor,
  selectVisualScrollIndex,
  shouldFollowLiveWorkBody,
  shouldFollowVisualTail,
  shouldRememberVisualScrollMemory,
  canRequestOlderTranscriptMessages,
  shouldPrefetchOlderVisualHistory,
  visualScrollMemoryFromMetrics,
  visualScrollTopFromMemory,
  liveWorkScrollDelta,
} from "../src/visual-tail-follow";

describe("visual transcript tail following", () => {
  it("selects the turn occupying the viewport focus line", () => {
    expect(
      selectVisualScrollIndex({
        viewportTop: 100,
        viewportBottom: 700,
        candidates: [
          { index: 3, top: -300, bottom: 180 },
          { index: 4, top: 180, bottom: 620 },
          { index: 5, top: 620, bottom: 900 },
        ],
      }),
    ).toBe(4);
  });

  it("positions live work near the top while keeping the end of the user turn visible", () => {
    expect(
      liveWorkScrollDelta({
        viewportTop: 100,
        viewportHeight: 500,
        userHeight: 80,
        userBottom: 390,
        workTop: 430,
        workHeight: 300,
      }),
    ).toBe(242);

    expect(
      liveWorkScrollDelta({
        viewportTop: 100,
        viewportHeight: 500,
        userHeight: 40,
        userBottom: 400,
        workTop: 430,
        workHeight: 300,
      }),
    ).toBe(266);
  });
  it.each([
    { workHeight: 268, expectedDelta: 270 },
    { workHeight: 400, expectedDelta: 330 },
  ])("caps the user-tail reservation to the space left by live work ($workHeight)", ({ workHeight, expectedDelta }) => {
    expect(liveWorkScrollDelta({ viewportTop: 100, viewportHeight: 328,
      userHeight: 300, userBottom: 400, workTop: 430, workHeight })).toBe(expectedDelta);
  });
  it("anchors a paused reader to the nested row nearest the viewport, not its rebuilt work container", () => {
    expect(
      selectVisualScrollAnchor({
        viewportTop: 100,
        viewportBottom: 700,
        candidates: [
          { key: "work:turn", top: -1_200, bottom: 1_800, depth: 0 },
          { key: "entry:old", top: -240, bottom: 80, depth: 1 },
          { key: "entry:reading", top: 116, bottom: 360, depth: 1 },
          { key: "entry:later", top: 390, bottom: 640, depth: 1 },
        ],
      }),
    ).toEqual({ key: "entry:reading", offsetTop: 16 });
  });

  it("follows passive updates only when the scroller is already near the end", () => {
    expect(
      shouldFollowVisualTail({
        paused: false,
        nearEnd: isNearVisualScrollEnd({
          scrollHeight: 2_000,
          scrollTop: 1_360,
          clientHeight: 600,
        }),
      }),
    ).toBe(true);

    expect(
      shouldFollowVisualTail({
        paused: false,
        nearEnd: isNearVisualScrollEnd({
          scrollHeight: 2_000,
          scrollTop: 800,
          clientHeight: 600,
        }),
      }),
    ).toBe(false);
  });

  it("does not resume passive following while the user has paused tail follow", () => {
    expect(
      shouldFollowVisualTail({
        paused: true,
        nearEnd: true,
      }),
    ).toBe(false);
  });

  it("does not show the tail-follow indicator until the scroller is really at the tail", () => {
    expect(
      isVisualTailFollowActive({
        paused: false,
        metrics: {
          scrollHeight: 6_000,
          scrollTop: 0,
          clientHeight: 600,
        },
      }),
    ).toBe(false);

    expect(
      isVisualTailFollowActive({
        paused: false,
        metrics: {
          scrollHeight: 6_000,
          scrollTop: 5_390,
          clientHeight: 600,
        },
      }),
    ).toBe(true);
  });

  it("does not re-arm tail follow merely because the user scrolls downward near the end", () => {
    const nearButStillReading = {
      scrollHeight: 6_000,
      scrollTop: 5_350,
      clientHeight: 600,
    };

    expect(isNearVisualScrollEnd(nearButStillReading)).toBe(true);
    expect(
      shouldPauseVisualTailAfterUserScroll({
        metrics: nearButStillReading,
      }),
    ).toBe(true);

    expect(
      shouldPauseVisualTailAfterUserScroll({
        metrics: {
          scrollHeight: 6_000,
          scrollTop: 5_397,
          clientHeight: 600,
        },
      }),
    ).toBe(false);
  });

  it("allows explicit user actions and a fresh first render to jump to the newest message", () => {
    expect(
      shouldFollowVisualTail({
        force: true,
        paused: true,
        nearEnd: false,
      }),
    ).toBe(true);
    expect(
      shouldFollowVisualTail({
        firstRender: true,
        paused: true,
        nearEnd: false,
      }),
    ).toBe(true);
  });

  it("does not let first render override a saved paused reader position", () => {
    const restoredMemory = visualScrollMemoryFromMetrics({
      metrics: {
        scrollHeight: 6_000,
        scrollTop: 2_400,
        clientHeight: 700,
      },
      paused: true,
    });

    expect(
      shouldFollowVisualTail({
        firstRender: true,
        paused: true,
        nearEnd: false,
        restoredMemory,
      }),
    ).toBe(false);

    expect(
      shouldFollowVisualTail({
        firstRender: true,
        force: true,
        paused: true,
        nearEnd: false,
        restoredMemory,
      }),
    ).toBe(true);
  });

  it("never follows while the user is selecting transcript text", () => {
    expect(
      shouldFollowVisualTail({
        force: true,
        paused: false,
        nearEnd: true,
        selecting: true,
      }),
    ).toBe(false);
    expect(
      shouldFollowVisualTail({
        firstRender: true,
        paused: false,
        nearEnd: true,
        selecting: true,
      }),
    ).toBe(false);
  });

  it("uses the parent transcript and body tail state for live work bodies", () => {
    expect(
      shouldFollowLiveWorkBody({
        parentShouldStick: true,
        bodyPaused: false,
      }),
    ).toBe(true);
    expect(
      shouldFollowLiveWorkBody({
        parentShouldStick: false,
        bodyPaused: false,
      }),
    ).toBe(false);
    expect(
      shouldFollowLiveWorkBody({
        parentShouldStick: true,
        bodyPaused: true,
      }),
    ).toBe(false);
  });

  it("allows older transcript paging whenever the loaded window has more history", () => {
    expect(
      canRequestOlderTranscriptMessages({
        minMessages: 100,
        maxMessages: 2_000,
        loadedMessages: 100,
        totalMessageCount: 500,
      }),
    ).toBe(true);

    expect(
      canRequestOlderTranscriptMessages({
        minMessages: 2_000,
        maxMessages: 2_000,
        loadedMessages: 1_900,
        totalMessageCount: 3_000,
      }),
    ).toBe(false);

    expect(
      canRequestOlderTranscriptMessages({
        minMessages: 100,
        maxMessages: 2_000,
        loadedMessages: 500,
        totalMessageCount: 500,
      }),
    ).toBe(false);

    expect(
      canRequestOlderTranscriptMessages({
        minMessages: 1_491,
        maxMessages: 4_412,
        loadedMessages: 1_491,
        totalMessageCount: 4_412,
      }),
    ).toBe(true);
  });

  it("prefetches older history before the reader reaches the visible top", () => {
    expect(
      shouldPrefetchOlderVisualHistory({
        scrollTop: 1_400,
        clientHeight: 600,
        hasMore: true,
        requestInFlight: false,
      }),
    ).toBe(true);
    expect(
      shouldPrefetchOlderVisualHistory({
        scrollTop: 1_600,
        clientHeight: 600,
        hasMore: true,
        requestInFlight: false,
      }),
    ).toBe(false);
    expect(
      shouldPrefetchOlderVisualHistory({
        scrollTop: 0,
        clientHeight: 600,
        hasMore: true,
        requestInFlight: true,
      }),
    ).toBe(false);
  });

  it("preserves a reader's scroll position when the transcript scroller is replaced", () => {
    expect(
      replacementVisualScrollTop({
        previous: {
          scrollHeight: 3_000,
          scrollTop: 900,
          clientHeight: 600,
        },
        next: {
          scrollHeight: 3_400,
          scrollTop: 0,
          clientHeight: 600,
        },
        followTail: false,
      }),
    ).toBe(900);
  });

  it("keeps tail-following readers at the end when the transcript scroller is replaced", () => {
    expect(
      replacementVisualScrollTop({
        previous: {
          scrollHeight: 3_000,
          scrollTop: 2_400,
          clientHeight: 600,
        },
        next: {
          scrollHeight: 3_400,
          scrollTop: 0,
          clientHeight: 600,
        },
        followTail: true,
      }),
    ).toBe(2_800);
  });

  it("remembers a reader's paused position without promoting it to first-render tail follow", () => {
    const memory = visualScrollMemoryFromMetrics({
      metrics: {
        scrollHeight: 4_000,
        scrollTop: 1_125,
        clientHeight: 600,
      },
      paused: true,
      anchorKey: "message:mid",
      anchorOffsetTop: 42,
    });

    expect(memory).toMatchObject({
      followTail: false,
      scrollTop: 1_125,
      anchorKey: "message:mid",
      anchorOffsetTop: 42,
    });
    expect(
      visualScrollTopFromMemory({
        memory,
        next: {
          scrollHeight: 4_800,
          scrollTop: 0,
          clientHeight: 600,
        },
      }),
    ).toBe(1_125);
  });

  it("remembers tail-following state across transcript remounts", () => {
    const memory = visualScrollMemoryFromMetrics({
      metrics: {
        scrollHeight: 4_000,
        scrollTop: 3_380,
        clientHeight: 600,
      },
      paused: false,
    });

    expect(memory.followTail).toBe(true);
    expect(
      visualScrollTopFromMemory({
        memory,
        next: {
          scrollHeight: 4_800,
          scrollTop: 0,
          clientHeight: 600,
        },
      }),
    ).toBe(4_200);
  });

  it("does not let detached transcript bodies overwrite saved scroll memory", () => {
    expect(
      shouldRememberVisualScrollMemory({
        layoutUsable: true,
        metrics: {
          scrollHeight: 4_000,
          scrollTop: 3_380,
          clientHeight: 600,
        },
      }),
    ).toBe(true);

    expect(
      shouldRememberVisualScrollMemory({
        layoutUsable: false,
        metrics: {
          scrollHeight: 0,
          scrollTop: 0,
          clientHeight: 0,
        },
      }),
    ).toBe(false);
  });

  it("does not let a remount at top overwrite a paused reader position", () => {
    const previous = visualScrollMemoryFromMetrics({
      metrics: {
        scrollHeight: 6_000,
        scrollTop: 2_400,
        clientHeight: 700,
      },
      paused: true,
      anchorKey: "message:mid",
      anchorOffsetTop: 80,
    });

    expect(
      shouldRememberVisualScrollMemory({
        layoutUsable: true,
        previous,
        restoring: true,
        metrics: {
          scrollHeight: 6_200,
          scrollTop: 0,
          clientHeight: 700,
        },
      }),
    ).toBe(false);
  });
});
