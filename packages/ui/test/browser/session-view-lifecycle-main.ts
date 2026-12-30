import { mount } from "svelte";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/styles/popover.css";
import "../../src/styles/composer-panel.css";
import "../../src/styles/header.css";
import { initDaemonKV } from "../../src/daemon-kv";

const params = new URLSearchParams(location.search);
if (params.has("recovery")) await initDaemonKV();

const target = document.getElementById("app");
if (!target) throw new Error("#app element missing");

if (params.has("dock-probe")) {
  const { default: SessionDock } = await import("../../src/SessionDock.svelte");
  const cwd = "/project";
  const dense = params.has("dense");
  const entries = Array.from({ length: dense ? 160 : 60 }, (_, i) => {
    const repoId = String(dense ? Math.floor(i / 3) : i);
    return {
      source: `dock-probe-${i}`, wtPath: cwd, rowKey: cwd, repoId,
      agent: dense && i % 3 ? "codex" as const : "shell" as const,
      repoName: dense ? `design-library-${repoId}` : `Repo ${i}`,
      title: dense ? `Review the latest rendering changes for release ${i}` : `Shell ${i}`,
      fileSizeBytes: dense ? 5_000_000 + i : undefined,
      totalTokens: dense ? 120_000_000 + i : undefined,
      transcriptSource: dense && i % 3 ? `/project/session-${i}.jsonl` : undefined,
      lastMessageTs: dense ? "2025-01-01T00:00:00Z" : undefined,
      working: dense && i === 1, awaiting: false, exited: false, terminalActive: dense && i === 2,
    };
  });
  const dockRepoStatuses = entries.filter((_, i) => !dense || i % 3 === 0).map(({ repoId, repoName }) => ({
    repoId, repoName, ahead: 0, behind: 0, staged: 0, unstaged: 1, untracked: 0,
  }));
  mount(SessionDock, { target, props: { entries, dockRepoStatuses } });
} else if (params.has("mixed")) {
  const { default: MixedScrollHarness } = await import("./MixedScrollHarness.svelte");
  performance.mark("mixed-modules-loaded");
  mount(MixedScrollHarness, { target });
} else {
  const { default: SessionViewLifecycleHarness } = await import("./SessionViewLifecycleHarness.svelte");
  mount(SessionViewLifecycleHarness, { target });
}
