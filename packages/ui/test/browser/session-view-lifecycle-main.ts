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
  const entries = Array.from({ length: 60 }, (_, i) => ({
    source: `dock-shell-${i}`, wtPath: cwd, rowKey: cwd, repoId: `${i}`,
    agent: "shell" as const, repoName: `Repo ${i}`, title: `Shell ${i}`,
    working: false, awaiting: false, exited: false, terminalActive: false,
  }));
  const dockRepoStatuses = entries.map(({ repoId, repoName }) => ({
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
