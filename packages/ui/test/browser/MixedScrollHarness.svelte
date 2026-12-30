<script lang="ts">
  import { onMount } from "svelte";
  import SessionView from "../../src/SessionView.svelte";
  import StickyNotesLayer from "../../src/StickyNotesLayer.svelte";
  import { codexAppSource } from "../../src/storage";
  import { installIdleTracker } from "../../src/ui-idle";
  import "../../src/styles/notes.css";

  onMount(installIdleTracker);
  const repos = Array.from({ length: 25 }, (_, i) => {
    const path = "/project/" + i;
    return { id: String(i), path, worktrees: [{ path, branch: "main" }] };
  });
</script>

<main>
  {#each repos as repo, i}
    <section data-wt-row={repo.path}>
      <div class="session-col">
        {#if i % 2}
          <SessionView agent="claude" source={repo.path + "/claude.jsonl"}
            indexedLastUserMessage={i === 23 ? undefined : "Review project " + i}
            resumeSessionId={"mixed-" + i} wtPath={repo.path}
            initialMode="read" spawnReady={false} />
        {:else}
          <SessionView agent="codex" source={codexAppSource("mixed-" + i)}
            indexedLastUserMessage={i % 4 === 0 ? undefined : "Review project " + i}
            resumeSessionId={"mixed-" + i} wtPath={repo.path}
            visualAppEnabled initialMode="read" spawnReady={false} />
        {/if}
      </div>
      <div class="session-col">
        <SessionView agent={i % 2 ? "claude" : "codex"} source={"/project/" + i + "/terminal.jsonl"}
          indexedLastUserMessage={"Terminal project " + i}
          resumeSessionId={"terminal-" + i} wtPath={repo.path}
          attachTermId={"term-" + i} initialMode="terminal" spawnReady />
      </div>
    </section>
  {/each}
</main>
<StickyNotesLayer {repos} />

<style>
  :global(html), :global(body), :global(#app) {
    height: auto;
    margin: 0;
    overflow: visible;
  }
  section {
    display: flex;
    height: 740px;
  }
  .session-col {
    flex: 1;
    min-width: 0;
    height: 565px;
  }
</style>
