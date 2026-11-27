<script lang="ts">
  import { ICONS } from "./icons";

  export let kind: "disclosure" | "navigation" = "disclosure";
  export let direction: "right" | "down" | "left" = "right";
  export let size = 16;

  $: icon = kind === "disclosure" ? ICONS.disclosure : ICONS.chevron;
</script>

<svg
  class="chevron-icon"
  class:native-disclosure={kind === "disclosure"}
  class:down={direction === "down"}
  class:left={direction === "left"}
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill={icon.filled ? "currentColor" : "none"}
  stroke={icon.filled ? "none" : "currentColor"}
  stroke-width="1.8"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#each icon.paths ?? [] as d}<path {d} />{/each}
</svg>

<style>
  .chevron-icon {
    display: inline-block;
    flex: 0 0 auto;
    vertical-align: middle;
  }
  .native-disclosure {
    transition: transform 0.15s ease-out;
  }
  .down,
  :global(details[open] > summary) > .native-disclosure {
    transform: rotate(90deg);
  }
  .left {
    transform: rotate(180deg);
  }
  @media (prefers-reduced-motion: reduce) {
    .native-disclosure {
      transition: none;
    }
  }
</style>
